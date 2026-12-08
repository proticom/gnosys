import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, MINILM_MODEL, type EmbeddingModelId } from "../lib/embeddingModels.js";
import { backfillCentralDbEmbeddings, embeddingText } from "../lib/embedDb.js";
import { cleanupTestEnv, createTestEnv, makeMemory, type TestEnv } from "./_helpers.js";

const runtime = vi.hoisted(() => {
  const encode = (text: string) => Array.from(text, (char) => char.codePointAt(0)!);
  const tokenizer = Object.assign(vi.fn((texts: string[], options: { max_length: number; padding?: boolean; truncation?: boolean }) =>
    texts.map((text) => encode(text).slice(0, options.max_length - 2))), {
    encode,
    decode: (tokens: number[]) => String.fromCodePoint(...tokens),
  });
  const run = Object.assign(vi.fn(async (texts: string[], _options: unknown) => ({
    tolist: () => run.tokenizer(texts, { padding: true, truncation: true, max_length: 8192 }).map((ids: number[]) =>
      [ids[0] ?? 0, ids.at(-1) ?? 0, ids.length,
        texts.length > 1 ? texts.reduce((sum, text) => sum + text.length, 0) * 500 : 0,
        ...Array<number>(380).fill(0)]),
  })), { tokenizer });
  return { tokenizer, run, load: vi.fn(async () => run), env: {} };
});
vi.mock("@huggingface/transformers", () => ({ pipeline: runtime.load, env: runtime.env }));

let env: TestEnv;
beforeEach(async () => {
  env = await createTestEnv("granite-runtime");
  runtime.run.tokenizer = runtime.tokenizer;
  vi.clearAllMocks();
  vi.stubEnv("GNOSYS_CACHE_DIR", join(env.tmpDir, "cache"));
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTestEnv(env); });

describe("tokenizer chunking and bounded inference", () => {
  it("uses Granite fp32, CLS, normalization, and exact overlapping windows", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const text = Array.from({ length: 2000 }, (_, i) => String.fromCodePoint(4096 + i)).join("");
    const [chunks] = await embedder.embedChunks([text]);
    expect(chunks.map((vec) => Array.from(vec.slice(0, 3)))).toEqual([
      [4096, 5117, 1022], [4990, 6011, 1022], [5884, 6095, 212],
    ]);
    expect(runtime.load).toHaveBeenCalledWith("feature-extraction", DEFAULT_EMBEDDING_MODEL, { dtype: "fp32" });
    expect(runtime.run.mock.calls.map((call) => call[1])).toEqual(Array(3).fill({ pooling: "cls", normalize: true }));
    expect(runtime.tokenizer.mock.calls[0][1]).toEqual({ padding: true, truncation: true, max_length: 1024 });
    expect(runtime.env).toEqual({ cacheDir: join(env.tmpDir, "cache") });
  });

  it("keeps boundary texts whole, handles empty input, and restores batch order", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const chunks = await embedder.embedChunks(["", "a".repeat(1022), "b".repeat(1023)]);
    expect(chunks.map((vectors) => vectors.map((vector) => vector[2]))).toEqual([[0], [1022], [1022, 129]]);
    expect(await embedder.embedBatch([])).toEqual([]);
  });

  it("sorts by token length and runs one input per inference call", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const texts = [...Array<string>(19).fill("x".repeat(2000)), ...Array<string>(33).fill("s")];
    const vectors = await embedder.embedBatch(texts);
    expect(vectors.map((vector) => vector[2])).toEqual([...Array<number>(19).fill(1022), ...Array<number>(33).fill(1)]);
    expect(runtime.run.mock.calls.map(([batch]) => batch.length)).toEqual(Array(52).fill(1));
    expect(runtime.run.mock.calls.map(([batch]) => batch[0].length)).toEqual([
      ...Array(33).fill(1), ...Array(19).fill(2000),
    ]);
  });

  it("selects MiniLM fp32 through gnosys.json with mean pooling and its 512-token window", async () => {
    await writeFile(join(env.tmpDir, "gnosys.json"), JSON.stringify({ embeddings: { model: MINILM_MODEL } }));
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const [chunks] = await embedder.embedChunks(["m".repeat(620)]);
    expect(chunks.map((chunk) => chunk[2])).toEqual([510, 238]);
    expect(runtime.load).toHaveBeenCalledWith("feature-extraction", MINILM_MODEL, { dtype: "fp32" });
    expect(runtime.run.mock.calls[0][1]).toEqual({ pooling: "mean", normalize: true });
    expect(runtime.tokenizer.mock.calls[0][1].max_length).toBe(512);
  });
});

it.each<EmbeddingModelId>([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL])("stores batch-invariant chunks for mixed memory lengths with %s", async (modelId) => {
  const embedder = new GnosysEmbeddings(env.tmpDir, modelId);
  const memories = [
    makeMemory({ id: "short", title: "Short", content: "Hello" }),
    makeMemory({ id: "medium", title: "Medium", content: "Different text. ".repeat(12) }),
    makeMemory({ id: "long", title: "Long", content: "🌱a🌷b🌻c".repeat(260) }),
  ];
  for (const memory of memories) env.db.insertMemory(memory);
  expect(await backfillCentralDbEmbeddings(env.db, embedder, { mode: "pending" })).toEqual({ embedded: 3, total: 3 });
  const expectedCounts = modelId === MINILM_MODEL ? [1, 1, 4] : [1, 1, 2];
  const { chunkTokens, overlap } = EMBEDDING_MODELS[modelId];
  const { tokenizer } = await embedder.init();
  for (const [index, memory] of memories.entries()) {
    const tokens = tokenizer.encode(embeddingText(memory), { add_special_tokens: false });
    const stored = env.db.getMemoryEmbeddingChunks(memory.id);
    expect(stored?.modelId).toBe(modelId);
    expect(stored?.vectors.length).toBe(expectedCounts[index]);
    if (!stored) throw new Error("Missing stored chunks");
    for (const [chunkIndex, buffer] of stored.vectors.entries()) {
      const start = chunkIndex * (chunkTokens - 2 - overlap);
      const text = tokenizer.decode(tokens.slice(start, start + chunkTokens - 2), { skip_special_tokens: true });
      const query = await embedder.embed(text);
      const vector = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
      const dot = vector.reduce((sum, value, i) => sum + value * query[i], 0);
      const cosine = dot / (Math.hypot(...vector) * Math.hypot(...query));
      expect(cosine).toBeGreaterThanOrEqual(0.999);
    }
  }
});

it.each([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL] as const)("validates the configured dimensions for %s", async (modelId) => {
  const previous = EMBEDDING_MODELS[modelId].dims;
  EMBEDDING_MODELS[modelId].dims = 3;
  try {
    const embedder = new GnosysEmbeddings(env.tmpDir, modelId);
    runtime.run.mockResolvedValueOnce({ tolist: () => [[1, 0, 0]] });
    expect(Array.from((await embedder.embedBatch(["sample"]))[0])).toEqual([1, 0, 0]);
    await expect(embedder.embedBatch(["sample"])).rejects.toThrow("Embedding model failed");
  } finally { EMBEDDING_MODELS[modelId].dims = previous; }
});
