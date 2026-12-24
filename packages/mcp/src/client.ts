import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Zero-dependency MCP (Model Context Protocol) stdio JSON-RPC 2.0 client.
 * Handles newline-delimited JSON-RPC messages, initialize handshake, tools/list,
 * tools/call, request timeouts, and clean SIGTERM -> SIGKILL shutdown.
 */
export class McpStdioClient {
  readonly serverName: string;
  private readonly config: McpServerConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private started = false;
  private closed = false;

  constructor(serverName: string, config: McpServerConfig) {
    this.serverName = serverName;
    this.config = config;
  }

  async start(): Promise<void> {
    if (this.started && this.proc) return;
    if (this.closed) {
      throw new Error(`MCP client "${this.serverName}" is already closed`);
    }

    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as Record<string, unknown>;
          entry.reject(new Error(`MCP error (${this.serverName}): ${String(errObj.message ?? JSON.stringify(errObj))}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    const rejectAll = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };

    child.on("error", (err) => {
      rejectAll(`MCP server "${this.serverName}" error: ${err.message}`);
    });
    child.on("close", (code) => {
      rejectAll(`MCP server "${this.serverName}" exited (code=${code ?? "null"})`);
      this.proc = null;
      this.started = false;
    });

    // Perform MCP initialize handshake.
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "han-agent", version: "0.2.0" },
    });
    this.notify("notifications/initialized", {});
    this.started = true;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not running`));
    }
    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? 15_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out after ${timeoutMs}ms: ${this.serverName}.${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async listTools(): Promise<McpToolSchema[]> {
    await this.start();
    const res = (await this.request("tools/list", {})) as { tools?: McpToolSchema[] } | undefined;
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    await this.start();
    const res = (await this.request("tools/call", { name, arguments: args })) as
      | { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
      | undefined;

    const parts: string[] = [];
    for (const item of res?.content ?? []) {
      if (typeof item.text === "string") parts.push(item.text);
      else parts.push(JSON.stringify(item));
    }
    return {
      text: parts.length > 0 ? parts.join("\n") : JSON.stringify(res ?? {}),
      isError: Boolean(res?.isError),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP client "${this.serverName}" closed`));
      this.pending.delete(id);
    }
    this.rl?.close();
    this.rl = null;
    const child = this.proc;
    this.proc = null;
    if (!child) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        resolve();
      };
      const killer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 1500);
      killer.unref?.();
      child.once("close", () => {
        clearTimeout(killer);
        done();
      });
      try {
        child.stdin.end();
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killer);
        done();
      }
    });
  }
}
