import fs from "node:fs";

export function logMcpError(message: string, error?: unknown): void {
  try {
    if (process.stderr.destroyed || process.stderr.writableEnded ||
      (typeof error === "object" && error !== null && "code" in error &&
        (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED"))) {
      process.exit(1);
    }
    const detail = error === undefined ? "" : ` ${error instanceof Error ? error.stack || error.message : String(error)}`;
    fs.writeSync(2, `${message}${detail}\n`);
  } catch {
    process.exit(1);
  }
}
