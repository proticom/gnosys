import { z } from "zod";

export const DEFAULT_EMBEDDING_MODEL = "onnx-community/granite-embedding-small-english-r2-ONNX";
export const MINILM_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EmbeddingModelIdSchema = z.enum([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL]);
export type EmbeddingModelId = z.infer<typeof EmbeddingModelIdSchema>;

export const EMBEDDING_MODELS = {
  [DEFAULT_EMBEDDING_MODEL]: { dtype: "fp32", dims: 384, pooling: "cls", chunkTokens: 1024, overlap: 128 },
  [MINILM_MODEL]: { dtype: "fp32", dims: 384, pooling: "mean", chunkTokens: 512, overlap: 128 },
} satisfies Record<EmbeddingModelId, { dtype: "fp32"; dims: number; pooling: "cls" | "mean"; chunkTokens: number; overlap: number }>;

export type EmbeddingVisibility =
  | { kind: "index"; path: string; activeOnly: boolean }
  | { kind: "paths"; json: string };

export type EmbeddingCoverage = { matched: number; mismatched: number };

export function embeddingMatchSql(modelId: EmbeddingModelId, modelColumn = "model_id", dtypeColumn = "dtype"): { clause: string; params: [string, string, number] } {
  return {
    clause: `(${modelColumn} = ? AND (COALESCE(${dtypeColumn} = ?, 0) OR (${dtypeColumn} IS NULL AND ?)))`,
    params: [modelId, EMBEDDING_MODELS[modelId].dtype, Number(modelId === MINILM_MODEL)],
  };
}

export function embeddingMismatchMessage(modelId: EmbeddingModelId, count: number): string {
  return `${count} memories still need re-embedding for ${modelId}. Using keyword search. Run gnosys re-embed.`;
}
