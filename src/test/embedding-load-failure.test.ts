import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import type { Domain } from "node:domain";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GnosysEmbeddings } from "../lib/embeddings.js";
import { EmbeddingUnavailableError, EMBEDDING_FALLBACK_NOTE } from "../lib/embeddingHealth.js";
import { DEFAULT_EMBEDDING_MODEL } from "../lib/embeddingModels.js";
import { GnosysHybridSearch } from "../lib/hybridSearch.js";
import { GnosysSearch } from "../lib/search.js";
import { GnosysResolver } from "../lib/resolver.js";
import { cleanupTestEnv, createTestEnv, makeMemory, type TestEnv } from "./_helpers.js";

const runtime = vi.hoisted(() => {
  const pipeline = Object.assign(async () => ({ tolist: () => [[1, ...Array<number>(383).fill(0)]] }), {
    dispose: vi.fn(async () => {}),
    tokenizer: Object.assign(() => [], { encode: () => [1], decode: () => "chunk" }),
  });
  return { pipeline, load: vi.fn(async () => pipeline) };
});
vi.mock("@huggingface/transformers", () => ({ env: {}, pipeline: runtime.load }));

const domains = vi.hoisted((): Domain[] => []);
vi.mock("node:domain", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:domain")>();
  return {
    ...original,
    create: () => {
      const domain = original.create();
      domains.push(domain);
      return domain;
    },
  };
});

let env: TestEnv;
beforeEach(async () => {
  domains.length = 0;
  env = await createTestEnv("embedding-load-failure");
  vi.stubEnv("GNOSYS_CACHE_DIR", join(env.tmpDir, "cache"));
  runtime.load.mockReset().mockResolvedValue(runtime.pipeline);
  runtime.pipeline.dispose.mockClear();
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTestEnv(env); });

it("lets domain errors escape after a successful embedding load", async () => {
  const escaped: unknown[] = [];
  const uncaught = (error: Error) => { escaped.push(error); };
  process.on("uncaughtException", uncaught);
  try {
    await new GnosysEmbeddings(env.tmpDir).init();
    expect(domains).toHaveLength(1);
    expect(Reflect.get(process, "domain")).toBe(undefined);
    const error = new Error("unrelated error after embedding load");
    try { domains[0].emit("error", error); }
    catch (caught) { escaped.push(caught); }
    expect(escaped).toEqual([error]);
  } finally { process.off("uncaughtException", uncaught); }
  expect(process.listeners("uncaughtException")).not.toContain(uncaught);
});

it.each(["resolves", "rejects", "stays pending"])("contains detached fetch rejection when pipeline %s", async (ending) => {
  const listeners = process.listeners("unhandledRejection");
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  runtime.load.mockImplementationOnce(async () => {
    void delay(5).then(() => { throw new TypeError("fetch failed: model.onnx_data"); });
    await delay(20);
    if (ending === "rejects") throw new Error("main weights failed");
    if (ending === "stays pending") await new Promise(() => {});
    return runtime.pipeline;
  });
  try {
    const embedder = new GnosysEmbeddings(env.tmpDir);
    await expect(embedder.init()).rejects.toThrow(EmbeddingUnavailableError);
    await delay(30);
    expect(unhandled.mock.calls).toEqual([]);
    expect(runtime.pipeline.dispose).toHaveBeenCalledTimes(ending === "resolves" ? 1 : 0);
    expect(process.listeners("unhandledRejection")).toEqual([...listeners, unhandled]);
    expect((await embedder.embed("retry"))[0]).toBe(1);
  } finally { process.off("unhandledRejection", unhandled); }
  expect(process.listeners("unhandledRejection")).toEqual(listeners);
}, 3000);

it("contains an immediate detached rejection before accepting a resolved pipeline", async () => {
  runtime.load.mockImplementationOnce(async () => {
    void Promise.reject(new TypeError("fetch failed: model.onnx_data"));
    return runtime.pipeline;
  });
  await expect(new GnosysEmbeddings(env.tmpDir).init()).rejects.toThrow("Run gnosys doctor, then retry gnosys re-embed.");
});

it.each(["hybrid", "semantic"] as const)("returns keyword results for %s after a detached model fetch failure", async (mode) => {
  runtime.load.mockImplementationOnce(async () => {
    void delay(5).then(() => { throw new TypeError("fetch failed: model.onnx_data"); });
    await delay(20);
    return runtime.pipeline;
  });
  env.db.insertMemory(makeMemory({ id: "load-fallback", title: "Zebra database", content: "Zebra" }));
  env.db.replaceEmbeddingChunks("load-fallback", DEFAULT_EMBEDDING_MODEL, [Buffer.from(new Float32Array(384).buffer)]);
  const embeddings = new GnosysEmbeddings(env.tmpDir);
  const search = new GnosysSearch(env.tmpDir);
  try {
    const hybrid = new GnosysHybridSearch(search, embeddings, await GnosysResolver.resolveForProject(env.tmpDir), env.tmpDir, env.db);
    const outcome = await hybrid.searchWithStatus("Zebra", 5, mode);
    expect(outcome.kind).toBe("keyword-fallback");
    expect(outcome.results.map(({ relativePath, sources }) => ({ relativePath, sources }))).toEqual([
      { relativePath: "load-fallback", sources: ["keyword"] },
    ]);
    if (outcome.kind !== "keyword-fallback") throw new Error("Expected keyword fallback");
    expect(outcome.note).toBe(EMBEDDING_FALLBACK_NOTE);
    expect(outcome.diagnostic).toContain("fetch failed: model.onnx_data");
    await delay(30);
  } finally { search.close(); embeddings.close(); }
});

it("keeps real-runtime partial-cache searches and MCP alive without swallowing unrelated rejections", () => {
  const result = spawnSync(process.execPath, [resolve("scripts/check-embedding-offline.mjs")], {
    encoding: "utf8", timeout: 30000,
    env: { ...process.env, HOME: env.tmpDir, GNOSYS_HOME: join(env.tmpDir, "brain") },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Offline embedding checks passed");
});
