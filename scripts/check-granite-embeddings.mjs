import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = mkdtempSync(path.join(tmpdir(), "gnosys-granite-cli-"));
const installed = path.join(fixture, "installed");
const brain = path.join(fixture, "brain");
const store = path.join(fixture, "store");
const model = "onnx-community/granite-embedding-small-english-r2-ONNX";
const env = {
  PATH: process.env.PATH, HOME: path.join(fixture, "user"), GNOSYS_HOME: brain,
  GNOSYS_CONFIG_DIR: path.join(fixture, "config"), GNOSYS_CACHE_DIR: path.join(fixture, "cache"),
  GNOSYS_PERSONAL: store, GNOSYS_LOCAL_ONLY: "1", VITEST: "true",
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
      if (task !== 'feature-extraction' || options.dtype !== 'q8') throw Error('Bad runtime options');
      const tokenize = (text) => Array.from(text, c => c.codePointAt(0));
      const pipe = async (texts, options) => {
        if (options.pooling !== (model.startsWith('Xenova/') ? 'mean' : 'cls') || !options.normalize) throw Error('Bad pooling');
        const tokens = pipe.tokenizer(texts, { padding: true, truncation: true });
        if (tokens.length > 32 || tokens.length * Math.max(...tokens.map(t => t.length + 2)) > 8192) throw Error('Token budget exceeded');
        return { tolist: () => tokens.map(ids => {
          const match = String.fromCodePoint(...ids).includes('NEEDLE');
          return [match ? 1 : 0, match ? 0 : 1, ...Array(382).fill(0)];
        }) };
      };
      pipe.tokenizer = Object.assign((texts, options) => {
        if (!options.max_length || options.max_length > 1024) throw Error('Missing window cap');
        return texts.map(text => tokenize(text).slice(0, options.max_length - 2));
      }, { encode: tokenize, decode: ids => String.fromCodePoint(...ids) });
      return pipe;
    }
  `);
  writeFileSync(path.join(store, "gnosys.json"), JSON.stringify({ embeddings: { model } }));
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
  const partial = cli(["re-embed", "--limit", "1"]);
  assert.match(partial.stdout, /Embedding: 1\/1 - late/);
  assert.match(partial.stdout, /1 memories still need re-embedding/);
  const partialSearch = cli(["semantic-search", "NEEDLE", "--json"]);
  assert.equal(JSON.parse(partialSearch.stdout).mode, "keyword");
  assert.match(partialSearch.stderr, /1 memories still need re-embedding/);
  assert.equal(db.getEmbeddingChunks(model).length, 2);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 1\/1/);
  assert.match(cli(["re-embed"]).stdout, /Re-embed complete: 0\/0/);
  assert.equal(db.getEmbeddingCount(), 2);
  assert.equal(db.countMemoriesMissingEmbedding(), 0);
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
  assert.equal(db.getEmbeddingChunks("Xenova/all-MiniLM-L6-v2").filter(c => c.id === "late").length, 4);
  assert.match(cli(["re-embed", "--all"]).stdout, /Re-embed complete: 2\/2/);
  cli(["re-embed", "--limit", "0"], 1);
  process.stdout.write("Granite CLI smoke passed: chunk search, progress, resume, model switch, fallback, and coverage.\n");
} finally {
  db?.close();
  rmSync(fixture, { recursive: true, force: true });
}
