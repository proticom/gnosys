import { DEFAULT_EMBEDDING_MODEL, embeddingMismatchMessage, type EmbeddingModelId } from "./embeddingModels.js";

import { isVisibleInProject, type GnosysDB, type DbMemory, type ProjectVisibility } from "./db.js";
import type { SearchResult, DiscoverResult } from "./search.js";
import type { HybridSearchResult, SearchMode } from "./searchTypes.js";
import { rankReplacements } from "./searchStatus.js";

// ─── Cosine similarity for inline embeddings ────────────────────────────

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function bufferToFloat32(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

// ─── DB Search Adapter ──────────────────────────────────────────────────

export class GnosysDbSearch {
  private db: GnosysDB;

  constructor(db: GnosysDB) {
    this.db = db;
  }

  /**
   * FTS5 search — compatible with GnosysSearch.search()
   */
  search(query: string, limit: number = 20, activeOnly: boolean = false): SearchResult[] {
    const results = this.db.searchFts(query, limit, activeOnly);
    return results.map((r) => ({
      relative_path: r.id,      // In db mode, we use memory ID as the key
      title: r.title,
      snippet: r.snippet,
      rank: r.rank,
      status: r.status, tier: r.tier, modified: r.modified, superseded_by: r.superseded_by,
    }));
  }

  /**
   * FTS5 discover — compatible with GnosysSearch.discover()
   */
  discover(query: string, limit: number = 20, activeOnly: boolean = false): DiscoverResult[] {
    const results = this.db.discoverFts(query, limit, activeOnly);
    return results.map((r) => ({
      relative_path: r.id,      // In db mode, we use memory ID as the key
      title: r.title,
      relevance: r.relevance,
      rank: r.rank,
      status: r.status, tier: r.tier, modified: r.modified, superseded_by: r.superseded_by,
    }));
  }

  /**
   * Hybrid search — all-in-one: FTS5 + optional semantic + archive tier.
   * Replaces GnosysHybridSearch.hybridSearch() when db is available.
   */
  async hybridSearch(
    query: string,
    limit: number = 15,
    mode: SearchMode = "hybrid",
    embedQuery?: (text: string) => Promise<Float32Array>,
    activeOnly: boolean = false,
    visibility?: ProjectVisibility,
    modelId: EmbeddingModelId = DEFAULT_EMBEDDING_MODEL,
    onFallback: (message: string) => void = (message) => console.error(`Gnosys: ${message}`),
    onNoEmbeddings?: () => void,
  ): Promise<HybridSearchResult[]> {
    if (mode !== "keyword") {
      const coverage = this.db.getEmbeddingCoverage(modelId, activeOnly, visibility);
      if (coverage.mismatched > 0) {
        onFallback(embeddingMismatchMessage(modelId, coverage.mismatched));
        mode = "keyword";
      } else if (coverage.matched === 0) {
        onNoEmbeddings?.();
        if (mode === "semantic") return [];
        mode = "keyword";
      }
    }

    const candidateLimit = limit * 2;
    let results: HybridSearchResult[];

    if (mode === "keyword") {
      results = this.keywordSearch(query, candidateLimit, activeOnly, visibility);
    } else if (mode === "semantic" && embedQuery) {
      results = await this.semanticSearch(query, candidateLimit, embedQuery, activeOnly, visibility, modelId);
    } else if (mode === "hybrid" && embedQuery) {
      const [kw, sem] = await Promise.all([
        this.keywordSearch(query, candidateLimit, activeOnly, visibility),
        this.semanticSearch(query, candidateLimit, embedQuery, activeOnly, visibility, modelId),
      ]);
      results = this.rrfFusion(kw, sem, candidateLimit);
    } else {
      results = this.keywordSearch(query, candidateLimit, activeOnly, visibility);
    }

    if (!activeOnly && results.length < limit) {
      const existing = new Set(results.map((result) => result.relativePath));
      const remaining = limit - results.length;
      const archived = this.keywordSearch(query, remaining * 2, false, visibility)
        .filter((result) => result.fromArchive && !existing.has(result.relativePath))
        .slice(0, remaining);
      results.push(...archived.map((result) => ({
        ...result, score: 0.001, sources: ["archive"] satisfies HybridSearchResult["sources"],
      })));
    }

    return this.db.hideForeignReplacements(
      activeOnly ? results.slice(0, limit) : this.rankResults(results, limit, visibility),
      visibility,
    );
  }

  private rankResults(results: HybridSearchResult[], limit: number, visibility: ProjectVisibility | undefined): HybridSearchResult[] {
    return rankReplacements({
      results, limit, key: (result) => result.relativePath,
      replacement: (result) => {
        const memory = result.superseded_by ? this.db.getMemory(result.superseded_by) : null;
        return memory && isVisibleInProject(memory, visibility) ? {
          relativePath: memory.id, memoryId: memory.id,
          title: memory.title, snippet: memory.content.substring(0, 200),
          score: result.score, sources: result.sources,
          status: memory.status, tier: memory.tier,
          modified: memory.modified, superseded_by: memory.superseded_by,
          fromArchive: memory.tier === "archive",
        } : null;
      },
    });
  }

  /**
   * FTS5 keyword search → HybridSearchResult
   */
  private keywordSearch(query: string, limit: number, activeOnly: boolean, visibility: ProjectVisibility | undefined): HybridSearchResult[] {
    const results = this.db.searchFts(query, limit, activeOnly, visibility);
    return results.map((r, i) => ({
      relativePath: r.id,
      title: r.title,
      snippet: r.snippet,
      score: 1 / (60 + i + 1),
      sources: ["keyword"] as ("keyword" | "semantic" | "archive")[],
      memoryId: r.id,
      fromArchive: r.tier === "archive",
      status: r.status, tier: r.tier, modified: r.modified, superseded_by: r.superseded_by,
    }));
  }

  /**
   * Semantic search using inline embeddings
   */
  private async semanticSearch(
    query: string,
    limit: number,
    embedQuery: (text: string) => Promise<Float32Array>,
    activeOnly: boolean,
    visibility: ProjectVisibility | undefined,
    modelId: EmbeddingModelId,
  ): Promise<HybridSearchResult[]> {
    const queryVec = await embedQuery(query);
    const allEmbeddings = this.db.getEmbeddingChunks(modelId, activeOnly, visibility);
    const best = new Map<string, number>();
    for (const entry of allEmbeddings) {
      if (entry.dims !== queryVec.length) continue;
      const sim = cosineSimilarity(queryVec, bufferToFloat32(entry.vector));
      best.set(entry.id, Math.max(best.get(entry.id) ?? -Infinity, sim));
    }
    const scored = Array.from(best, ([id, similarity]) => ({ id, similarity }));

    scored.sort((a, b) => b.similarity - a.similarity);
    const topN = scored.slice(0, limit);

    const results: HybridSearchResult[] = [];
    for (const item of topN) {
      const mem = this.db.getMemory(item.id);
      if (mem) {
        results.push({
          relativePath: mem.id,
          title: mem.title,
          snippet: mem.content.substring(0, 200),
          score: item.similarity,
          sources: ["semantic"],
          memoryId: mem.id,
          fromArchive: mem.tier === "archive",
          status: mem.status, tier: mem.tier, modified: mem.modified, superseded_by: mem.superseded_by,
        });
      }
    }
    return results;
  }

  /**
   * RRF fusion of keyword + semantic results
   */
  private rrfFusion(
    keywordResults: HybridSearchResult[],
    semanticResults: HybridSearchResult[],
    limit: number
  ): HybridSearchResult[] {
    const RRF_K = 60;
    const scoreMap = new Map<string, {
      score: number;
      result: HybridSearchResult;
      sources: Set<"keyword" | "semantic">;
    }>();

    for (let i = 0; i < keywordResults.length; i++) {
      const r = keywordResults[i];
      scoreMap.set(r.relativePath, {
        score: 1 / (RRF_K + i + 1),
        result: r,
        sources: new Set(["keyword"]),
      });
    }

    for (let i = 0; i < semanticResults.length; i++) {
      const r = semanticResults[i];
      const rrfScore = 1 / (RRF_K + i + 1);
      const existing = scoreMap.get(r.relativePath);
      if (existing) {
        existing.score += rrfScore;
        existing.sources.add("semantic");
      } else {
        scoreMap.set(r.relativePath, {
          score: rrfScore,
          result: r,
          sources: new Set(["semantic"]),
        });
      }
    }

    return Array.from(scoreMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => ({
        ...entry.result,
        score: entry.score,
        sources: Array.from(entry.sources),
      }));
  }

  /**
   * Load full content for search results (used by Ask engine).
   * In DB mode, we read directly from the memories table.
   */
  loadContent(results: HybridSearchResult[]): HybridSearchResult[] {
    return results.map((r) => {
      if (r.memoryId) {
        const mem = this.db.getMemory(r.memoryId);
        if (mem) {
          return { ...r, fullContent: mem.content, memoryId: mem.id };
        }
      }
      return r;
    });
  }

  /**
   * Get a memory by ID (replaces resolver.readMemory for db mode)
   */
  getMemory(id: string): DbMemory | null {
    return this.db.getMemory(id);
  }

  /**
   * Check if embeddings exist in the db
   */
  hasEmbeddings(): boolean {
    return this.db.getEmbeddingCount() > 0;
  }

  /**
   * Get embedding count
   */
  embeddingCount(): number {
    return this.db.getEmbeddingCount();
  }
}
