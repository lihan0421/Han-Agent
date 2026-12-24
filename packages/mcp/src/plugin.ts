import { spillToolOutput, type SessionHook, type Tool } from "@han-agent/core";
import { McpStdioClient, type McpServerConfig, type McpToolSchema } from "./client.js";

export interface McpPlugin extends SessionHook {
  readonly serverNames: string[];
  close(): Promise<void>;
}

/**
 * Cache-safe deferred MCP plugin:
 * Exposes ONLY 2 constant-schema meta-tools (`mcp_search_tools` & `mcp_call_tool`)
 * in the FrozenPrefix — connecting 5 or 50 MCP servers never bloats the prompt
 * or invalidates Prompt Cache!
 */
export function createMcpPlugin(servers: Record<string, McpServerConfig>): McpPlugin {
  const clients = new Map<string, McpStdioClient>();
  const toolCache = new Map<string, McpToolSchema[]>();

  for (const [name, cfg] of Object.entries(servers)) {
    clients.set(name, new McpStdioClient(name, cfg));
  }

  async function ensureCatalog(serverFilter?: string): Promise<Array<{ server: string; tool: McpToolSchema }>> {
    const names = serverFilter ? [serverFilter].filter((n) => clients.has(n)) : [...clients.keys()];
    const all: Array<{ server: string; tool: McpToolSchema }> = [];
    for (const name of names) {
      let cached = toolCache.get(name);
      if (!cached) {
        const client = clients.get(name)!;
        cached = await client.listTools();
        toolCache.set(name, cached);
      }
      for (const tool of cached) {
        all.push({ server: name, tool });
      }
    }
    return all;
  }

  const mcpSearchTools: Tool = {
    readOnly: true,
    definition: {
      name: "mcp_search_tools",
      description:
        "Discover deferred tools from connected MCP servers by keyword (cache-safe: does not bloat system prompt).",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional keyword matching tool name or description." },
          server: { type: "string", description: "Optional MCP server name filter." },
        },
      },
    },
    async execute(input) {
      const query = String(input.query ?? "").toLowerCase().trim();
      const server = input.server ? String(input.server) : undefined;
      if (clients.size === 0) {
        return { content: "No MCP servers configured." };
      }
      const catalog = await ensureCatalog(server);
      const matched = query
        ? catalog.filter(
            ({ tool }) =>
              tool.name.toLowerCase().includes(query) ||
              (tool.description ?? "").toLowerCase().includes(query)
          )
        : catalog;
      if (matched.length === 0) {
        return { content: `No MCP tools matched "${query}".` };
      }
      const lines = matched.map(
        ({ server: s, tool }) =>
          `- ${s}.${tool.name}: ${tool.description ?? "(no description)"}\n  schema: ${JSON.stringify(tool.inputSchema ?? {})}`
      );
      return { content: `Found ${matched.length} MCP tool(s):\n${lines.join("\n")}` };
    },
  };

  const mcpCallTool: Tool = {
    definition: {
      name: "mcp_call_tool",
      description: "Invoke a tool discovered via mcp_search_tools on a connected MCP server.",
      inputSchema: {
        type: "object",
        properties: {
          server: { type: "string", description: "MCP server name." },
          tool: { type: "string", description: "Tool name on that MCP server." },
          args: { type: "object", description: "Tool arguments object." },
        },
        required: ["server", "tool"],
      },
    },
    async execute(input, ctx) {
      const server = String(input.server ?? "");
      const toolName = String(input.tool ?? "");
      const args = (input.args && typeof input.args === "object" ? input.args : {}) as Record<string, unknown>;
      const client = clients.get(server);
      if (!client) {
        return {
          content: `Error: unknown MCP server "${server}". Configured: ${[...clients.keys()].join(", ") || "(none)"}`,
          isError: true,
        };
      }
      const res = await client.callTool(toolName, args);
      const spilled = spillToolOutput(res.text, {
        sessionId: ctx.sessionId,
        toolCallId: `mcp_${server}_${toolName}_${Date.now()}`,
        hanHome: ctx.hanHome,
      });
      return { content: spilled.content, isError: res.isError, spilledPath: spilled.spilledPath };
    },
  };

  return {
    name: "mcp",
    serverNames: [...clients.keys()],
    getTools(): Tool[] {
      if (clients.size === 0) return [];
      return [mcpSearchTools, mcpCallTool];
    },
    async close() {
      await Promise.all([...clients.values()].map((c) => c.close()));
    },
  };
}
