import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { GnosysDB } from "../lib/db.js";
import { GnosysDbSearch } from "../lib/dbSearch.js";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { GnosysHybridSearch } from "../lib/hybridSearch.js";
import { GnosysResolver } from "../lib/resolver.js";
import { GnosysSearch } from "../lib/search.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL, type EmbeddingModelId } from "../lib/embeddingModels.js";
import { backfillCentralDbEmbeddings } from "../lib/embedDb.js";
import { cleanupTestEnv, createTestEnv, makeMemory, type TestEnv } from "./_helpers.js";

const vector = (...values: number[]) => Buffer.from(new Float32Array(values).buffer);
let env: TestEnv;
beforeEach(async () => { env = await createTestEnv("chunk-vectors"); });
afterEach(async () => { vi.restoreAllMocks(); await cleanupTestEnv(env); });

it.each(["semantic", "hybrid"] satisfies Array<"semantic" | "hybrid">)("keeps DB %s silent when no vectors exist", async (mode) => {
  env.db.insertMemory(makeMemory({ id: "unembedded", title: "Authentication unembedded" }));
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const query = vi.fn(async () => new Float32Array([1, 0]));
  const results = await new GnosysDbSearch(env.db).hybridSearch("Authentication", 5, mode, query);
  expect(results.map((hit) => [hit.memoryId, hit.sources])).toEqual(mode === "semantic" ? [] : [["unembedded", ["keyword"]]]);
  expect(warning.mock.calls).toEqual([]);
  expect(query.mock.calls).toEqual([]);
});

it("migrates v5 MiniLM vectors without embedding and reopens idempotently", async () => {
  env.db.insertMemory(makeMemory({ id: "legacy", embedding: vector(1, 0) }));
  env.db.close();
  const raw = new DatabaseSync(join(env.tmpDir, "gnosys.db"));
  raw.exec("DROP TRIGGER memories_chunk_invalidate; DROP TRIGGER memories_vector_invalidate; DROP TABLE memory_chunk_vectors; PRAGMA user_version = 5");
  raw.close();
  for (let i = 0; i < 2; i++) {
    env.db = new GnosysDB(env.tmpDir);
    expect(env.db.getSchemaVersion()).toBe(7);
    expect(env.db.getEmbeddingChunks(MINILM_MODEL)).toEqual([{ id: "legacy", chunk_index: 0, vector: vector(1, 0), dims: 2 }]);
    expect(env.db.getEmbeddingCoverage(MINILM_MODEL)).toEqual({ matched: 1, mismatched: 0 });
    expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: MINILM_MODEL })).toEqual([]);
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toEqual([]);
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    const results = await new GnosysDbSearch(env.db).hybridSearch("Test Memory", 5, "semantic", async () => new Float32Array([1, 0]));
    expect(results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["legacy", ["keyword"]]]);
    expect(warning).toHaveBeenLastCalledWith(`Gnosys: 1 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
    env.db.close();
  }
});

it("replaces chunks atomically, preserves coverage, and invalidates changed embedding text", () => {
  env.db.insertMemory(makeMemory({ id: "a" }));
  env.db.replaceEmbeddingChunks("a", DEFAULT_EMBEDDING_MODEL, [vector(1, 0), vector(0, 1)], "inference");
  expect(env.db.getEmbeddingCount()).toBe(1);
  expect(env.db.countMemoriesMissingEmbedding()).toBe(0);
  expect(env.db.getEmbedding("a")).toBeNull();
  expect(() => env.db.replaceEmbeddingChunks("a", MINILM_MODEL, [vector(5, 5), Buffer.from([1, 2, 3])], "inference")).toThrow();
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).map((entry) => entry.vector)).toEqual([vector(1, 0), vector(0, 1)]);
  expect(env.db.getEmbedding("a")).toBeNull();
  env.db.updateMemory("a", { reinforcement_count: 4 });
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).length).toBe(2);
  env.db.updateMemory("a", { tags: '["changed"]' });
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toEqual([]);
  expect(env.db.getEmbedding("a")).toBeNull();
});

it("uses each memory's best chunk and excludes invisible memories and other dimensions", async () => {
  for (const id of ["best", "second", "other-model", "bad-dims"]) env.db.insertMemory(makeMemory({ id, title: id }));
  env.db.replaceEmbeddingChunks("best", DEFAULT_EMBEDDING_MODEL, [vector(0, 1), vector(1, 0), vector(1, 0)], "inference");
  env.db.replaceEmbeddingChunks("second", DEFAULT_EMBEDDING_MODEL, [vector(0.6, 0.8)], "inference");
  env.db.replaceEmbeddingChunks("other-model", MINILM_MODEL, [vector(1, 0)], "inference");
  env.db.updateMemory("other-model", { status: "archived", tier: "archive" });
  env.db.replaceEmbeddingChunks("bad-dims", DEFAULT_EMBEDDING_MODEL, [vector(1, 0, 0)], "inference");
  const results = await new GnosysDbSearch(env.db).hybridSearch("query", 10, "semantic", async () => new Float32Array([1, 0]), true);
  expect(results.map((result) => result.memoryId)).toEqual(["best", "second"]);
  expect(results[0].score).toBe(1);
  expect(results[1].score).toBeCloseTo(0.6);
});

it("returns keyword results and an actionable model-mismatch note without loading a model", async () => {
  env.db.insertMemory(makeMemory({ id: "legacy", title: "Authentication policy" }));
  env.db.updateEmbedding("legacy", vector(1, 0));
  const keyword = new GnosysSearch(env.tmpDir);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  const load = vi.spyOn(embeddings, "init").mockRejectedValue(new Error("Must not load"));
  try {
    const search = new GnosysHybridSearch(keyword, embeddings, new GnosysResolver(), env.tmpDir, env.db);
    const result = await search.searchWithStatus("Authentication", 5, "semantic");
    expect(result.kind).toBe("keyword-fallback");
    expect(result.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["legacy", ["keyword"]]]);
    if (result.kind !== "keyword-fallback") throw new Error("Expected fallback");
    expect(result.note).toContain(`1 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await new GnosysDbSearch(env.db).hybridSearch("Authentication", 5, "semantic", async () => new Float32Array([1, 0]))).map((hit) => hit.sources)).toEqual([["keyword"]]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Using keyword search. Run gnosys re-embed."));
    expect(load.mock.calls).toEqual([]);
  } finally { keyword.close(); embeddings.close(); }
});

describe("explicit resumable re-embedding", () => {
  it.each<{ mode: "pending" | "all" }>([{ mode: "pending" }, { mode: "all" }])("saves 512-memory groups and resumes after a failed group in $mode mode", async ({ mode }) => {
    for (let i = 0; i < 513; i++) {
      env.db.insertMemory(makeMemory({ id: `group-${i}` }));
      env.db.updateEmbedding(`group-${i}`, vector(0, 1));
    }
    const groupSizes: number[] = [];
    const embedder = {
      getModelId: async (): Promise<typeof DEFAULT_EMBEDDING_MODEL> => DEFAULT_EMBEDDING_MODEL,
      embedChunks: async (texts: string[]) => {
        groupSizes.push(texts.length);
        if (groupSizes.length === 2) throw new Error("interrupted");
        return texts.map(() => [new Float32Array([1, 0])]);
      },
    };

    await expect(backfillCentralDbEmbeddings(env.db, embedder, { mode })).rejects.toThrow("interrupted");
    expect(groupSizes).toEqual([512, 1]);
    env.db.close();
    env.db = new GnosysDB(env.tmpDir);
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toHaveLength(512);
    expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL })).toHaveLength(1);
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 1, total: 1 });
    expect(groupSizes).toEqual([512, 1, 1]);
    expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 513, mismatched: 0 });
    expect(env.db.getMemoryEmbeddingChunks("group-0")).toEqual({ dtype: "fp32", modelId: DEFAULT_EMBEDDING_MODEL, vectors: [vector(1, 0)] });
  });

  it("commits complete memories, resumes after failure, and skips completed work on a second run", async () => {
    for (const id of ["a", "b", "c"]) {
      env.db.insertMemory(makeMemory({ id, modified: `2026-01-0${id === "a" ? 3 : id === "b" ? 2 : 1}` }));
      env.db.updateEmbedding(id, vector(0, 1));
    }
    const embedder = {
      getModelId: async (): Promise<typeof DEFAULT_EMBEDDING_MODEL> => DEFAULT_EMBEDDING_MODEL,
      embedChunks: vi.fn(async (texts: string[]) => texts.map(() => [new Float32Array([1, 0]), new Float32Array([0, 1])])),
    };
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "missing" })).toEqual({ embedded: 0, total: 0 });
    embedder.embedChunks.mockRejectedValueOnce(new Error("interrupted"));
    await expect(backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending", batchSize: 1 })).rejects.toThrow("interrupted");
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toEqual([]);
    const progress: Array<[number, number, string]> = [];
    await expect(backfillCentralDbEmbeddings(env.db, embedder, {
      mode: "pending", batchSize: 1,
      onProgress: (current, total, id) => {
        progress.push([current, total, id]);
        if (current === 1) throw new Error("shutdown");
      },
    })).rejects.toThrow("shutdown");
    expect(progress).toEqual([[1, 3, "a"]]);
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending", limit: 1 })).toEqual({ embedded: 1, total: 1 });
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 1, total: 1 });
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 0, total: 0 });
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).map((chunk) => [chunk.id, chunk.chunk_index])).toEqual([["a", 0], ["a", 1], ["b", 0], ["b", 1], ["c", 0], ["c", 1]]);
  });
});

it("falls back within a project even when another project has the configured model", async () => {
  env.db.insertMemory(makeMemory({ id: "a", title: "Scoped authentication", project_id: "project-a", scope: "project" }));
  env.db.insertMemory(makeMemory({ id: "b", title: "Other project", project_id: "project-b", scope: "project" }));
  env.db.updateEmbedding("a", vector(1, 0));
  env.db.replaceEmbeddingChunks("b", DEFAULT_EMBEDDING_MODEL, [vector(1, 0)], "inference");
  const query = vi.fn(async () => new Float32Array([1, 0]));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const results = await new GnosysDbSearch(env.db).hybridSearch("authentication", 5, "semantic", query, false, { projectId: "project-a" });
  expect(results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["a", ["keyword"]]]);
  expect(query.mock.calls).toEqual([]);
});

it("resumes an interrupted --all rebuild even when all original vectors used the configured model", async () => {
  for (const id of ["a", "b"]) {
    env.db.insertMemory(makeMemory({ id, modified: id === "a" ? "2026-01-02" : "2026-01-01" }));
    env.db.replaceEmbeddingChunks(id, DEFAULT_EMBEDDING_MODEL, [vector(9, 9)], "inference");
  }
  const embedder = {
    getModelId: async (): Promise<typeof DEFAULT_EMBEDDING_MODEL> => DEFAULT_EMBEDDING_MODEL,
    embedChunks: async (texts: string[]) => texts.map(() => [new Float32Array([1, 0])]),
  };
  await expect(backfillCentralDbEmbeddings(env.db, embedder, {
    mode: "all", batchSize: 1, onProgress: () => { throw new Error("shutdown"); },
  })).rejects.toThrow("shutdown");
  env.db.close();
  env.db = new GnosysDB(env.tmpDir);
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).map((entry) => entry.vector)).toEqual([vector(1, 0), vector(9, 9)]);
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 1, mismatched: 1 });
  const query = vi.fn(async () => new Float32Array([1, 0]));
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const mode of ["semantic", "hybrid"] satisfies Array<"semantic" | "hybrid">) {
    const results = await new GnosysDbSearch(env.db).hybridSearch("Test Memory", 10, mode, query);
    expect(results.map((hit) => [hit.memoryId, hit.sources]).sort()).toEqual([["a", ["keyword"]], ["b", ["keyword"]]]);
  }
  expect(query.mock.calls).toEqual([]);
  expect(warning).toHaveBeenLastCalledWith(`Gnosys: 1 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
  expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 1, total: 1 });
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).map((entry) => entry.vector)).toEqual([vector(1, 0), vector(1, 0)]);
});

it("does not save stale inference after a memory changes", async () => {
  env.db.insertMemory(makeMemory({ id: "edited", content: "Before" }));
  const embedder = {
    getModelId: async (): Promise<typeof DEFAULT_EMBEDDING_MODEL> => DEFAULT_EMBEDDING_MODEL,
    embedChunks: async () => {
      env.db.updateMemory("edited", { content: "After" });
      return [[new Float32Array([1, 0])]];
    },
  };
  expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 0, total: 1 });
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toEqual([]);
  expect(env.db.getMemory("edited")?.content).toBe("After");
});

it.each<EmbeddingModelId>([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL])("preserves two %s chunks when unchanged content is re-saved without an embedding", (modelId) => {
  const memory = makeMemory({ id: "resaved", content: "Two chunks" });
  env.db.insertMemory(memory);
  env.db.replaceEmbeddingChunks("resaved", modelId, [vector(1, 0), vector(0, 1)], "inference");
  env.db.insertMemory(memory);
  expect(env.db.getMemoryEmbeddingChunks("resaved")).toEqual({
    modelId, dtype: "fp32", vectors: [vector(1, 0), vector(0, 1)],
  });
  expect(env.db.getEmbedding("resaved")).toEqual(modelId === MINILM_MODEL ? vector(1, 0) : null);
  env.db.insertMemory({ ...memory, content: "Changed" });
  expect(env.db.getMemoryEmbeddingChunks("resaved")).toBeNull();
  expect(env.db.getEmbedding("resaved")).toBeNull();
});

it("preserves model-tagged chunks across upserts, push, pull, and metadata-only sync", async () => {
  const { RemoteSync } = await import("../lib/remote.js");
  const remote = await createTestEnv("chunk-remote");
  const receiver = await createTestEnv("chunk-receiver");
  const push = new RemoteSync(env.db, remote.tmpDir);
  const pull = new RemoteSync(receiver.db, remote.tmpDir);
  try {
    const memory = makeMemory({ id: "synced", content: "Two chunks", modified: "2026-01-01" });
    env.db.insertMemory(memory);
    env.db.replaceEmbeddingChunks("synced", DEFAULT_EMBEDDING_MODEL, [vector(1, 0), vector(0, 1)], "inference");
    const stored = env.db.getMemory("synced")!;
    env.db.insertMemory({ ...stored, reinforcement_count: 2 });
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).length).toBe(2);
    expect((await push.push()).errors).toEqual([]);
    expect((await pull.pull()).errors).toEqual([]);
    expect(receiver.db.getMemoryEmbeddingChunks("synced")).toEqual({ dtype: "fp32", modelId: DEFAULT_EMBEDDING_MODEL, vectors: [vector(1, 0), vector(0, 1)] });
    receiver.db.setMeta("remote_last_synced_at", "2026-01-02");
    receiver.db.beginEmbeddingRebuild(DEFAULT_EMBEDDING_MODEL);
    remote.db.updateMemory("synced", { modified: "2026-01-03", reinforcement_count: 3 });
    expect((await pull.pull()).errors).toEqual([]);
    expect(receiver.db.getMemoryEmbeddingChunks("synced")).toEqual({ dtype: "fp32", modelId: DEFAULT_EMBEDDING_MODEL, vectors: [vector(1, 0), vector(0, 1)] });
    expect(receiver.db.getMemory("synced")?.reinforcement_count).toBe(3);
    expect(receiver.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 0, mismatched: 1 });
    expect(receiver.db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL }).map((row) => row.id)).toEqual(["synced"]);
    expect(receiver.db.countMemoriesMissingEmbedding()).toBe(0);
    expect(receiver.db.getEmbedding("synced")).toBeNull();
    expect(remote.db.getEmbedding("synced")).toBeNull();
  } finally {
    push.closeRemote(); pull.closeRemote();
    await cleanupTestEnv(remote); await cleanupTestEnv(receiver);
  }
});

it.each(["semantic", "hybrid"] as const)("keeps %s keyword-only during partial model conversion", async (mode) => {
  for (const id of ["old-a", "old-b", "converted"]) {
    env.db.insertMemory(makeMemory({ id, title: "Authentication " + id }));
    env.db.updateEmbedding(id, vector(1, 0));
  }
  env.db.replaceEmbeddingChunks("converted", DEFAULT_EMBEDDING_MODEL, [vector(1, 0)], "inference");
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const query = vi.fn(async () => new Float32Array([1, 0]));
  const results = await new GnosysDbSearch(env.db).hybridSearch("Authentication", 5, mode, query);
  expect(results.map((hit) => hit.memoryId).sort()).toEqual(["converted", "old-a", "old-b"]);
  expect(results.map((hit) => hit.sources)).toEqual([["keyword"], ["keyword"], ["keyword"]]);
  expect(warning).toHaveBeenCalledExactlyOnceWith(`Gnosys: 2 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
  expect(query.mock.calls).toEqual([]);
});

it.each(["semantic", "hybrid"] as const)("runs %s with complete model coverage while ignoring memories without vectors", async (mode) => {
  for (const id of ["covered", "missing"]) env.db.insertMemory(makeMemory({ id, title: "Authentication " + id }));
  env.db.replaceEmbeddingChunks("covered", DEFAULT_EMBEDDING_MODEL, [vector(1, 0)], "inference");
  const query = vi.fn(async () => new Float32Array([1, 0]));
  const coverage = vi.spyOn(env.db, "getEmbeddingCoverage");
  const keyword = new GnosysSearch(env.tmpDir);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  vi.spyOn(embeddings, "embed").mockImplementation(query);
  try {
    const search = new GnosysHybridSearch(keyword, embeddings, new GnosysResolver(), env.tmpDir, env.db);
    const result = await search.searchWithStatus("unrelated", 5, mode);
    expect(result.kind).toBe("requested");
    expect(result.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["covered", ["semantic"]]]);
    expect(query).toHaveBeenCalledExactlyOnceWith("unrelated");
    expect(coverage).toHaveBeenCalledExactlyOnceWith(DEFAULT_EMBEDDING_MODEL, false, undefined);
  } finally { keyword.close(); embeddings.close(); }
});

it("counts only visible model mismatches before loading the query model", async () => {
  for (const [id, scope, project_id, status, tier, superseded_by] of [
    ["covered", "project", "here", "active", "active", null],
    ["foreign", "project", "elsewhere", "active", "active", null],
    ["archived", "project", "here", "archived", "archive", null],
    ["replaced", "project", "here", "active", "active", "covered"],
    ["global", "global", null, "active", "active", null],
    ["user", "user", null, "active", "active", null],
  ] as const) {
    env.db.insertMemory(makeMemory({ id, scope, project_id, status, tier, superseded_by }));
    env.db.updateEmbedding(id, vector(1, 0));
  }
  env.db.replaceEmbeddingChunks("covered", DEFAULT_EMBEDDING_MODEL, [vector(1, 0)], "inference");
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL, true, { projectId: "here" })).toEqual({ matched: 1, mismatched: 2 });
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL, false, { projectId: "here" })).toEqual({ matched: 1, mismatched: 4 });
  const keyword = new GnosysSearch(env.tmpDir);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  const load = vi.spyOn(embeddings, "init").mockRejectedValue(new Error("Must not load"));
  const coverage = vi.spyOn(env.db, "getEmbeddingCoverage");
  try {
    const search = new GnosysHybridSearch(keyword, embeddings, new GnosysResolver(), env.tmpDir, env.db);
    const result = await search.searchWithStatus("Test", 10, "semantic", true, { projectId: "here" });
    expect(result.kind).toBe("keyword-fallback");
    if (result.kind !== "keyword-fallback") throw new Error("Expected fallback");
    expect(result.note).toBe(`2 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
    expect(result.results.map((hit) => hit.memoryId).sort()).toEqual(["covered", "global", "user"]);
    expect(coverage).toHaveBeenCalledExactlyOnceWith(DEFAULT_EMBEDDING_MODEL, true, { projectId: "here" });
    expect(load.mock.calls).toEqual([]);
  } finally { keyword.close(); embeddings.close(); }
});


it("returns scoped keyword hits when only a foreign project has vectors", async () => {
  env.db.insertMemory(makeMemory({ id: "local", title: "Authentication", project_id: "here", scope: "project" }));
  env.db.insertMemory(makeMemory({ id: "foreign", project_id: "elsewhere", scope: "project" }));
  env.db.replaceEmbeddingChunks("foreign", DEFAULT_EMBEDDING_MODEL, [vector(1, 0)], "inference");
  const keyword = new GnosysSearch(env.tmpDir);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  const coverage = vi.spyOn(env.db, "getEmbeddingCoverage");
  const oldGate = vi.spyOn(env.db, "getEmbeddingCount");
  try {
    const hybrid = new GnosysHybridSearch(keyword, embeddings, new GnosysResolver(), env.tmpDir, env.db);
    const result = await hybrid.searchWithStatus("Authentication", 5, "semantic", false, { projectId: "here" });
    expect(result.kind).toBe("keyword-fallback");
    expect(result.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["local", ["keyword"]]]);
    expect(coverage).toHaveBeenCalledExactlyOnceWith(DEFAULT_EMBEDDING_MODEL, false, { projectId: "here" });
    expect(oldGate.mock.calls).toEqual([]);
  } finally { keyword.close(); embeddings.close(); }
});
