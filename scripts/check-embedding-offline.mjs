import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GnosysDB } from "../dist/lib/db.js";
import { GnosysEmbeddings } from "../dist/lib/embeddings.js";
import { DEFAULT_EMBEDDING_MODEL, embeddingMismatchMessage } from "../dist/lib/embeddingModels.js";
import { EMBEDDING_FALLBACK_NOTE, EmbeddingUnavailableError } from "../dist/lib/embeddingHealth.js";
import { env as runtimeEnv } from "@huggingface/transformers";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = mkdtempSync(path.join(tmpdir(), "gnosys-embedding-offline-"));
const store = path.join(fixture, "store");
const brain = path.join(fixture, "brain");
const cache = path.join(fixture, "cache");
const modelDir = path.join(cache, DEFAULT_EMBEDDING_MODEL);
const preload = path.join(fixture, "offline.mjs");
const childEnv = {
  ...process.env, HOME: fixture, GNOSYS_HOME: brain, GNOSYS_CACHE_DIR: cache,
  GNOSYS_PERSONAL: store, GNOSYS_CONFIG_DIR: path.join(fixture, "config"),
  GNOSYS_LOCAL_ONLY: "1", GNOSYS_MCP_TOOLSET: "full", VITEST: "true",
};
let db;
try {
  for (const dir of [store, brain, path.join(modelDir, "onnx")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(modelDir, "config.json"), JSON.stringify({ model_type: "bert", "transformers.js_config": { use_external_data_format: true } }));
  writeFileSync(path.join(modelDir, "tokenizer_config.json"), JSON.stringify({ tokenizer_class: "BertTokenizer", model_max_length: 8192 }));
  writeFileSync(path.join(modelDir, "tokenizer.json"), JSON.stringify({ version: "1.0", added_tokens: [], normalizer: null, pre_tokenizer: { type: "BertPreTokenizer" }, post_processor: null, decoder: { type: "WordPiece", prefix: "##", cleanup: true }, model: { type: "WordPiece", vocab: { "[UNK]": 0 }, unk_token: "[UNK]" } }));
  for (const name of ["model_quantized.onnx", "model_quantized.onnx_data"]) writeFileSync(path.join(modelDir, "onnx", name), "unused q8 fixture");
  writeFileSync(preload, `import { env } from ${JSON.stringify(import.meta.resolve("@huggingface/transformers"))}; env.allowLocalModels = false; env.remoteHost = 'http://127.0.0.1:1';`);
  writeFileSync(path.join(store, "gnosys.json"), JSON.stringify({ embeddings: { model: DEFAULT_EMBEDDING_MODEL }, dream: { enabled: false } }));
  process.env.GNOSYS_CACHE_DIR = cache;
  runtimeEnv.allowLocalModels = false;
  runtimeEnv.remoteHost = "http://127.0.0.1:1";
  const listeners = process.listeners("unhandledRejection");
  const embedder = new GnosysEmbeddings(store);
  await assert.rejects(embedder.init(), error => error instanceof EmbeddingUnavailableError && error.message.includes("fetch failed") && error.message.includes("Run gnosys doctor"));
  await delay(20);
  assert.deepEqual(process.listeners("unhandledRejection"), listeners);
  embedder.close();

  db = new GnosysDB(brain);
  db.insertMemory({
    id: "offline-memory", title: "Zebra database", content: "Zebra", modified: "2026-12-08", created: "2026-12-08",
    category: "general", summary: null, tags: "[]", relevance: "", author: "ai", authority: "declared", confidence: 0.9,
    reinforcement_count: 0, content_hash: "offline", status: "active", tier: "active", supersedes: null, superseded_by: null,
    last_reinforced: null, source_path: null, project_id: null, scope: "global",
  });
  for (const source of ["copy", "inference"]) {
    db.replaceEmbeddingChunks("offline-memory", DEFAULT_EMBEDDING_MODEL, [Buffer.from(new Float32Array(384).buffer)], source);
    assert.equal(db.getMemoryEmbeddingChunks("offline-memory").dtype, source === "copy" ? null : "fp32");
    assert.deepEqual(db.getMemoriesForEmbedding({ kind: "pending", modelId: DEFAULT_EMBEDDING_MODEL }).map(row => row.id), source === "copy" ? ["offline-memory"] : []);
    for (const command of ["hybrid-search", "semantic-search"]) {
      const result = spawnSync(process.execPath, ["--import", preload, path.join(repo, "dist/cli.js"), command, "Zebra", "--json"], {
        cwd: fixture, env: childEnv, encoding: "utf8", timeout: 10000,
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      const output = JSON.parse(result.stdout);
      assert.equal(output.mode, "keyword");
      assert.equal(output.note, source === "copy" ? embeddingMismatchMessage(DEFAULT_EMBEDDING_MODEL, 1) : EMBEDDING_FALLBACK_NOTE);
      assert.deepEqual(output.results.map(item => item.relativePath), ["offline-memory"]);
    }
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", preload, path.join(repo, "dist/index.js")], cwd: fixture, env: childEnv, stderr: "pipe",
  });
  const client = new Client({ name: "offline-embedding-check", version: "1" });
  try {
    await client.connect(transport);
    for (const name of ["gnosys_hybrid_search", "gnosys_semantic_search", "gnosys_hybrid_search"]) {
      const result = await client.callTool({ name, arguments: { query: "Zebra" } });
      assert.notEqual(result.isError, true);
      const text = result.content.map(item => item.text ?? "").join("\n");
      assert(text.startsWith(EMBEDDING_FALLBACK_NOTE));
      assert.match(text, /Zebra database.*via: keyword/);
    }
  } finally { await client.close(); }
  const outside = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", `
    import { GnosysEmbeddings } from ${JSON.stringify(pathToFileURL(path.join(repo, "dist/lib/embeddings.js")).href)};
    const before = process.listenerCount('unhandledRejection');
    await new GnosysEmbeddings(${JSON.stringify(store)}).init().catch(() => {});
    if (process.listenerCount('unhandledRejection') !== before) throw Error('Leaked handler');
    Promise.reject(Error('unrelated outside model creation'));
  `], { cwd: fixture, env: childEnv, encoding: "utf8", timeout: 10000 });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /Error: unrelated outside model creation/);
  for (const name of ["model_quantized.onnx", "model_quantized.onnx_data"]) {
    assert.equal(readFileSync(path.join(modelDir, "onnx", name), "utf8"), "unused q8 fixture");
  }
  assert.deepEqual({ ...db.getEmbeddingCoverage(DEFAULT_EMBEDDING_MODEL) }, { matched: 1, mismatched: 0 });
  process.stdout.write("Offline embedding checks passed: dtype identity, real partial cache, CLI, MCP, listeners, and unrelated rejection.\n");
} finally {
  db?.close();
  rmSync(fixture, { recursive: true, force: true });
}
