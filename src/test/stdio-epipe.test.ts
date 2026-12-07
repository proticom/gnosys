import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
interface RunningServer {
  child: ChildProcessWithoutNullStreams;
  home: string;
  stdout: string;
  stderr: string;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
let running: RunningServer | undefined;

async function within<T>(pending: Promise<T>, message: string, diagnostics = () => ""): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message + diagnostics())), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForOutput(instance: RunningServer, predicate: () => boolean): Promise<void> {
  let check = () => {};
  let exited = () => {};
  try {
    await within(new Promise<void>((resolve, reject) => {
      check = () => { if (predicate()) resolve(); };
      exited = () => reject(new Error(`Server exited before expected output: ${instance.stderr}`));
      instance.child.stdout.on("data", check);
      instance.child.stderr.on("data", check);
      instance.child.once("exit", exited);
      check();
    }), "Server did not produce expected output within 3s");
  } finally {
    instance.child.stdout.off("data", check);
    instance.child.stderr.off("data", check);
    instance.child.off("exit", exited);
  }
}

async function start(fault?: "stderr-write" | "shutdown-throw" | "shutdown-hang"): Promise<RunningServer> {
  const home = mkdtempSync(path.join(tmpdir(), "gnosys-epipe-"));
  const args = [path.join(root, "dist/index.js")];
  if (fault) {
    const preload = path.join(home, "fault.mjs");
    const sdk = pathToFileURL(path.join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js")).href;
    writeFileSync(preload, fault === "stderr-write" ? `
let errors = 0;
process.on("uncaughtExceptionMonitor", error => {
  if (++errors !== 1) return;
  const cpu = process.cpuUsage();
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/stderr-error", params: { code: error.code } }) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/cpu", params: { errors, cpu: process.cpuUsage(cpu) } }) + "\\n");
  }, 250).unref();
});
process.stdin.on("data", chunk => {
  if (chunk.toString().includes("test/write-stderr")) process.stderr.write("test diagnostic\\n");
});
` : `import { McpServer } from ${JSON.stringify(sdk)};
McpServer.prototype.close = async () => {
  ${fault === "shutdown-throw" ? 'throw new Error("test cleanup failure");' : 'await new Promise(() => {});'}
};
`);
    args.unshift("--import", preload);
  }
  const child = spawn(process.execPath, args, {
    cwd: home,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home,
      GNOSYS_HOME: path.join(home, "brain"),
      GNOSYS_CONFIG_DIR: path.join(home, "config"),
      GNOSYS_LOCAL_ONLY: "1", GNOSYS_TRANSPORT: "stdio",
      GNOSYS_SHUTDOWN_TIMEOUT_MS: fault === "shutdown-hang" ? "300" : "60000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const instance: RunningServer = {
    child, home, stdout: "", stderr: "",
    closed: new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal }))),
  };
  running = instance;
  child.stdout.on("data", chunk => { instance.stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { instance.stderr += chunk.toString(); });
  child.stdin.on("error", error => { instance.stderr += error.message; });
  child.on("error", error => { instance.stderr += error.message; });
  await waitForOutput(instance, () => instance.stderr.includes("Gnosys MCP: handshake ready"));
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2024-11-05", capabilities: {},
      clientInfo: { name: "epipe-test", version: "1" },
    },
  })}\n`);
  await waitForOutput(instance, () => instance.stdout.includes('"id":1'));
  const messages = instance.stdout.trim().split("\n").map(line => JSONRPCMessageSchema.parse(JSON.parse(line)));
  expect(messages.find(message => "id" in message && message.id === 1)).toMatchObject({
    result: { serverInfo: { name: "gnosys" } },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return instance;
}

afterEach(async () => {
  if (!running) return;
  try {
    if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill("SIGKILL");
    await running.closed;
  } finally {
    rmSync(running.home, { recursive: true, force: true });
    running = undefined;
  }
});

it.each(["simultaneous", "stderr-first"])("exits when stdin and stderr close (%s)", async order => {
  const instance = await start();
  instance.child.stderr.destroy();
  if (order === "stderr-first") await delay(50);
  instance.child.stdin.end();
  expect(await within(instance.closed, "Server remained alive 3s after EOF")).toEqual({ code: 0, signal: null });
});

it("exits on SIGTERM after stderr closes", async () => {
  const instance = await start();
  instance.child.stderr.destroy();
  instance.child.kill("SIGTERM");
  expect(await within(instance.closed, "Server remained alive 3s after SIGTERM")).toEqual({ code: 143, signal: null });
});

it.each(["EOF", "SIGTERM"])("exits 1 on a real stderr EPIPE before %s", async shutdown => {
  const instance = await start("stderr-write");
  instance.child.stderr.destroy();
  instance.child.stdin.write('{"jsonrpc":"2.0","method":"test/write-stderr"}\n');
  await waitForOutput(instance, () => instance.stdout.includes('"code":"EPIPE"'));
  if (shutdown === "EOF") instance.child.stdin.end();
  else instance.child.kill("SIGTERM");
  expect(await within(instance.closed, "Server remained alive 3s after EPIPE", () => `\n${instance.stdout}`))
    .toEqual({ code: 1, signal: null });
});

it.each(["shutdown-throw", "shutdown-hang"] satisfies ("shutdown-throw" | "shutdown-hang")[])("exits 1 with dead stderr during %s", async fault => {
  const instance = await start(fault);
  instance.child.stderr.destroy();
  instance.child.stdin.end();
  expect(await within(instance.closed, "Server remained alive 3s during shutdown")).toEqual({ code: 1, signal: null });
});
