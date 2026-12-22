import { prepare } from "./sqliteStatement.js";

let Database: typeof import("node:sqlite").DatabaseSync | null = null;
try {
  Database = (await import("node:sqlite")).DatabaseSync;
} catch {
  // node:sqlite unavailable — embeddings features disabled
}
import path from "path";
import fs from "fs/promises";
import { create as createDomain } from "node:domain";
import { enableWAL } from "./lock.js";
import { EmbeddingUnavailableError, embeddingFailureMessage } from "./embeddingHealth.js";

import { z } from "zod";
import { loadConfig } from "./config.js";
import { EMBEDDING_MODELS, embeddingMatchSql, MINILM_MODEL, type EmbeddingCoverage, type EmbeddingVisibility, type EmbeddingModelId } from "./embeddingModels.js";

type Pipeline = {
  (texts: string[], options: { pooling: "cls" | "mean"; normalize: boolean }): Promise<{ tolist(): unknown }>;
  dispose?(): Promise<unknown>;
  tokenizer: {
    (texts: string[], options: Record<string, unknown>): unknown;
    encode(text: string, options: { add_special_tokens: false }): number[];
    decode(tokens: number[], options: { skip_special_tokens: true }): string;
  };
};

export class GnosysEmbeddings {
  private db: any = null;
  private modelColumn = "model_id";
  private dtypeColumn = "dtype";
  private searchIndexPath: string | null = null;
  private modelId: EmbeddingModelId | undefined;
  private initialization: Promise<Pipeline> | null = null;

  constructor(private storePath: string, modelId?: EmbeddingModelId) {
    this.modelId = modelId;
  }

  async getModelId(): Promise<EmbeddingModelId> {
    this.modelId ??= (await loadConfig(this.storePath)).embeddings.model;
    return this.modelId;
  }

  async init(): Promise<Pipeline> {
    this.initialization ??= this.loadModel().catch((error: unknown) => {
      this.initialization = null;
      if (error instanceof EmbeddingUnavailableError) throw error;
      throw new EmbeddingUnavailableError(`Embedding model failed: ${error instanceof Error ? error.message : String(error)}. Run gnosys doctor, then retry gnosys re-embed.`);
    });
    return this.initialization;
  }

  private async loadModel(): Promise<Pipeline> {
    const modelId = await this.getModelId();
    const cacheDir = process.env.GNOSYS_CACHE_DIR || path.join(
      process.env.HOME || process.env.USERPROFILE || "/tmp", ".cache", "gnosys"
    );
    await fs.mkdir(cacheDir, { recursive: true });
    let transformers: typeof import("@huggingface/transformers");
    try {
      transformers = await import("@huggingface/transformers");
    } catch (error) {
      throw new EmbeddingUnavailableError(embeddingFailureMessage(error));
    }
    transformers.env.cacheDir = cacheDir;
    const pipeline = await new Promise<Pipeline>((resolve, reject) => {
      const loading = createDomain();
      let failed = false;
      const fail = (error: unknown) => { failed = true; reject(error); };
      loading.on("error", fail);
      loading.run(() => {
        transformers.pipeline("feature-extraction", modelId, { dtype: EMBEDDING_MODELS[modelId].dtype })
          .then((pipeline: Pipeline) => {
            setImmediate(() => {
              if (failed) {
                void pipeline.dispose?.().catch(fail);
                return;
              }
              loading.off("error", fail);
              resolve(pipeline);
            });
          }, fail);
      });
    });
    // transformers.js feature-extraction omits max_length; its tokenizer accepts it.
    pipeline.tokenizer = new Proxy(pipeline.tokenizer, {
      apply(target, receiver, [texts, options]) {
        return Reflect.apply(target, receiver, [texts, { ...options, max_length: EMBEDDING_MODELS[modelId].chunkTokens }]);
      },
    });
    return pipeline;
  }

  openDb(): any {
    if (this.db && this.modelColumn === "model_id" && this.dtypeColumn === "dtype") return this.db;
    if (!Database) return null;

    if (!this.db) {
      const dbPath = path.join(this.storePath, ".config", "embeddings.db");
      try {
        this.db = new Database(dbPath);
      } catch {
        this.db = new Database(":memory:");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS embeddings (
          file_path TEXT PRIMARY KEY,
          embedding BLOB NOT NULL,
          content_hash TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          model_id TEXT NOT NULL DEFAULT '${MINILM_MODEL}',
          dtype TEXT
        );
      `);
    }

    const columns = prepare(this.db, "PRAGMA table_info(embeddings)").all() as Array<{ name: string }>;
    this.modelColumn = columns.some((column) => column.name === "model_id") ? "model_id" : `'${MINILM_MODEL}'`;
    this.dtypeColumn = columns.some((column) => column.name === "dtype") ? "dtype" : "NULL";
    return this.db;
  }

  async embed(text: string): Promise<Float32Array> {
    return (await this.embedBatch([text]))[0];
  }

  async embedChunks(texts: string[]): Promise<Float32Array[][]> {
    if (texts.length === 0) return [];
    const pipeline = await this.init();
    const model = EMBEDDING_MODELS[await this.getModelId()];
    const span = model.chunkTokens - 2;
    const chunks = texts.map((text) => {
      const ids = pipeline.tokenizer.encode(text, { add_special_tokens: false });
      if (ids.length <= span) return [text];
      const parts: string[] = [];
      for (let start = 0; start < ids.length; start += span - model.overlap) {
        parts.push(pipeline.tokenizer.decode(ids.slice(start, start + span), { skip_special_tokens: true }));
        if (start + span >= ids.length) break;
      }
      return parts;
    });
    const vectors = await this.embedBatch(chunks.flat());
    let offset = 0;
    return chunks.map((parts) => {
      const result = vectors.slice(offset, offset + parts.length);
      offset += parts.length;
      return result;
    });
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipeline = await this.init();
    const model = EMBEDDING_MODELS[await this.getModelId()];
    const order = texts.map((text, index) => ({
      text, index,
      length: Math.min(pipeline.tokenizer.encode(text, { add_special_tokens: false }).length + 2, model.chunkTokens),
    })).sort((a, b) => a.length - b.length);
    const results: Float32Array[] = new Array(texts.length);
    try {
      for (const item of order) {
        const output = await pipeline([item.text], { pooling: model.pooling, normalize: true });
        const [vector] = z.array(z.array(z.number().finite()).length(model.dims)).length(1).parse(output.tolist());
        results[item.index] = new Float32Array(vector);
      }
      return results;
    } catch (error) {
      throw new EmbeddingUnavailableError(`Embedding model failed: ${error instanceof Error ? error.message : String(error)}. Run gnosys doctor, then retry gnosys re-embed.`);
    }
  }

  storeEmbedding(filePath: string, embedding: Float32Array, contentHash: string): void {
    const db = this.openDb();
    if (this.modelColumn !== "model_id") {
      db.exec(`ALTER TABLE embeddings ADD COLUMN model_id TEXT NOT NULL DEFAULT '${MINILM_MODEL}'`);
      this.modelColumn = "model_id";
    }
    if (this.dtypeColumn !== "dtype") {
      db.exec("ALTER TABLE embeddings ADD COLUMN dtype TEXT");
      this.dtypeColumn = "dtype";
    }
    enableWAL(db);
    const buffer = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    const modelId = this.modelId ?? MINILM_MODEL;
    prepare(db, 
      "INSERT OR REPLACE INTO embeddings (file_path, embedding, content_hash, updated_at, model_id, dtype) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(filePath, buffer, contentHash, new Date().toISOString(), modelId, EMBEDDING_MODELS[modelId].dtype);
  }

  getEmbedding(filePath: string): Float32Array | null {
    const db = this.openDb();
    const row = prepare(db, "SELECT embedding FROM embeddings WHERE file_path = ?").get(filePath) as
      | { embedding: Buffer }
      | undefined;
    if (!row) return null;
    return new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
  }

  getEmbeddingCoverage(modelId: EmbeddingModelId, visibility: EmbeddingVisibility): EmbeddingCoverage {
    const db = this.openDb();
    const modelColumn = this.modelColumn === "model_id" ? "e.model_id" : this.modelColumn;
    const dtypeColumn = this.dtypeColumn === "dtype" ? "e.dtype" : this.dtypeColumn;
    const match = embeddingMatchSql(modelId, modelColumn, dtypeColumn);
    if (visibility.kind === "index") {
      if (this.searchIndexPath !== visibility.path) {
        if (this.searchIndexPath) db.exec("DETACH DATABASE search_index");
        prepare(db, "ATTACH DATABASE ? AS search_index").run(visibility.path);
        this.searchIndexPath = visibility.path;
      }
      return prepare(db, `
        SELECT COALESCE(SUM(${match.clause}), 0) AS matched,
          COUNT(*) - COALESCE(SUM(${match.clause}), 0) AS mismatched
        FROM search_index.search_metadata m JOIN embeddings e ON e.file_path = m.relative_path
        ${visibility.activeOnly ? "WHERE COALESCE(m.status, 'active') = 'active' AND m.tier = 'active' AND NULLIF(m.superseded_by, '') IS NULL" : ""}
      `).get(...match.params, ...match.params) as EmbeddingCoverage;
    }
    return prepare(db, `
      SELECT COALESCE(SUM(${match.clause}), 0) AS matched,
        COUNT(*) - COALESCE(SUM(${match.clause}), 0) AS mismatched
      FROM json_each(?) p JOIN embeddings e ON e.file_path = p.value
    `).get(...match.params, ...match.params, visibility.json) as EmbeddingCoverage;
  }

  getAllEmbeddings(modelId?: EmbeddingModelId): { filePath: string; embedding: Float32Array; contentHash: string }[] {
    const db = this.openDb();
    const match = modelId ? embeddingMatchSql(modelId, this.modelColumn, this.dtypeColumn) : null;
    const rows = prepare(db, `SELECT file_path, embedding, content_hash FROM embeddings ${match ? `WHERE ${match.clause}` : ""}`).all(...(match?.params ?? [])) as {
      file_path: string;
      embedding: Buffer;
      content_hash: string;
    }[];

    return rows.map((r) => ({
      filePath: r.file_path,
      embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
      contentHash: r.content_hash,
    }));
  }

  /**
   * Check if an embedding exists and is up to date.
   */
  isUpToDate(filePath: string, contentHash: string): boolean {
    const db = this.openDb();
    const row = prepare(db, "SELECT content_hash FROM embeddings WHERE file_path = ?").get(filePath) as
      | { content_hash: string }
      | undefined;
    return row?.content_hash === contentHash;
  }

  /**
   * Count stored embeddings.
   */
  count(): number {
    const db = this.openDb();
    const row = prepare(db, "SELECT COUNT(*) as cnt FROM embeddings").get() as { cnt: number };
    return row.cnt;
  }

  /**
   * Check if embeddings exist (without loading the model).
   */
  hasEmbeddings(): boolean {
    try {
      return this.count() > 0;
    } catch {
      return false;
    }
  }

  /**
   * Clear all embeddings.
   */
  clear(): void {
    const db = this.openDb();
    db.exec("DELETE FROM embeddings");
  }

  /**
   * Cosine similarity between two vectors.
   * Assumes both are normalized (which all-MiniLM-L6-v2 with normalize=true gives us).
   */
  static cosineSimilarity(a: Float32Array, b: Float32Array): number {
    let dot = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
    }
    return dot;
  }

  /**
   * Simple content hash for change detection.
   */
  static contentHash(content: string): string {
    // Simple FNV-1a hash — fast, good enough for change detection
    let hash = 2166136261;
    for (let i = 0; i < content.length; i++) {
      hash ^= content.charCodeAt(i);
      hash = (hash * 16777619) >>> 0;
    }
    return hash.toString(36);
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
    this.searchIndexPath = null;
  }
}

