import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, MINILM_MODEL } from "../lib/embeddingModels.js";
import { cleanupTestEnv, createTestEnv, type TestEnv } from "./_helpers.js";

const runtime = vi.hoisted(() => {
  const encode = (text: string) => Array.from(text, (char) => char.codePointAt(0)!);
  const tokenizer = Object.assign(vi.fn((texts: string[], options: { max_length: number; padding?: boolean; truncation?: boolean }) =>
    texts.map((text) => encode(text).slice(0, options.max_length - 2))), {
    encode,
    decode: (tokens: number[]) => String.fromCodePoint(...tokens),
  });
  const run = Object.assign(vi.fn(async (texts: string[], _options: unknown) => ({
    tolist: () => run.tokenizer(texts, { padding: true, truncation: true, max_length: 8192 }).map((ids: number[]) =>
      [ids[0] ?? 0, ids.at(-1) ?? 0, ids.length, ...Array<number>(381).fill(0)]),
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
  it("uses Granite q8, CLS, normalization, and exact overlapping windows", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const text = Array.from({ length: 2000 }, (_, i) => String.fromCodePoint(4096 + i)).join("");
    const [chunks] = await embedder.embedChunks([text]);
    expect(chunks.map((vec) => Array.from(vec.slice(0, 3)))).toEqual([
      [4096, 5117, 1022], [4990, 6011, 1022], [5884, 6095, 212],
    ]);
    expect(runtime.load).toHaveBeenCalledWith("feature-extraction", DEFAULT_EMBEDDING_MODEL, { dtype: "q8" });
    expect(runtime.run.mock.calls.map((call) => call[1])).toEqual([{ pooling: "cls", normalize: true }]);
    expect(runtime.tokenizer.mock.calls[0][1]).toEqual({ padding: true, truncation: true, max_length: 1024 });
    expect(runtime.env).toEqual({ cacheDir: join(env.tmpDir, "cache") });
  });

  it("keeps boundary texts whole, handles empty input, and restores batch order", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const chunks = await embedder.embedChunks(["", "a".repeat(1022), "b".repeat(1023)]);
    expect(chunks.map((vectors) => vectors.map((vector) => vector[2]))).toEqual([[0], [1022], [1022, 129]]);
    expect(await embedder.embedBatch([])).toEqual([]);
  });

  it("sorts by token length and caps both padded tokens and item count", async () => {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const texts = [...Array<string>(19).fill("x".repeat(2000)), ...Array<string>(33).fill("s")];
    const vectors = await embedder.embedBatch(texts);
    expect(vectors.map((vector) => vector[2])).toEqual([...Array<number>(19).fill(1022), ...Array<number>(33).fill(1)]);
    expect(runtime.run.mock.calls.map(([batch]) => batch.length)).toEqual([32, 8, 8, 4]);
    for (const [batch] of runtime.run.mock.calls) {
      expect(batch.length * Math.max(...batch.map((text) => Math.min(text.length + 2, 1024)))).toBeLessThanOrEqual(8192);
    }
  });

  it("selects MiniLM through gnosys.json with mean pooling and its 512-token window", async () => {
    await writeFile(join(env.tmpDir, "gnosys.json"), JSON.stringify({ embeddings: { model: MINILM_MODEL } }));
    const embedder = new GnosysEmbeddings(env.tmpDir);
    const [chunks] = await embedder.embedChunks(["m".repeat(620)]);
    expect(chunks.map((chunk) => chunk[2])).toEqual([510, 238]);
    expect(runtime.load).toHaveBeenCalledWith("feature-extraction", MINILM_MODEL, { dtype: "q8" });
    expect(runtime.run.mock.calls[0][1]).toEqual({ pooling: "mean", normalize: true });
    expect(runtime.tokenizer.mock.calls[0][1].max_length).toBe(512);
  });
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
