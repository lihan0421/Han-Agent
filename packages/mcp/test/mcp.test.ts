import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MockProvider, ModelRouter } from "@han-agent/ai";
import { Agent, LocalExecutor, PermissionGate, SessionLog } from "@han-agent/core";
import { createMcpPlugin, McpStdioClient } from "../dist/index.js";

const FAKE_MCP_SERVER_JS = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const tools = [
  { name: "echo_upper", description: "Convert text to uppercase", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "add_numbers", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } },
  { name: "extra_tool_1", description: "Unused tool 1", inputSchema: { type: "object" } },
  { name: "extra_tool_2", description: "Unused tool 2", inputSchema: { type: "object" } },
  { name: "extra_tool_3", description: "Unused tool 3", inputSchema: { type: "object" } },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "echo_upper") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(args.text || "").toUpperCase() }] } }) + "\\n");
    } else if (name === "add_numbers") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "unknown" }], isError: true } }) + "\\n");
    }
  }
});
`;

describe("@han-agent/mcp", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-mcp-test-"));
  const serverFile = path.join(tmpRoot, "fake-mcp.mjs");
  const hanHome = path.join(tmpRoot, "han-home");
  const ws = path.join(tmpRoot, "ws");
  fs.writeFileSync(serverFile, FAKE_MCP_SERVER_JS, "utf8");
  fs.mkdirSync(hanHome, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("McpStdioClient completes initialize, tools/list, tools/call, and clean shutdown", async () => {
    const client = new McpStdioClient("fake", { command: process.execPath, args: [serverFile] });
    const tools = await client.listTools();
    assert.equal(tools.length, 5);
    const res = await client.callTool("echo_upper", { text: "han-agent" });
    assert.equal(res.isError, false);
    assert.equal(res.text, "HAN-AGENT");
    await client.close();
  });

  it("createMcpPlugin keeps FrozenPrefix constant with only 2 deferred tools", async () => {
    const mcp = createMcpPlugin({
      fake: { command: process.execPath, args: [serverFile] },
    });
    const mock = new MockProvider([
      {
        type: "response",
        toolCalls: [{ id: "m1", name: "mcp_search_tools", input: { query: "add" } }],
      },
      {
        type: "response",
        toolCalls: [{ id: "m2", name: "mcp_call_tool", input: { server: "fake", tool: "add_numbers", args: { a: 19, b: 23 } } }],
      },
      { type: "response", text: "Result is 42" },
    ]);

    const agent = new Agent({
      workspaceRoot: ws,
      hanHome,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      log: new SessionLog("mcp-e2e", hanHome),
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
      hooks: [mcp],
    });
    const prefix = await agent.init();
    const mcpToolNames = prefix.tools.map((t) => t.name).filter((n) => n.startsWith("mcp_"));
    // Even though the MCP server exposes 5 tools, FrozenPrefix ONLY contains 2 deferred meta-tools.
    assert.deepEqual(mcpToolNames, ["mcp_call_tool", "mcp_search_tools"]);

    const events = [];
    for await (const ev of agent.runTurn("Discover and call add_numbers")) events.push(ev);
    const callEnd = events.find((e) => e.type === "tool_end" && e.name === "mcp_call_tool");
    assert.ok(callEnd && callEnd.type === "tool_end" && callEnd.content.includes("42"));
    await mcp.close();
  });
});
