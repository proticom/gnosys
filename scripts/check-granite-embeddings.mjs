import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = mkdtempSync(path.join(tmpdir(), "gnosys-granite-cli-"));
const installed = path.join(fixture, "installed");
const brain = path.join(fixture, "brain");
const store = path.join(fixture, "store");
const model = "onnx-community/granite-embedding-small-english-r2-ONNX";
const env = {
  PATH: process.env.PATH, HOME: path.join(fixture, "user"), GNOSYS_HOME: brain,
  GNOSYS_CONFIG_DIR: path.join(fixture, "config"), GNOSYS_CACHE_DIR: path.join(fixture, "cache"),
  GNOSYS_PERSONAL: store, GNOSYS_LOCAL_ONLY: "1", VITEST: "true", NODE_NO_WARNINGS: "1", GNOSYS_MCP_TOOLSET: "full",
};
let db;
try {
  const fakeRuntime = path.join(installed, "node_modules/@huggingface/transformers");
  for (const dir of [brain, store, fakeRuntime]) mkdirSync(dir, { recursive: true });
  cpSync(path.join(repo, "dist"), path.join(installed, "dist"), { recursive: true });
  cpSync(path.join(repo, "package.json"), path.join(installed, "package.json"));
  for (const name of readdirSync(path.join(repo, "node_modules"))) {
    if (name === "@huggingface" || name === ".bin") continue;
    symlinkSync(path.join(repo, "node_modules", name), path.join(installed, "node_modules", name));
  }
  writeFileSync(path.join(fakeRuntime, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  writeFileSync(path.join(fakeRuntime, "index.js"), `
    export const env = {};
    export async function pipeline(task, model, options) {
      if (task !== 'feature-extraction' || options.dtype !== 'fp32') throw Error('Bad runtime options');
      const tokenize = (text) => Array.from(text, c => c.codePointAt(0));
      const pipe = async (texts, options) => {
        if (options.pooling !== (model.startsWith('Xenova/') ? 'mean' : 'cls') || !options.normalize) throw Error('Bad pooling');
        const tokens = pipe.tokenizer(texts, { padding: true, truncation: true });
        const perturbation = tokens.length > 1 ? 1 : 0;
        const scale = Math.hypot(1, perturbation);
        return { tolist: () => tokens.map(ids => {
          const match = String.fromCodePoint(...ids).includes('NEEDLE');
          return [(match ? 1 : 0) / scale, (match ? 0 : 1) / scale, perturbation / scale, ...Array(381).fill(0)];
        }) };
      };
      pipe.tokenizer = Object.assign((texts, options) => {
        if (!options.max_length || options.max_length > 1024) throw Error('Missing window cap');
        return texts.map(text => tokenize(text).slice(0, options.max_length - 2));
      }, { encode: tokenize, decode: ids => String.fromCodePoint(...ids) });
      return pipe;
    }
  `);
  writeFileSync(path.join(store, "gnosys.json"), JSON.stringify({ embeddings: { model }, dream: { enabled: false } }));
  const { GnosysDB } = await import(new URL("../dist/lib/db.js", import.meta.url));
  db = new GnosysDB(brain);
  for (const [id, content, modified] of [["late", "x".repeat(1400) + "NEEDLE", "2026-12-07"], ["other", "Unrelated material", "2026-12-06"]]) {
    db.insertMemory({
      id, title: id, content, modified, created: modified, category: "general", summary: null,
      tags: "[]", relevance: "", author: "ai", authority: "declared", confidence: 0.9,
      reinforcement_count: 0, content_hash: id, status: "active", tier: "active",
      supersedes: null, superseded_by: null, last_reinforced: null, source_path: null,
      project_id: null, scope: "global",
    });
    db.updateEmbedding(id, Buffer.from(new Float32Array([0, 1, ...Array(382).fill(0)]).buffer));
  }
  function cli(args, status = 0) {
    const result = spawnSync(process.execPath, [path.join(installed, "dist/cli.js"), ...args], {
      cwd: fixture, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(result.status, status, result.stderr || result.error?.message);
    return result;
  }
  async function checkMcpCoverage(note, expectedStartup) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [path.join(installed, "dist/index.js")], cwd: fixture, env, stderr: "pipe",
    });
    let stderr = "";
    transport.stderr.on("data", chunk => { stderr += chunk; });
    const client = new Client({ name: "granite-coverage-check", version: "1" });
    try {
      await client.connect(transport);
      for (const name of ["gnosys_hybrid_search", "gnosys_semantic_search"]) {
        const result = await client.callTool({ name, arguments: { query: "late" } });
        assert.notEqual(result.isError, true);
        const text = result.content.map(item => item.text ?? "").join("\n");
        assert.equal(text.split("\n\n")[0], note);
        assert.match(text, /via: keyword/);
      }
      assert(stderr.includes(expectedStartup), stderr);
      assert.equal(stderr.includes("Hybrid search: ready"), false);
    } finally { await client.close(); }
  }
  function legacyCount() {
    const raw = new DatabaseSync(path.join(brain, "gnosys.db"), { readOnly: true });
    try { return raw.prepare("SELECT COUNT(*) AS count FROM memories WHERE embedding IS NOT NULL").get().count; }
    finally { raw.close(); }
  }
  async function checkStoredInvariance(modelId) {
    const { GnosysEmbeddings } = await import(pathToFileURL(path.join(installed, "dist/lib/embeddings.js")));
    const { embeddingText } = await import(pathToFileURL(path.join(installed, "dist/lib/embedDb.js")));
    const embedder = new GnosysEmbeddings(store, modelId);
    try {
      const pipeline = await embedder.init();
      const span = modelId.startsWith("Xenova/") ? 510 : 1022;
      for (const id of ["late", "other"]) {
        const tokens = pipeline.tokenizer.encode(embeddingText(db.getMemory(id)), { add_special_tokens: false });
        const chunks = db.getMemoryEmbeddingChunks(id);
        assert.equal(chunks.modelId, modelId);
        for (const [index, buffer] of chunks.vectors.entries()) {
          const start = index * (span - 128);
          const text = pipeline.tokenizer.decode(tokens.slice(start, start + span), { skip_special_tokens: true });
          const query = await embedder.embed(text);
          const stored = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
          assert(GnosysEmbeddings.cosineSimilarity(query, stored) >= 0.999, `Stored ${modelId} chunk differs from a query embedded alone`);
        }
      }
    } finally { embedder.close(); }
  }
  const invalid = cli(["config", "set", "embedding-model", "bogus/model"], 1);
  assert.equal(invalid.stderr.trim(), `Invalid embedding model "bogus/model". Allowed models: ${model}, Xenova/all-MiniLM-L6-v2.`);
  const partial = cli(["re-embed", "--limit", "1"]);
  assert.match(partial.stdout, /Embedding: 1\/1 - late/);
  assert.match(partial.stdout, /1 memories still need re-embedding/);
  const partialSearch = cli(["semantic-search", "NEEDLE", "--json"]);
  assert.equal(JSON.parse(partialSearch.stdout).mode, "keyword");
  const partialNote = `1 memories still need re-embedding for ${model}. Using keyword search. Run gnosys re-embed.`;
  assert.equal(JSON.parse(partialSearch.stdout).note, partialNote);
  assert.equal(JSON.parse(cli(["hybrid-search", "NEEDLE", "--json"]).stdout).note, partialNote);
  assert.match(partialSearch.stderr, /1 memories still need re-embedding/);
  await checkMcpCoverage(partialNote, `Hybrid search: keyword fallback. Run gnosys re-embed. (1/2 matched, 1 mismatched, 0 missing for ${model})`);
  assert.equal(db.getEmbeddingChunks(model).length, 2);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 1\/1/);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 0\/0/);
  assert.equal(db.getEmbeddingCount(), 2);
  assert.equal(db.countMemoriesMissingEmbedding(), 0);
  assert.equal(legacyCount(), 0);
  assert.match(cli(["re-embed", "--all"]).stdout, /Re-embed complete: 2\/2/);
  await checkStoredInvariance(model);
  const runtimeSource = readFileSync(path.join(fakeRuntime, "index.js"), "utf8");
  const chunks = db.getEmbeddingChunks(model);
  writeFileSync(path.join(fakeRuntime, "index.js"), `throw new Error("Cannot find package '@huggingface/transformers'");`);
  try {
    const failed = cli(["re-embed", "--all"], 1);
    assert.match(failed.stderr, /Re-embed failed: Local embeddings require a working @huggingface\/transformers/);
    assert.deepEqual(db.getEmbeddingChunks(model), chunks);
    assert.deepEqual({ ...db.getEmbeddingCoverage(model) }, { matched: 2, mismatched: 0 });
  } finally { writeFileSync(path.join(fakeRuntime, "index.js"), runtimeSource); }
  assert.match(cli(["re-embed", "--all", "--limit", "1"]).stdout, /Re-embed complete: 1\/1/);
  assert.deepEqual({ ...db.getEmbeddingCoverage(model) }, { matched: 1, mismatched: 1 });
  assert.equal(db.getEmbeddingChunks(model).length, 3);
  assert.equal(JSON.parse(cli(["semantic-search", "late", "--json"]).stdout).note, partialNote);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 1\/1/);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 0\/0/);
  const semantic = JSON.parse(cli(["semantic-search", "NEEDLE", "--json"]).stdout);
  assert.equal(semantic.results[0].relativePath, "late");
  assert.equal(semantic.results[0].score, 1);
  assert.deepEqual(semantic.results[0].sources, ["semantic"]);
  cli(["config", "set", "embedding-model", "Xenova/all-MiniLM-L6-v2"]);
  const mismatch = cli(["semantic-search", "NEEDLE", "--json"]);
  assert.equal(JSON.parse(mismatch.stdout).mode, "keyword");
  assert.match(mismatch.stderr, /2 memories still need re-embedding for Xenova\/all-MiniLM-L6-v2/);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 2\/2/);
  assert.equal(db.getEmbeddingChunks(model).length, 0);
  assert.equal(legacyCount(), 2);
  assert.equal(db.getEmbeddingCount("Xenova/all-MiniLM-L6-v2"), 2);
  assert.deepEqual(db.getEmbedding("late"), db.getMemoryEmbeddingChunks("late").vectors[0]);
  assert.equal(db.getEmbeddingChunks("Xenova/all-MiniLM-L6-v2").filter(c => c.id === "late").length, 4);
  assert.match(cli(["re-embed", "--all"]).stdout, /Re-embed complete: 2\/2/);
  await checkStoredInvariance("Xenova/all-MiniLM-L6-v2");
  cli(["re-embed", "--limit", "0"], 1);
  process.stdout.write("Granite CLI smoke passed: batch invariance, chunk search, progress, resume, model switch, fallback, and coverage.\n");
} finally {
  db?.close();
  rmSync(fixture, { recursive: true, force: true });
}
