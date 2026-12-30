import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createGnosysHttpMcpServer } from "../index.js";
import { startMcpHttpServer, type McpHttpHandle } from "../lib/mcpHttp.js";

let http: McpHttpHandle | undefined;
let client: Client | undefined;
let memoryServer: McpServer | undefined;
const handledInputs: number[] = [];
type TransportKind = "HTTP" | "in-memory";

afterEach(async () => {
  try {
    await client?.close();
  } finally {
    await http?.close();
    await memoryServer?.close();
    http = undefined;
    client = undefined;
    memoryServer = undefined;
    handledInputs.length = 0;
    vi.unstubAllEnvs();
  }
});

async function connect(raw: string | undefined, transport: TransportKind): Promise<Client> {
  vi.stubEnv("GNOSYS_HTTP_MAX_TOOL_INPUT_ELEMENTS", raw);
  vi.stubEnv("GNOSYS_MCP_TOOLSET", "core");
  const makeServer = () => {
    const server = createGnosysHttpMcpServer();
    server.registerTool("input_probe", {
      inputSchema: { values: z.array(z.number()) },
    }, ({ values }) => {
      handledInputs.push(values.length);
      return { content: [{ type: "text", text: String(values.length) }] };
    });
    return server;
  };
  client = new Client({ name: "input-limit-test", version: "1.0.0" });
  if (transport === "in-memory") {
    memoryServer = makeServer();
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([memoryServer.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }
  http = await startMcpHttpServer({ host: "127.0.0.1", port: 0, makeServer });
  const address = http.server.address();
  if (!address || typeof address === "string") throw new Error("Expected an HTTP port");
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  return client;
}

function callProbe(session: Client, length: number) {
  return session.callTool({ name: "input_probe", arguments: { values: Array(length).fill(0) } });
}

async function expectDefaultLimit(raw: string | undefined, transport: TransportKind): Promise<void> {
  const session = await connect(raw, transport);
  expect(await callProbe(session, 1)).toEqual({ content: [{ type: "text", text: "1" }] });
  expect(await callProbe(session, 9999)).toEqual({ content: [{ type: "text", text: "9999" }] });
  expect(await callProbe(session, 10000)).toEqual({
    isError: true,
    content: [{
      type: "text",
      text: "MCP error -32602: Invalid arguments for tool input_probe: arguments contain more than the maximum of 10000 elements",
    }],
  });
  expect(handledInputs).toEqual([1, 9999]);
}

describe.each(["HTTP", "in-memory"] satisfies TransportKind[])("MCP HTTP input limit via %s", (transport) => {
  it("enforces the default through the application's HTTP factory before the handler runs", async () => {
    await expectDefaultLimit(undefined, transport);
  });

  it.each(["3", "0003"])("honors the positive integer override %s", async (raw) => {
    const session = await connect(raw, transport);
    expect(await callProbe(session, 2)).toEqual({ content: [{ type: "text", text: "2" }] });
    expect(await callProbe(session, 3)).toEqual({
      isError: true,
      content: [{
        type: "text",
        text: "MCP error -32602: Invalid arguments for tool input_probe: arguments contain more than the maximum of 3 elements",
      }],
    });
    expect(handledInputs).toEqual([2]);
  });

  it("counts nested members before schema validation strips unknown fields", async () => {
    const session = await connect("4", transport);
    expect(await session.callTool({
      name: "input_probe", arguments: { values: [], nested: { values: [0] } },
    })).toEqual({ content: [{ type: "text", text: "0" }] });
    expect(await session.callTool({
      name: "input_probe", arguments: { values: [], nested: { values: [0, 0] } },
    })).toEqual({
      isError: true,
      content: [{
        type: "text",
        text: "MCP error -32602: Invalid arguments for tool input_probe: arguments contain more than the maximum of 4 elements",
      }],
    });
    expect(handledInputs).toEqual([0]);
  });

  it("accepts the largest safe integer override", async () => {
    const session = await connect("9007199254740991", transport);
    expect(await callProbe(session, 10000)).toEqual({ content: [{ type: "text", text: "10000" }] });
    expect(handledInputs).toEqual([10000]);
  });

  it.each([
    "", "12abc", "1.5", "1.0", "0", "-1", "Infinity", "-Infinity", "NaN",
    "9007199254740992", "9007199254740993", "1e3", "0x10", " 12", "12 ", "+12", "12\n", "12\t",
  ])("falls back to the default for invalid override %j", async (raw) => {
    await expectDefaultLimit(raw, transport);
  });
});
