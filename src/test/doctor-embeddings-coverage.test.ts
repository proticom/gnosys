import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GnosysDB } from "../lib/db.js";
import { GnosysResolver } from "../lib/resolver.js";
import { makeMemory } from "./_helpers.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL } from "../lib/embeddingModels.js";

// Keep doctor's LLM connectivity probe off the network (a local Ollama would
// otherwise be contacted).
vi.mock("../lib/llm.js", () => ({
  isProviderAvailable: () => ({ available: false, error: "disabled in test" }),
  getLLMProvider: () => { throw new Error("LLM must not be constructed in this test"); },
}));

const vector = () => Buffer.from(new Float32Array([1, 0, 0]).buffer);

async function runDoctor(json = false): Promise<string[]> {
  const { runDoctorCommand } = await import("../lib/doctorCommand.js");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await runDoctorCommand(async () => new GnosysResolver(), { json });
    return log.mock.calls.map((args) => args.join(" "));
  } finally {
    log.mockRestore();
  }
}

describe("gnosys doctor reports embedding coverage from the central DB", () => {
  let home: string;
  let db: GnosysDB;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gnosys-doctor-embeddings-"));
    vi.stubEnv("GNOSYS_HOME", home);
    vi.stubEnv("GNOSYS_LOCAL_ONLY", "1");
    db = new GnosysDB(home);
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("reports configured-model coverage and re-embedding guidance for mixed vectors", async () => {
    db.insertMemory(makeMemory({ id: "emb-1", embedding: vector() }));
    db.insertMemory(makeMemory({ id: "emb-2", embedding: vector(), tier: "archive" }));
    db.insertMemory(makeMemory({ id: "emb-3" }));
    db.replaceEmbeddingChunks("emb-1", DEFAULT_EMBEDDING_MODEL, [vector()], "inference");

    const lines = await runDoctor();

    expect(lines).toContain("  Embeddings: 1 of 3 memories (33.3%)");
    expect(lines).toContain(`  Model: ${DEFAULT_EMBEDDING_MODEL}`);
    expect(lines).toContain("  Coverage: 1 matched, 1 mismatched, 1 missing");
    expect(lines).toContain("  ⚠ Search stays keyword-only until re-embedding completes. Run gnosys re-embed.");
    expect(JSON.parse((await runDoctor(true)).join("\n")).centralDb.embeddings).toEqual({
      model: DEFAULT_EMBEDDING_MODEL, matched: 1, mismatched: 1, missing: 1, embedded: 1, total: 3, percent: 33.3,
    });
  });

  it("honors global MiniLM configuration without a project store", async () => {
    writeFileSync(join(home, "gnosys.json"), JSON.stringify({ embeddings: { model: MINILM_MODEL } }));
    db.insertMemory(makeMemory({ id: "full-1", embedding: vector() }));
    db.insertMemory(makeMemory({ id: "full-2", embedding: vector() }));
    db.replaceEmbeddingChunks("full-1", MINILM_MODEL, [vector()], "inference");
    db.replaceEmbeddingChunks("full-2", MINILM_MODEL, [vector()], "inference");

    const lines = await runDoctor();

    expect(lines).toContain("  Embeddings: 2 of 2 memories (100.0%)");
    expect(lines).toContain(`  Model: ${MINILM_MODEL}`);
    expect(lines).toContain("  Coverage: 2 matched, 0 mismatched, 0 missing");
    expect(lines.filter((line) => line.includes("Run gnosys re-embed"))).toEqual([]);
  });
});
