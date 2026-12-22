import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GnosysDB } from "../lib/db.js";
import { GnosysResolver } from "../lib/resolver.js";
import { DEFAULT_CONFIG } from "../lib/config.js";
import { collectDashboardData, formatDashboard, formatDashboardJSON } from "../lib/dashboard.js";
import { makeMemory } from "./_helpers.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL } from "../lib/embeddingModels.js";

// Keep the provider probe off the network (a local Ollama would otherwise be contacted).
vi.mock("../lib/llm.js", () => ({
  isProviderAvailable: () => ({ available: false, error: "disabled in test" }),
}));

const vector = () => Buffer.from(new Float32Array([1, 0, 0]).buffer);

describe("dashboard reports embedding coverage from the central DB", () => {
  let home: string;
  let db: GnosysDB;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gnosys-dashboard-embeddings-"));
    vi.stubEnv("GNOSYS_HOME", home);
    vi.stubEnv("GNOSYS_LOCAL_ONLY", "1");
    db = new GnosysDB(home);
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const collect = () => collectDashboardData(new GnosysResolver(), DEFAULT_CONFIG, "test", db);

  it("counts matched, mismatched and missing vectors for the configured model", async () => {
    db.insertMemory(makeMemory({ id: "emb-1", embedding: vector() }));
    db.insertMemory(makeMemory({ id: "emb-2", embedding: vector() }));
    db.insertMemory(makeMemory({ id: "emb-3", embedding: vector(), tier: "archive" }));
    db.insertMemory(makeMemory({ id: "bare-1" }));
    db.insertMemory(makeMemory({ id: "bare-2" }));
    db.replaceEmbeddingChunks("emb-1", DEFAULT_EMBEDDING_MODEL, [vector()], "inference");

    const data = await collect();

    expect(data.embeddings).toEqual({ model: DEFAULT_EMBEDDING_MODEL, matched: 1, mismatched: 2, missing: 2, embedded: 1, total: 5 });
    expect(JSON.parse(formatDashboardJSON(data)).embeddings).toEqual({ model: DEFAULT_EMBEDDING_MODEL, matched: 1, mismatched: 2, missing: 2, embedded: 1, total: 5 });
    const text = formatDashboard(data);
    expect(text).toContain("  1 of 5 memories embedded (20.0%)");
    expect(text).toContain("  Model: onnx-community/");
    expect(text).toContain("    granite-embedding-small-english-r2-ONNX");
    expect(text).toContain("  Matched: 1");
    expect(text).toContain("  Mismatched: 2");
    expect(text).toContain("  Missing: 2");
    expect(text).toContain("  ⚠ Search is keyword-only until re-embedded.");
    expect(text).toContain("  Run gnosys re-embed.");
  });

  it("shows full coverage for a configured MiniLM model without a re-embed hint", async () => {
    db.insertMemory(makeMemory({ id: "full-1", embedding: vector() }));
    db.insertMemory(makeMemory({ id: "full-2", embedding: vector() }));
    db.replaceEmbeddingChunks("full-1", MINILM_MODEL, [vector()], "inference");
    db.replaceEmbeddingChunks("full-2", MINILM_MODEL, [vector()], "inference");

    const data = await collectDashboardData(new GnosysResolver(), { ...DEFAULT_CONFIG, embeddings: { model: MINILM_MODEL } }, "test", db);

    expect(data.embeddings).toEqual({ model: MINILM_MODEL, matched: 2, mismatched: 0, missing: 0, embedded: 2, total: 2 });
    const text = formatDashboard(data);
    expect(text).toContain("  2 of 2 memories embedded (100.0%)");
    expect(text).toContain("  Matched: 2");
    expect(text).toContain("  Mismatched: 0");
    expect(text).toContain("  Missing: 0");
    expect(text).not.toContain("Run gnosys re-embed");
  });

  it("prints four-digit coverage counts without truncating their labels", async () => {
    const data = await collect();
    const text = formatDashboard({ ...data, embeddings: {
      model: DEFAULT_EMBEDDING_MODEL, matched: 1186, mismatched: 1186, missing: 1187, embedded: 1186, total: 3559,
    } });
    expect(text).toContain("  Matched: 1186");
    expect(text).toContain("  Mismatched: 1186");
    expect(text).toContain("  Missing: 1187");
    expect(text).toContain("  Run gnosys re-embed.");
  });
});
