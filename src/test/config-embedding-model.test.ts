import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { cleanupTestEnv, createTestEnv } from "./_helpers.js";

it("config set embedding-model bogus/model exits 1 with one friendly line and preserves config", async () => {
  const env = await createTestEnv("invalid-embedding-model");
  const configPath = join(env.tmpDir, "gnosys.json");
  const original = JSON.stringify({ embeddings: { model: "Xenova/all-MiniLM-L6-v2" } });
  try {
    await writeFile(configPath, original);
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "config", "set", "embedding-model", "bogus/model"], {
      cwd: env.tmpDir, encoding: "utf8", timeout: 30_000,
      env: {
        ...process.env, HOME: join(env.tmpDir, "user"), GNOSYS_HOME: env.tmpDir,
        GNOSYS_PERSONAL: env.tmpDir, GNOSYS_CONFIG_DIR: join(env.tmpDir, "config"),
        GNOSYS_LOCAL_ONLY: "1", NODE_NO_WARNINGS: "1",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe('Invalid embedding model "bogus/model". Allowed models: onnx-community/granite-embedding-small-english-r2-ONNX, Xenova/all-MiniLM-L6-v2.\n');
    expect(await readFile(configPath, "utf8")).toBe(original);
  } finally { await cleanupTestEnv(env); }
});
