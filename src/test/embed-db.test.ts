

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL, type EmbeddingModelId } from "../lib/embeddingModels.js";
import type { GnosysEmbeddings } from "../lib/embeddings.js";
import {
  embeddingText,
  float32ToBuffer,
  backfillCentralDbEmbeddings,
  embedMemoryIntoDb,
} from "../lib/embedDb.js";
import { createTestEnv, cleanupTestEnv, makeMemory, type TestEnv } from "./_helpers.js";

function vecFor(text: string): Float32Array {
  const v = new Float32Array(4);
  v[0] = text.length;
  v[1] = 1;
  return v;
}

const fakeEmbedder = {
  getModelId: async () => DEFAULT_EMBEDDING_MODEL,
  embedChunks: async (texts: string[]) => texts.map((text) => [vecFor(text)]),
} satisfies Pick<GnosysEmbeddings, "getModelId" | "embedChunks">;

describe("embeddingText", () => {
  it("joins title, relevance, tags, content — same recipe as the file-store reindex", () => {
    const text = embeddingText({
      id: "m1",
      title: "My Title",
      relevance: "keyword cloud",
      tags: '["alpha","beta"]',
      content: "Body text.",
    });
    expect(text).toBe("My Title\nkeyword cloud\nalpha beta\nBody text.");
  });

  it("handles object-shaped tags and plain-string tags", () => {
    expect(
      embeddingText({ id: "m", title: "T", relevance: null, tags: '{"domain":["x"],"type":["y"]}', content: "C" })
    ).toBe("T\n\nx y\nC");
    expect(
      embeddingText({ id: "m", title: "T", relevance: "r", tags: "plain tags", content: "C" })
    ).toBe("T\nr\nplain tags\nC");
  });
});

describe("float32ToBuffer", () => {
  it("round-trips through the Buffer shape the DB stores", () => {
    const vec = new Float32Array([1.5, -2.25, 0, 42]);
    const buf = float32ToBuffer(vec);
    expect(buf.byteLength).toBe(16);
    const back = new Float32Array(buf.buffer, buf.byteOffset, 4);
    expect(Array.from(back)).toEqual([1.5, -2.25, 0, 42]);
  });
});

describe("backfillCentralDbEmbeddings", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await createTestEnv("embed-db");
    for (let i = 1; i <= 5; i++) {
      env.db.insertMemory(makeMemory({ id: `emb-${i}`, title: `Memory ${i}`, content: `Content ${i}` }));
    }
  });

  afterEach(async () => {
    await cleanupTestEnv(env);
  });

  it.each<EmbeddingModelId>([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL])("mirrors only MiniLM and finishes %s without reselecting completed memories", async (modelId) => {
    const embedder = { ...fakeEmbedder, getModelId: async () => modelId };
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 5, total: 5 });
    const raw = new DatabaseSync(join(env.tmpDir, "gnosys.db"), { readOnly: true });
    try {
      expect(raw.prepare("SELECT COUNT(*) AS count FROM memories WHERE embedding IS NOT NULL").get()).toEqual({ count: modelId === MINILM_MODEL ? 5 : 0 });
    } finally { raw.close(); }
    expect(env.db.getEmbeddingCoverage(modelId)).toEqual({ matched: 5, mismatched: 0 });
    expect(env.db.getMemoryEmbeddingChunks("emb-1")).toEqual({ dtype: "fp32", modelId, vectors: [Buffer.from(new Float32Array([36, 1, 0, 0]).buffer)] });
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 0, total: 0 });
    expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "missing" })).toEqual({ embedded: 0, total: 0 });
  });

  it("fills memories without stored vectors in missing mode", async () => {
    expect(env.db.getEmbeddingCount()).toBe(0);
    expect(env.db.countMemoriesMissingEmbedding()).toBe(5);

    const result = await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "missing" });

    expect(result).toEqual({ embedded: 5, total: 5 });
    expect(env.db.getEmbeddingCount()).toBe(5);
    expect(env.db.countMemoriesMissingEmbedding()).toBe(0);
  });

  it("missing mode is incremental — already-embedded rows are untouched", async () => {
    await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "missing" });
    env.db.insertMemory(makeMemory({ id: "emb-new", title: "Newcomer", content: "New content" }));

    const result = await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "missing" });

    expect(result).toEqual({ embedded: 1, total: 1 });
    expect(env.db.getEmbeddingCount()).toBe(6);
    expect(env.db.getMemoryEmbeddingChunks("emb-1")?.vectors[0]).toEqual(Buffer.from(new Float32Array([36, 1, 0, 0]).buffer));
    expect(env.db.getMemoryEmbeddingChunks("emb-new")?.vectors[0]).toEqual(Buffer.from(new Float32Array([38, 1, 0, 0]).buffer));
  });

  it("all mode regenerates every row (reindex semantics)", async () => {
    await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "missing" });
    for (let i = 1; i <= 5; i++) env.db.updateEmbedding(`emb-${i}`, Buffer.from(new Float32Array([99, 99, 99, 99]).buffer));
    const result = await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "all" });
    expect(result).toEqual({ embedded: 5, total: 5 });
    expect(env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL).map(({ vector }) => Array.from(new Float32Array(vector.buffer, vector.byteOffset, 4))))
      .toEqual([[36, 1, 0, 0], [36, 1, 0, 0], [36, 1, 0, 0], [36, 1, 0, 0], [36, 1, 0, 0]]);
  });

  it("respects the limit option and reports progress", async () => {
    const seen: string[] = [];
    const result = await backfillCentralDbEmbeddings(env.db, fakeEmbedder, {
      mode: "missing",
      limit: 2,
      onProgress: (_c, _t, id) => seen.push(id),
    });
    expect(result).toEqual({ embedded: 2, total: 2 });
    expect(seen).toHaveLength(2);
    expect(env.db.countMemoriesMissingEmbedding()).toBe(3);
  });

  it("stored vectors are readable through the DB-search path", async () => {
    await backfillCentralDbEmbeddings(env.db, fakeEmbedder, { mode: "missing" });
    const all = env.db.getEmbeddingChunks(DEFAULT_EMBEDDING_MODEL);
    expect(all).toHaveLength(5);
    const first = new Float32Array(all[0].vector.buffer, all[0].vector.byteOffset, 4);
    expect(first[1]).toBe(1);
  });
});

describe("embedMemoryIntoDb", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await createTestEnv("embed-one");
  });

  afterEach(async () => {
    await cleanupTestEnv(env);
  });

  it("embeds a single memory", async () => {
    env.db.insertMemory(makeMemory({ id: "single-1", title: "Solo", content: "Solo content" }));
    const ok = await embedMemoryIntoDb(env.db, fakeEmbedder, "single-1");
    expect(ok).toBe(true);
    expect(env.db.getMemoryEmbeddingChunks("single-1")?.vectors[0]).toEqual(Buffer.from(new Float32Array([35, 1, 0, 0]).buffer));
  });

  it("returns false for a missing memory id", async () => {
    const ok = await embedMemoryIntoDb(env.db, fakeEmbedder, "does-not-exist");
    expect(ok).toBe(false);
  });
});
