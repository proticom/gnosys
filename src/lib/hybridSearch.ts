
import { embeddingMismatchMessage, type EmbeddingCoverage, type EmbeddingModelId } from "./embeddingModels.js";
import type { GnosysSearch } from "./search.js";
import { GnosysEmbeddings } from "./embeddings.js";
import type { GnosysResolver, LayeredMemory } from "./resolver.js";
import { GnosysArchive } from "./archive.js";
import { GnosysDbSearch } from "./dbSearch.js";
import type { GnosysDB, ProjectVisibility } from "./db.js";
import type { HybridSearchResult, SearchMode } from "./searchTypes.js";
import { checkEmbeddingPackage, EMBEDDING_FALLBACK_NOTE, EmbeddingUnavailableError } from "./embeddingHealth.js";
import { rankReplacements } from "./searchStatus.js";

export type { HybridSearchResult, SearchMode } from "./searchTypes.js";

type SearchOutcome =
  | { kind: "requested"; results: HybridSearchResult[] }
  | { kind: "keyword-fallback"; results: HybridSearchResult[]; note: string; diagnostic?: string };

/** RRF constant k — standard value from Cormack et al. 2009 */
const RRF_K = 60;

export class GnosysHybridSearch {
  private search: GnosysSearch;
  private embeddings: GnosysEmbeddings;
  private resolver: GnosysResolver;
  private storePath: string;
  /** Set when the central DB is open; {@link useDb} decides per call whether to use it. */
  private dbSearch: GnosysDbSearch | null = null;
  /** v5.13.0: kept for central-DB embedding backfill (reindexCentralDb) */
  private gnosysDb: GnosysDB | null = null;

  constructor(
    search: GnosysSearch,
    embeddings: GnosysEmbeddings,
    resolver: GnosysResolver,
    storePath: string,
    gnosysDb?: GnosysDB
  ) {
    this.search = search;
    this.embeddings = embeddings;
    this.resolver = resolver;
    this.storePath = storePath;

    if (gnosysDb?.isAvailable()) {
      this.dbSearch = new GnosysDbSearch(gnosysDb);
      this.gnosysDb = gnosysDb;
    }
  }

  /**
   * True once the central DB holds memories. Checked per call so a long-lived
   * MCP server that started on an empty brain switches to the DB as soon as
   * memories arrive. Project-scoped reads always use the DB: only DB rows
   * carry a project_id.
   */
  private useDb(visibility?: ProjectVisibility): boolean {
    return visibility !== undefined || this.gnosysDb?.isMigrated() === true;
  }

  async searchWithStatus(
    query: string,
    limit = 15,
    mode: SearchMode = "hybrid",
    activeOnly = false,
    visibility?: ProjectVisibility,
  ): Promise<SearchOutcome> {
    if (mode === "keyword") {
      return { kind: "requested", results: await this.hybridSearch(query, limit, mode, activeOnly, visibility) };
    }
    const runtime = checkEmbeddingPackage();
    let reason: string;
    if (runtime.kind === "unavailable") {
      reason = runtime.message;
    } else {
      try {
        let fallback: string | undefined;
        let noEmbeddings = false;
        const results = await this.hybridSearch(query, limit, mode, activeOnly, visibility,
          (message) => { fallback = message; }, () => { noEmbeddings = true; });
        if (noEmbeddings) {
          return {
            kind: "keyword-fallback",
            results: mode === "semantic" ? await this.hybridSearch(query, limit, "keyword", activeOnly, visibility) : results,
            note: EMBEDDING_FALLBACK_NOTE,
            diagnostic: `Semantic embeddings unavailable — ${mode} search ran keyword-only. No embeddings indexed. Run gnosys_reindex to build embeddings and enable semantic recall (CLI: gnosys reindex).`,
          };
        }
        return fallback ? { kind: "keyword-fallback", results, note: fallback } : { kind: "requested", results };
      } catch (error) {
        if (!(error instanceof EmbeddingUnavailableError)) throw error;
        reason = error.message;
      }
    }
    return {
      kind: "keyword-fallback",
      results: await this.hybridSearch(query, limit, "keyword", activeOnly, visibility),
      note: EMBEDDING_FALLBACK_NOTE,
      diagnostic: `Semantic embeddings unavailable — ${mode} search ran keyword-only. ${reason}`,
    };
  }

  /**
   * Main hybrid search entry point.
   * Keeps history visible and puts linked replacements before their predecessors.
   * `visibility` limits both legs to one project plus user and global memories.
   */
  async hybridSearch(
    query: string,
    limit: number = 15,
    mode: SearchMode = "hybrid",
    activeOnly: boolean = false,
    visibility?: ProjectVisibility,
    onFallback: (message: string) => void = (message) => console.error(`Gnosys: ${message}`),
    onNoEmbeddings?: () => void,
  ): Promise<HybridSearchResult[]> {
    if (this.dbSearch && this.useDb(visibility)) {
      const embedQuery = (text: string) => this.embeddings.embed(text);
      return this.dbSearch.hybridSearch(query, limit, mode, embedQuery, activeOnly, visibility, await this.embeddings.getModelId(), onFallback, onNoEmbeddings);
    }
    if (visibility) {
      throw new Error("Project-scoped hybrid search needs the central Gnosys database. Omit projectRoot to search all stores.");
    }

    if (mode !== "keyword") {
      const modelId = await this.embeddings.getModelId();
      const coverage = this.embeddings.getEmbeddingCoverage(modelId, this.search.getEmbeddingVisibility(activeOnly));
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
      results = this.keywordSearch(query, candidateLimit, activeOnly);
    } else if (mode === "semantic") {
      results = await this.semanticSearch(query, candidateLimit, activeOnly);
    } else {
      // Hybrid: run both and fuse with RRF
      const [keywordResults, semanticResults] = await Promise.all([
        this.keywordSearch(query, candidateLimit, activeOnly),
        this.semanticSearch(query, candidateLimit, activeOnly),
      ]);
      results = this.rrfFusion(keywordResults, semanticResults, candidateLimit);
    }

    // If active results are insufficient, search archive.db
    if (!activeOnly && results.length < limit) {
      const archiveResults = this.searchArchive(query, limit - results.length);
      if (archiveResults.length > 0) {
        // Deduplicate by title (archive results won't have same relativePath)
        const existingTitles = new Set(results.map((r) => r.title.toLowerCase()));
        const newArchiveResults = archiveResults.filter(
          (ar) => !existingTitles.has(ar.title.toLowerCase())
        );
        results = [...results, ...newArchiveResults];
      }
    }

    if (activeOnly || !results.some((result) => result.superseded_by)) return results.slice(0, limit);
    const byId = new Map<string, LayeredMemory>();
    const pending = results.flatMap((result) => result.superseded_by ? [result.superseded_by] : []);
    const visited = new Set<string>();
    for (const id of pending) {
      if (visited.has(id)) continue;
      visited.add(id);
      const path = this.search.getMemoryPath(id);
      const memory = path ? await this.resolver.readMemory(path) : null;
      if (!memory) continue;
      byId.set(id, memory);
      if (memory.frontmatter.superseded_by) pending.push(memory.frontmatter.superseded_by);
    }
    return rankReplacements({
      results, limit, key: (result) => result.memoryId ?? result.relativePath,
      replacement: (result) => {
        const memory = result.superseded_by ? byId.get(result.superseded_by) : null;
        return memory ? {
          ...result, relativePath: `${memory.sourceLabel}:${memory.relativePath}`,
          memoryId: memory.frontmatter.id, title: memory.frontmatter.title,
          snippet: memory.content.substring(0, 200), status: memory.frontmatter.status,
          tier: memory.frontmatter.status === "archived" ? "archive" : "active",
          fromArchive: memory.frontmatter.status === "archived",
          modified: memory.frontmatter.modified, superseded_by: memory.frontmatter.superseded_by ?? null,
        } : null;
      },
    });
  }

  /**
   * Search the archive.db for memories.
   */
  private searchArchive(query: string, limit: number): HybridSearchResult[] {
    try {
      const archive = new GnosysArchive(this.storePath);
      if (!archive.isAvailable()) return [];

      const archiveResults = archive.searchArchive(query, limit);
      const metadata = new Map(archiveResults.map((result) => {
        const archived = archive.getArchivedMemory(result.id);
        let modified = archived?.archived_date ?? "";
        let supersededBy: string | null = null;
        if (archived) {
          try {
            const frontmatter: unknown = JSON.parse(archived.yaml_frontmatter);
            if (frontmatter && typeof frontmatter === "object") {
              if ("modified" in frontmatter && typeof frontmatter.modified === "string") modified = frontmatter.modified;
              if ("superseded_by" in frontmatter && typeof frontmatter.superseded_by === "string") supersededBy = frontmatter.superseded_by;
            }
          } catch { /* Older archive rows can lack serialized frontmatter. */ }
        }
        return [result.id, { modified, superseded_by: supersededBy }];
      }));
      archive.close();

      return archiveResults.map((ar) => ({
        relativePath: `archive:${ar.category}/${ar.id}`,
        title: ar.title,
        snippet: ar.snippet,
        score: Math.abs(ar.score) > 0 ? 1 / (RRF_K + Math.abs(ar.score)) : 0.001,
        sources: ["archive"] as ("keyword" | "semantic" | "archive")[],
        memoryId: ar.id,
        fromArchive: true,
        status: "archived", tier: "archive", ...metadata.get(ar.id),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Keyword search via existing FTS5.
   */
  private keywordSearch(query: string, limit: number, activeOnly: boolean): HybridSearchResult[] {
    const results = this.search.search(query, limit, activeOnly);
    return results.map((r, i) => ({
      relativePath: r.relative_path,
      memoryId: r.memoryId,
      title: r.title,
      snippet: r.snippet,
      status: r.status, tier: r.tier, modified: r.modified, superseded_by: r.superseded_by,
      score: 1 / (RRF_K + i + 1), // RRF score based on rank position
      sources: ["keyword"] as ("keyword" | "semantic")[],
    }));
  }

  /**
   * Semantic search via embeddings cosine similarity.
   */
  private async semanticSearch(
    query: string,
    limit: number,
    activeOnly: boolean,
  ): Promise<HybridSearchResult[]> {
    const queryEmbedding = await this.embeddings.embed(query);

    const allEmbeddings = this.embeddings.getAllEmbeddings(await this.embeddings.getModelId());
    const scored: { filePath: string; similarity: number }[] = [];

    for (const entry of allEmbeddings) {
      if (entry.embedding.length !== queryEmbedding.length) continue;
      const similarity = GnosysEmbeddings.cosineSimilarity(
        queryEmbedding,
        entry.embedding
      );
      scored.push({ filePath: entry.filePath, similarity });
    }

    // Sort by similarity descending
    scored.sort((a, b) => b.similarity - a.similarity);

    // Load memory metadata for results
    const results: HybridSearchResult[] = [];
    for (const item of scored) {
      const memory = await this.resolver.readMemory(item.filePath);
      if (memory && (!activeOnly || ((memory.frontmatter.status ?? "active") === "active" && !memory.frontmatter.superseded_by))) {
        results.push({
          relativePath: item.filePath,
          title: memory.frontmatter.title,
          snippet: memory.content.substring(0, 200),
          score: item.similarity,
          sources: ["semantic"],
          memoryId: memory.frontmatter.id, status: memory.frontmatter.status,
          tier: memory.frontmatter.status === "archived" ? "archive" : "active",
          modified: memory.frontmatter.modified, superseded_by: memory.frontmatter.superseded_by ?? null,
        });
        if (results.length >= limit) break;
      }
    }

    return results;
  }

  /**
   * Reciprocal Rank Fusion — combines two ranked lists.
   * RRF score: score(d) = Σ 1/(k + rank_i(d)) for each ranking system i
   */
  private rrfFusion(
    keywordResults: HybridSearchResult[],
    semanticResults: HybridSearchResult[],
    limit: number
  ): HybridSearchResult[] {
    const scoreMap = new Map<
      string,
      { score: number; result: HybridSearchResult; sources: Set<"keyword" | "semantic"> }
    >();

    // Score keyword results
    for (let i = 0; i < keywordResults.length; i++) {
      const r = keywordResults[i];
      const rrfScore = 1 / (RRF_K + i + 1);
      scoreMap.set(r.relativePath, {
        score: rrfScore,
        result: r,
        sources: new Set(["keyword"]),
      });
    }

    // Score semantic results and merge
    for (let i = 0; i < semanticResults.length; i++) {
      const r = semanticResults[i];
      const rrfScore = 1 / (RRF_K + i + 1);
      const existing = scoreMap.get(r.relativePath);

      if (existing) {
        existing.score += rrfScore;
        existing.sources.add("semantic");
        // Use semantic snippet if keyword snippet is empty
        if (!existing.result.snippet && r.snippet) {
          existing.result.snippet = r.snippet;
        }
      } else {
        scoreMap.set(r.relativePath, {
          score: rrfScore,
          result: r,
          sources: new Set(["semantic"]),
        });
      }
    }

    // Sort by combined RRF score descending
    const fused = Array.from(scoreMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => ({
        ...entry.result,
        score: entry.score,
        sources: Array.from(entry.sources),
      }));

    return fused;
  }

  /**
   * Reindex all embeddings from all stores.
   * Returns count of files indexed.
   */
  async reindex(
    onProgress?: (current: number, total: number, filePath: string) => void
  ): Promise<number> {
    // Gather all memories from all stores
    const allMemories: LayeredMemory[] = await this.resolver.getAllMemories();

    // Clear existing embeddings
    this.embeddings.clear();

    let indexed = 0;
    const total = allMemories.length;

    // Process in batches for efficiency
    const batchSize = 32;
    for (let i = 0; i < allMemories.length; i += batchSize) {
      const batch = allMemories.slice(i, i + batchSize);

      // Prepare texts: combine title + relevance + content for embedding
      const texts = batch.map((m) => {
        const tags = Array.isArray(m.frontmatter.tags)
          ? m.frontmatter.tags.join(" ")
          : Object.values(m.frontmatter.tags).flat().join(" ");
        return `${m.frontmatter.title}\n${m.frontmatter.relevance || ""}\n${tags}\n${m.content}`;
      });

      const embeddings = await this.embeddings.embedBatch(texts);

      for (let j = 0; j < batch.length; j++) {
        const memory = batch[j];
        const embedding = embeddings[j];
        const hash = GnosysEmbeddings.contentHash(texts[j]);

        // Use the store-prefixed path for multi-store support
        const indexPath = `${memory.sourceLabel}:${memory.relativePath}`;

        this.embeddings.storeEmbedding(indexPath, embedding, hash);
        indexed++;

        onProgress?.(indexed, total, memory.relativePath);
      }
    }

    return indexed;
  }

  /**
   * v5.13.0: (re)build the central-DB memories.embedding column — the
   * vectors GnosysDbSearch actually reads. Before this, reindex only
   * embedded file-store memories into the store-local embeddings.db, so
   * DB-mode semantic search could never activate. Returns counts; no-op
   * ({0,0}) when no migrated central DB is attached.
   */
  async reindexCentralDb(
    onProgress?: (current: number, total: number, id: string) => void
  ): Promise<{ embedded: number; total: number }> {
    if (!this.gnosysDb) return { embedded: 0, total: 0 };
    const { backfillCentralDbEmbeddings } = await import("./embedDb.js");
    return backfillCentralDbEmbeddings(this.gnosysDb, this.embeddings, {
      mode: "all",
      onProgress,
    });
  }

  /**
   * Load full content for search results (used by Ask engine).
   * Handles both active memories and archived memories.
   */
  async loadContent(results: HybridSearchResult[]): Promise<HybridSearchResult[]> {
    // v2.0 DB-backed fast path
    if (this.dbSearch && this.useDb()) {
      return this.dbSearch.loadContent(results);
    }

    const enriched: HybridSearchResult[] = [];
    let archive: GnosysArchive | null = null;

    for (const r of results) {
      if (r.fromArchive && r.memoryId) {
        // Load from archive
        if (!archive) {
          archive = new GnosysArchive(this.storePath);
        }
        if (archive.isAvailable()) {
          const archived = archive.getArchivedMemory(r.memoryId);
          if (archived) {
            enriched.push({
              ...r,
              fullContent: archived.content,
            });
            continue;
          }
        }
        enriched.push(r);
      } else {
        const memory = await this.resolver.readMemory(r.relativePath);
        if (memory) {
          enriched.push({
            ...r,
            fullContent: memory.content,
            memoryId: memory.frontmatter.id,
          });
        } else {
          enriched.push(r);
        }
      }
    }

    archive?.close();
    return enriched;
  }

  async hasEmbeddings(): Promise<boolean> {
    return (await this.embeddingCoverage()).matched > 0;
  }

  async canRunSemantic(): Promise<boolean> {
    const coverage = await this.embeddingCoverage();
    return coverage.matched > 0 && coverage.mismatched === 0;
  }

  async embeddingCount(): Promise<number> {
    return (await this.embeddingCoverage()).matched;
  }

  async embeddingCoverage(): Promise<EmbeddingCoverage & { modelId: EmbeddingModelId; total: number }> {
    const modelId = await this.embeddings.getModelId();
    if (this.gnosysDb && this.useDb()) {
      return { modelId, ...this.gnosysDb.getEmbeddingCoverage(modelId), total: this.gnosysDb.getMemoryCount().total };
    }
    return {
      modelId,
      ...this.embeddings.getEmbeddingCoverage(modelId, this.search.getEmbeddingVisibility(false)),
      total: (await this.resolver.getAllMemories()).length,
    };
  }
}
