import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { GnosysDB } from "../lib/db.js";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { GnosysHybridSearch } from "../lib/hybridSearch.js";
import { GnosysResolver } from "../lib/resolver.js";
import { GnosysSearch } from "../lib/search.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL } from "../lib/embeddingModels.js";
import { runReembedCommand } from "../lib/reembedCommand.js";
import { RemoteSync } from "../lib/remote.js";
import { cleanupTestEnv, createTestEnv, makeMemory, type TestEnv } from "./_helpers.js";

const vector = Buffer.from(new Float32Array([1, 0]).buffer);
let env: TestEnv;
beforeEach(async () => { env = await createTestEnv("dtype-identity"); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await cleanupTestEnv(env); });

it.each(["semantic", "hybrid"] satisfies Array<"semantic" | "hybrid">)("rejects untagged Granite in %s search and selects it for pending re-embed", async (mode) => {
  env.db.insertMemory(makeMemory({ id: "stale", title: "Authentication policy" }));
  env.db.replaceEmbeddingChunks("stale", DEFAULT_EMBEDDING_MODEL, [vector]);
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 0, mismatched: 1 });
  expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL }).map((row) => row.id)).toEqual(["stale"]);
  expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL)).toEqual([]);
  const keyword = new GnosysSearch(env.tmpDir);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  const load = vi.spyOn(embeddings, "init").mockRejectedValue(new Error("Must not load"));
  try {
    const search = new GnosysHybridSearch(keyword, embeddings, new GnosysResolver(), env.tmpDir, env.db);
    const result = await search.searchWithStatus("Authentication", 5, mode);
    expect(result.kind).toBe("keyword-fallback");
    if (result.kind !== "keyword-fallback") throw new Error("Expected keyword fallback");
    expect(result.note).toBe(`1 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
    expect(result.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["stale", ["keyword"]]]);
    expect(load.mock.calls).toEqual([]);
  } finally { keyword.close(); embeddings.close(); }
});

it.each([false, true])("re-embed all=%s replaces stale dtype and leaves fully matched coverage", async (all) => {
  env.db.insertMemory(makeMemory({ id: "stale" }));
  env.db.replaceEmbeddingChunks("stale", DEFAULT_EMBEDDING_MODEL, [vector]);
  vi.stubEnv("GNOSYS_HOME", env.tmpDir);
  vi.spyOn(GnosysEmbeddings.prototype, "embedChunks").mockResolvedValue([[new Float32Array([0, 1])]]);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await runReembedCommand(async () => new GnosysResolver(), { all });
  expect(output.mock.calls.map(([text]) => text).join("")).toContain("Re-embed complete: 1/1 memories embedded.");
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 1, mismatched: 0 });
  expect(env.db.getMemoryEmbeddingChunks("stale")).toEqual({ modelId: DEFAULT_EMBEDDING_MODEL, dtype: "fp32", vectors: [Buffer.from(new Float32Array([0, 1]).buffer)] });
  expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL })).toEqual([]);
});

it("migrates v6 to v7 idempotently and keeps untagged 7.0.1 MiniLM matched", () => {
  env.db.insertMemory(makeMemory({ id: "minilm" }));
  env.db.updateEmbedding("minilm", vector);
  env.db.insertMemory(makeMemory({ id: "granite" }));
  env.db.replaceEmbeddingChunks("granite", DEFAULT_EMBEDDING_MODEL, [vector]);
  env.db.close();
  const fixture = new DatabaseSync(join(env.tmpDir, "gnosys.db"));
  const columns = fixture.prepare("PRAGMA table_info(memory_chunk_vectors)").all();
  if (columns.some((column) => column.name === "dtype")) fixture.exec("ALTER TABLE memory_chunk_vectors DROP COLUMN dtype");
  fixture.exec("PRAGMA user_version = 6");
  fixture.close();
  for (let run = 0; run < 3; run++) {
    env.db = new GnosysDB(env.tmpDir);
    expect(env.db.getSchemaVersion()).toBe(7);
    expect(env.db.getMemoryEmbeddingChunks("minilm")).toEqual({ modelId: MINILM_MODEL, dtype: null, vectors: [vector] });
    expect(env.db.getMemoryEmbeddingChunks("granite")).toEqual({ modelId: DEFAULT_EMBEDDING_MODEL, dtype: null, vectors: [vector] });
    expect(env.db.getEmbeddingCoverage(MINILM_MODEL)).toEqual({ matched: 1, mismatched: 1 });
    expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 0, mismatched: 2 });
    expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: MINILM_MODEL }).map((row) => row.id)).toEqual(["granite"]);
    env.db.close();
    const raw = new DatabaseSync(join(env.tmpDir, "gnosys.db"));
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
    expect(raw.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('memory_chunk_vectors') WHERE name = 'dtype'").get()?.count).toBe(1);
    if (run === 0) raw.exec("PRAGMA user_version = 6");
    raw.close();
  }
});

it.each([null, "q8", "fp32"])("preserves dtype %s across remote push and pull", async (dtype) => {
  const remote = await createTestEnv("dtype-remote");
  const receiver = await createTestEnv("dtype-receiver");
  const push = new RemoteSync(env.db, remote.tmpDir);
  const pull = new RemoteSync(receiver.db, remote.tmpDir);
  try {
    env.db.insertMemory(makeMemory({ id: "copied" }));
    env.db.replaceEmbeddingChunks("copied", DEFAULT_EMBEDDING_MODEL, [vector], "copy", dtype);
    expect((await push.push()).errors).toEqual([]);
    expect((await pull.pull()).errors).toEqual([]);
    for (const db of [remote.db, receiver.db]) {
      expect(db.getMemoryEmbeddingChunks("copied")).toEqual({ modelId: DEFAULT_EMBEDDING_MODEL, dtype, vectors: [vector] });
      expect(db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual(dtype === "fp32" ? { matched: 1, mismatched: 0 } : { matched: 0, mismatched: 1 });
    }
  } finally {
    push.closeRemote(); pull.closeRemote();
    await cleanupTestEnv(remote); await cleanupTestEnv(receiver);
  }
});

it("treats any stale chunk as pending and rejects mixed dtype copies", () => {
  env.db.insertMemory(makeMemory({ id: "mixed" }));
  env.db.replaceEmbeddingChunks("mixed", DEFAULT_EMBEDDING_MODEL, [vector, vector], "inference");
  const raw = new DatabaseSync(join(env.tmpDir, "gnosys.db"));
  try { raw.exec("UPDATE memory_chunk_vectors SET dtype = 'q8' WHERE chunk_index = 1"); }
  finally { raw.close(); }
  expect(env.db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL)).toEqual({ matched: 0, mismatched: 1 });
  expect(env.db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL }).map((row) => row.id)).toEqual(["mixed"]);
  expect(() => env.db.getMemoryEmbeddingChunks("mixed")).toThrow("Mixed embedding dtypes for memory mixed");
});
