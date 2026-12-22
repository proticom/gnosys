/**
 * Regression tests for the v5.13.0 dream-state pollution bug.
 *
 * dream-resume.test.ts ran GnosysDreamEngine in-process without setting
 * GNOSYS_HOME, so every `npm test` wrote its 5-fixture watermark into the
 * developer's REAL ~/.gnosys/dream-state.json — chronically suppressing
 * scheduled Dream ("not dreamworthy yet") over the real brain. This was
 * the "Dream Mode only sees 5 memories" symptom.
 *
 * Two layers under test: (1) the global vitest setup gives every worker a
 * throwaway GNOSYS_HOME, so in-process engines can't touch the real home;
 * (2) the engine accepts an explicit stateDir (defense in depth).
 *
 * Also covers the v5.13.0 embedding-health phase's no-model guarantees:
 * with zero embeddings initialized it must skip (never auto-download the
 * ~23 MB model) while still reporting the coverage gap.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { GnosysDB } from "../lib/db.js";
import { GnosysConfigSchema, type GnosysConfig } from "../lib/config.js";
import { GnosysDreamEngine } from "../lib/dream.js";
import { getDreamStatePath } from "../lib/dreamRunLog.js";
import { makeMemory } from "./_helpers.js";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, MINILM_MODEL, type EmbeddingModelId } from "../lib/embeddingModels.js";

function baseConfig(): GnosysConfig {
  return GnosysConfigSchema.parse({ llm: { defaultProvider: "ollama" }, dream: { enabled: true } });
}

const decayOnlyDream = {
  enabled: true,
  minMemories: 1,
  selfCritique: false,
  generateSummaries: false,
  discoverRelationships: false,
};

let tmp: string;
let db: GnosysDB;
let prevGnosysHome: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gnosys-dream-iso-"));
  prevGnosysHome = process.env.GNOSYS_HOME;
  process.env.GNOSYS_HOME = tmp;
  db = new GnosysDB(tmp);
  for (let i = 1; i <= 3; i++) {
    db.insertMemory(makeMemory({ id: `iso-${i}`, title: `Iso Memory ${i}` }));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  if (prevGnosysHome === undefined) {
    delete process.env.GNOSYS_HOME;
  } else {
    process.env.GNOSYS_HOME = prevGnosysHome;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("dream-state isolation (v5.13.0)", () => {


  it("engine.dream() writes dream-state.json under GNOSYS_HOME, not the real home", async () => {
    const engine = new GnosysDreamEngine(db, baseConfig(), decayOnlyDream);
    await engine.dream();

    const statePath = path.join(tmp, "dream-state.json");
    expect(fs.existsSync(statePath)).toBe(true);
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    expect(state.lastMemoryCount).toBe(3);
  });

  it("an explicit stateDir overrides GNOSYS_HOME (defense in depth)", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gnosys-dream-statedir-"));
    try {
      const engine = new GnosysDreamEngine(db, baseConfig(), decayOnlyDream, {
        stateDir,
      });
      await engine.dream();

      expect(JSON.parse(fs.readFileSync(path.join(stateDir, "dream-state.json"), "utf8")).lastMemoryCount).toBe(3);
      expect(fs.existsSync(path.join(tmp, "dream-state.json"))).toBe(false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("getDreamStatePath accepts a baseDir override", () => {
    expect(getDreamStatePath("/explicit/dir")).toBe("/explicit/dir/dream-state.json");
    expect(getDreamStatePath()).toBe(path.join(tmp, "dream-state.json"));
  });
});

describe("embedding-health phase (v5.13.0)", () => {
  it("reports the coverage gap but never auto-downloads the model when embeddings were never initialized", async () => {
    const engine = new GnosysDreamEngine(db, baseConfig(), decayOnlyDream);
    const report = await engine.dream();

    expect(report.embeddingHealth).toEqual({ model: DEFAULT_EMBEDDING_MODEL, matched: 0, mismatched: 0, missing: 3, total: 3, missingBefore: 3, embedded: 0 });
    const phase = report.phases?.find((p) => p.name === "embedding-health");
    expect(phase?.status).toBe("skipped");
    expect(phase?.reason).toContain("run gnosys_reindex");
    expect(report.errors.filter((e) => e.includes("Embedding"))).toEqual([]);
  });

  it("skips cleanly when every memory is already embedded", async () => {
    const vec = Buffer.from(new Float32Array([1, 2, 3, 4]).buffer);
    for (let i = 1; i <= 3; i++) {
      db.replaceEmbeddingChunks(`iso-${i}`, DEFAULT_EMBEDDING_MODEL, [vec], "inference");
    }

    const engine = new GnosysDreamEngine(db, baseConfig(), decayOnlyDream);
    const report = await engine.dream();

    expect(report.embeddingHealth).toEqual({ model: DEFAULT_EMBEDDING_MODEL, matched: 3, mismatched: 0, missing: 0, total: 3, missingBefore: 0, embedded: 0 });
    const phase = report.phases?.find((p) => p.name === "embedding-health");
    expect(phase?.status).toBe("skipped");
    expect(phase?.reason).toBe("all memories embedded");
  });

  it.each([DEFAULT_EMBEDDING_MODEL, MINILM_MODEL] satisfies EmbeddingModelId[])("reports mixed coverage for %s without automatically re-embedding", async (model) => {
    const other = model === DEFAULT_EMBEDDING_MODEL ? MINILM_MODEL : DEFAULT_EMBEDDING_MODEL;
    const vec = Buffer.from(new Float32Array([1, 0]).buffer);
    db.replaceEmbeddingChunks("iso-1", model, [vec], "inference");
    db.replaceEmbeddingChunks("iso-2", other, [vec], "inference");
    const init = vi.spyOn(GnosysEmbeddings.prototype, "init").mockRejectedValue(new Error("Must not download"));
    const progress = vi.fn();
    const report = await new GnosysDreamEngine(db, { ...baseConfig(), embeddings: { model } }, decayOnlyDream).dream(progress);
    expect(report.embeddingHealth).toEqual({ model, matched: 1, mismatched: 1, missing: 1, total: 3, missingBefore: 1, embedded: 0 });
    expect(progress).toHaveBeenCalledWith("embedding-health", `${model}: 1 matched, 1 mismatched, 1 missing`);
    expect(report.phases?.find((phase) => phase.name === "embedding-health")?.reason).toBe(`1 memories still need re-embedding for ${model}. Using keyword search. Run gnosys re-embed.`);
    expect(db.getMemoryEmbeddingChunks("iso-2")?.modelId).toBe(other);
    expect(init.mock.calls).toEqual([]);
  });
});
