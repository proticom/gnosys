import { spawnSync } from "node:child_process";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { logMcpError } from "../lib/mcpErrorLog.js";

const moduleUrl = pathToFileURL(path.resolve(__dirname, "../../dist/lib/mcpErrorLog.js")).href;

function run(source: string) {
  const home = mkdtempSync(path.join(tmpdir(), "gnosys-error-log-"));
  try {
    return spawnSync(process.execPath, ["--input-type=module", "-e", `
import { logMcpError } from ${JSON.stringify(moduleUrl)};
${source}
process.stdout.write("continued\\n");
`], {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, GNOSYS_HOME: path.join(home, "brain"), GNOSYS_CONFIG_DIR: path.join(home, "config") },
      encoding: "utf8", timeout: 3000, killSignal: "SIGKILL",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it.each([
  { message: "diagnostic", error: undefined, stderr: "diagnostic\n" },
  { message: "rejection:", error: "failure", stderr: "rejection: failure\n" },
  { message: "rejection:", error: null, stderr: "rejection: null\n" },
  {
    message: "exception:",
    error: Object.assign(new Error("failure"), { stack: "Error: failure\n    at example.js:1:1", code: "EIO" }),
    stderr: "exception: Error: failure\n    at example.js:1:1\n",
  },
])("writes diagnostics synchronously to fd 2: $stderr", ({ message, error, stderr }) => {
  const home = mkdtempSync(path.join(tmpdir(), "gnosys-error-output-"));
  const file = path.join(home, "stderr.txt");
  const output = fs.openSync(file, "w");
  const writeSync = fs.writeSync;
  const write = vi.spyOn(fs, "writeSync").mockImplementation((_fd, text) => writeSync(output, text));
  try {
    logMcpError(message, error);
    expect(write.mock.calls.map(([fd]) => fd)).toEqual([2]);
    expect(fs.readFileSync(file, "utf8")).toBe(stderr);
  } finally {
    write.mockRestore();
    fs.closeSync(output);
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  { name: "EPIPE", source: 'logMcpError("fatal:", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));' },
  { name: "ERR_STREAM_DESTROYED rejection", source: 'logMcpError("fatal:", { code: "ERR_STREAM_DESTROYED" });' },
  { name: "destroyed stderr", source: 'Object.defineProperty(process.stderr, "destroyed", { value: true }); logMcpError("fatal:", "failure");' },
  { name: "ended stderr", source: 'process.stderr.end(); logMcpError("fatal:", "failure");' },
  { name: "closed fd 2", source: 'const { closeSync } = await import("node:fs"); closeSync(2); logMcpError("fatal:", "failure");' },
  { name: "failed formatting", source: 'logMcpError("fatal:", { toString() { throw new Error("cannot format"); } });' },
])("exits 1 without another diagnostic: $name", ({ source }) => {
  const result = run(source);
  expect({ code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr })
    .toEqual({ code: 1, signal: null, stdout: "", stderr: "" });
});
