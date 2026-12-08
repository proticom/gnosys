import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL } from "../lib/embeddingModels.js";
import { GnosysHybridSearch } from "../lib/hybridSearch.js";
import { GnosysSearch } from "../lib/search.js";
import { GnosysResolver } from "../lib/resolver.js";
import { cleanupTestEnv, createTestEnv, makeFrontmatter, makeMemory, type TestEnv } from "./_helpers.js";

vi.mock("@huggingface/transformers", () => ({
  env: {}, pipeline: () => { throw new Error("Unexpected model load"); },
}));

let env: TestEnv;
let search: GnosysSearch;
let embeddings: GnosysEmbeddings;
let legacy: GnosysEmbeddings;
let resolver: GnosysResolver;
beforeEach(async () => {
  env = await createTestEnv("legacy-coverage", { withStore: true });
  for (const id of ["converted", "old", "missing"]) {
    await env.store!.writeMemory("decisions", `${id}.md`, makeFrontmatter({ id, title: `Authentication ${id}` }), "Authentication policy");
  }
  search = new GnosysSearch(env.tmpDir);
  await search.reindex(env.store!);
  embeddings = new GnosysEmbeddings(env.tmpDir, DEFAULT_EMBEDDING_MODEL);
  legacy = new GnosysEmbeddings(env.tmpDir, MINILM_MODEL);
  embeddings.storeEmbedding("decisions/converted.md", new Float32Array([1, 0]), "converted");
  legacy.storeEmbedding("decisions/old.md", new Float32Array([0, 1]), "old");
  legacy.storeEmbedding("decisions/deleted.md", new Float32Array([1, 0]), "deleted");
  resolver = new GnosysResolver();
  await resolver.addProjectStore(env.tmpDir);
});
afterEach(async () => {
  vi.restoreAllMocks(); search.close(); embeddings.close(); legacy.close(); await cleanupTestEnv(env);
});

it.each(["semantic", "hybrid"] as const)("keeps legacy %s keyword-only until visible vectors match", async (mode) => {
  const embed = vi.spyOn(embeddings, "embed").mockRejectedValue(new Error("Must not embed"));
  const coverage = vi.spyOn(embeddings, "getEmbeddingCoverage");
  const hybrid = new GnosysHybridSearch(search, embeddings, resolver, env.tmpDir);
  const result = await hybrid.searchWithStatus("Authentication", 10, mode);
  expect(result.kind).toBe("keyword-fallback");
  if (result.kind !== "keyword-fallback") throw new Error("Expected fallback");
  expect(result.note).toBe(`1 memories still need re-embedding for ${DEFAULT_EMBEDDING_MODEL}. Using keyword search. Run gnosys re-embed.`);
  expect(result.results.map((hit) => hit.memoryId).sort()).toEqual(["converted", "missing", "old"]);
  expect(result.results.map((hit) => hit.sources)).toEqual([["keyword"], ["keyword"], ["keyword"]]);
  expect(coverage).toHaveBeenCalledTimes(1);
  expect(embed.mock.calls).toEqual([]);
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  await hybrid.hybridSearch("Authentication", 10, mode);
  expect(warning).toHaveBeenCalledExactlyOnceWith(`Gnosys: ${result.note}`);
});

it("runs legacy semantic search when indexed vectors match, ignoring missing and stale vectors", async () => {
  embeddings.storeEmbedding("decisions/old.md", new Float32Array([0, 1]), "old");
  vi.spyOn(embeddings, "embed").mockResolvedValue(new Float32Array([1, 0]));
  const hybrid = new GnosysHybridSearch(search, embeddings, resolver, env.tmpDir);
  const result = await hybrid.searchWithStatus("unrelated", 10, "semantic");
  expect(result.kind).toBe("requested");
  expect(result.results.map((hit) => [hit.memoryId, hit.sources, hit.score])).toEqual([
    ["converted", ["semantic"], 1], ["old", ["semantic"], 0],
  ]);
});

it.each(["archived", "superseded"] as const)("excludes %s legacy mismatches only with activeOnly", async (status) => {
  await env.store!.writeMemory("decisions", "old.md", makeFrontmatter({ id: "old", title: "Authentication old", status }), "Authentication policy");
  await search.reindex(env.store!);
  vi.spyOn(embeddings, "embed").mockResolvedValue(new Float32Array([1, 0]));
  const hybrid = new GnosysHybridSearch(search, embeddings, resolver, env.tmpDir);
  const active = await hybrid.searchWithStatus("unrelated", 10, "semantic", true);
  expect(active.kind).toBe("requested");
  expect(active.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["converted", ["semantic"]]]);
  const history = await hybrid.searchWithStatus("Authentication", 10, "semantic", false);
  expect(history.kind).toBe("keyword-fallback");
});

it("counts store-prefixed paths when both legacy databases use memory fallback", async () => {
  const unavailable = join(env.tmpDir, "no-directory");
  const memorySearch = new GnosysSearch(unavailable);
  const memoryEmbeddings = new GnosysEmbeddings(unavailable, MINILM_MODEL);
  try {
    memorySearch.addDbMemories([makeMemory({ id: "old", title: "Authentication old" })], "project");
    memoryEmbeddings.storeEmbedding("project:general/old.md", new Float32Array([1, 0]), "old");
    expect(memoryEmbeddings.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL, memorySearch.getEmbeddingVisibility(true))).toEqual({ matched: 0, mismatched: 1 });
    vi.spyOn(memoryEmbeddings, "getModelId").mockResolvedValue(DEFAULT_EMBEDDING_MODEL);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const hybrid = new GnosysHybridSearch(memorySearch, memoryEmbeddings, resolver, unavailable);
    const results = await hybrid.hybridSearch("Authentication", 10, "semantic");
    expect(results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["old", ["keyword"]]]);
  } finally { memorySearch.close(); memoryEmbeddings.close(); }
});


it.each(["semantic", "hybrid"] satisfies Array<"semantic" | "hybrid">)("keeps legacy %s silent when no vectors exist", async (mode) => {
  embeddings.clear();
  search.clearIndex();
  search.addDbMemories([makeMemory({ id: "unembedded", title: "Authentication unembedded" })]);
  const embed = vi.spyOn(embeddings, "embed").mockRejectedValue(new Error("Must not embed"));
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const hybrid = new GnosysHybridSearch(search, embeddings, resolver, env.tmpDir);
  const results = await hybrid.hybridSearch("Authentication", 10, mode);
  expect(results.map((hit) => [hit.memoryId, hit.sources])).toEqual(mode === "semantic" ? [] : [["unembedded", ["keyword"]]]);
  expect(warning.mock.calls).toEqual([]);
  expect(embed.mock.calls).toEqual([]);

  const coverage = vi.spyOn(embeddings, "getEmbeddingCoverage");
  const outcome = await hybrid.searchWithStatus("Authentication", 10, mode);
  expect(outcome.kind).toBe("keyword-fallback");
  if (outcome.kind !== "keyword-fallback") throw new Error("Expected fallback");
  expect(outcome.note).toBe(`Semantic embeddings unavailable — ${mode} search ran keyword-only. No embeddings indexed. Run gnosys_reindex to build embeddings and enable semantic recall (CLI: gnosys reindex).`);
  expect(outcome.results.map((hit) => [hit.memoryId, hit.sources])).toEqual([["unembedded", ["keyword"]]]);
  expect(coverage).toHaveBeenCalledTimes(1);
  expect(warning.mock.calls).toEqual([]);
  expect(embed.mock.calls).toEqual([]);
});
