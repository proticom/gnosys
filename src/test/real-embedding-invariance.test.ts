import { expect, it } from "vitest";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL, type EmbeddingModelId } from "../lib/embeddingModels.js";
import { cleanupTestEnv, createTestEnv } from "./_helpers.js";

it.skipIf(process.env.GNOSYS_REAL_MODEL_TEST !== "1").each<EmbeddingModelId>([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL])(
  "real fp32 %s is deterministic across repeated calls and mixed batches",
  async (modelId) => {
    const env = await createTestEnv("real-embedding-invariance");
    const embedder = new GnosysEmbeddings(env.tmpDir, modelId);
    const texts = [
      "The database stores persistent memories.",
      "Mixed lengths must not change the resulting embeddings. ".repeat(300),
      "Short query.",
      "The database stores persistent memories.",
    ];
    try {
      const reference = await embedder.embed(texts[0]);
      for (let repeat = 0; repeat < 5; repeat++) {
        expect(GnosysEmbeddings.cosineSimilarity(reference, await embedder.embed(texts[0]))).toBeGreaterThanOrEqual(0.999);
      }
      const mixed = await embedder.embedBatch(texts);
      const mixedChunks = await embedder.embedChunks(texts);
      expect(mixedChunks[1].length).toBeGreaterThan(1);
      for (const [index, text] of texts.entries()) {
        const alone = await embedder.embed(text);
        expect(GnosysEmbeddings.cosineSimilarity(alone, mixed[index])).toBeGreaterThanOrEqual(0.999);
        const [aloneChunks] = await embedder.embedChunks([text]);
        expect(mixedChunks[index].length).toBe(aloneChunks.length);
        for (const [chunkIndex, chunk] of aloneChunks.entries()) {
          expect(GnosysEmbeddings.cosineSimilarity(chunk, mixedChunks[index][chunkIndex])).toBeGreaterThanOrEqual(0.999);
        }
      }
    } finally { embedder.close(); await cleanupTestEnv(env); }
  },
  600_000,
);
