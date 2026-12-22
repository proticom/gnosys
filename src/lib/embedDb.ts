import type { GnosysDB } from "./db.js";
import type { GnosysEmbeddings } from "./embeddings.js";

type ChunkEmbedder = Pick<GnosysEmbeddings, "getModelId" | "embedChunks">;

const BACKFILL_MEMORY_GROUP_SIZE = 512;

export interface EmbeddableMemoryRow {
  id: string;
  title: string;
  relevance: string | null;
  tags: string;
  content: string;
}

/**
 * The text recipe — identical to the file-store reindex in hybridSearch.ts
 * (title, relevance keywords, tags, content) so query-vs-document
 * similarity behaves the same in both modes.
 */
export function embeddingText(m: EmbeddableMemoryRow): string {
  let tags = m.tags || "";
  try {
    const parsed = JSON.parse(tags);
    if (Array.isArray(parsed)) {
      tags = parsed.join(" ");
    } else if (parsed && typeof parsed === "object") {
      tags = Object.values(parsed).flat().join(" ");
    }
  } catch {
    // already a plain string
  }
  return `${m.title}\n${m.relevance || ""}\n${tags}\n${m.content}`;
}

/** View a Float32Array as the Buffer shape memories.embedding stores. */
export function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export async function backfillCentralDbEmbeddings(
  db: GnosysDB,
  embeddings: ChunkEmbedder,
  opts: {
    mode?: "missing" | "all" | "pending";
    batchSize?: number;
    limit?: number;
    onProgress?: (current: number, total: number, id: string) => void;
  } = {}
): Promise<{ embedded: number; total: number }> {
  if (!db.isAvailable() || !db.isMigrated()) return { embedded: 0, total: 0 };

  const modelId = await embeddings.getModelId();
  const mode = opts.mode ?? "missing";
  const rows = db.getMemoriesForEmbedding(mode === "pending" ? { kind: mode, modelId } : { kind: mode }, opts.limit);
  const total = rows.length;
  if (total === 0) return { embedded: 0, total: 0 };

  const batchSize = opts.batchSize || BACKFILL_MEMORY_GROUP_SIZE;
  let embedded = 0;

  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const vectors = await embeddings.embedChunks(batch.map(embeddingText));
    if (mode === "all" && i === 0) db.beginEmbeddingRebuild(modelId);
    for (let j = 0; j < batch.length; j++) {
      const current = db.getMemory(batch[j].id);
      if (!current || embeddingText(current) !== embeddingText(batch[j])) continue;
      db.replaceEmbeddingChunks(batch[j].id, modelId, vectors[j].map(float32ToBuffer), "inference");
      embedded++;
      opts.onProgress?.(embedded, total, batch[j].id);
    }
  }

  return { embedded, total };
}

/**
 * Store one memory's chunks. Return false if the memory is missing or changes
 * during inference. Throw on embedder failure.
 */
export async function embedMemoryIntoDb(
  db: GnosysDB,
  embeddings: ChunkEmbedder,
  id: string
): Promise<boolean> {
  const mem = db.getMemory(id);
  if (!mem) return false;
  const modelId = await embeddings.getModelId();
  const [vectors] = await embeddings.embedChunks([embeddingText(mem)]);
  const current = db.getMemory(id);
  if (!current || embeddingText(current) !== embeddingText(mem)) return false;
  db.replaceEmbeddingChunks(id, modelId, vectors.map(float32ToBuffer), "inference");
  return true;
}
