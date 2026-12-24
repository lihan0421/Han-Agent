import path from "node:path";
import { spillToolOutput } from "../spill.js";
import type { Tool } from "./types.js";

export const runCommandTool: Tool = {
  definition: {
    name: "run_command",
    description:
      "Execute a shell command inside the workspace with execpolicy checks, env sanitization, timeout kill, and optional OS sandbox.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        cwd: { type: "string", description: "Optional working directory relative to workspace root." },
        timeoutMs: { type: "integer", description: "Timeout in milliseconds (default 30000, max 120000)." },
        allowNetwork: { type: "boolean", description: "Allow network access inside OS sandbox (default false)." },
      },
      required: ["command"],
    },
  },

  async execute(input, ctx) {
    const command = String(input.command ?? "").trim();
    if (!command) return { content: "Error: missing required parameter 'command'", isError: true };
    const cwd = input.cwd ? path.resolve(ctx.workspaceRoot, String(input.cwd)) : ctx.workspaceRoot;
    const timeoutMs = Math.min(Math.max(Number(input.timeoutMs ?? 30_000), 500), 120_000);

    const perm = await ctx.policy.check({
      toolName: "run_command",
      action: "exec",
      command,
      reason: `Run shell command: ${command}`,
    });
    if (!perm.allowed) return { content: `Permission denied: ${perm.reason}`, isError: true };

    const result = await ctx.executor.run(
      {
        command,
        cwd,
        timeoutMs,
        allowNetwork: Boolean(input.allowNetwork ?? false),
        workspaceRoot: ctx.workspaceRoot,
      },
      ctx.signal
    );

    const sections: string[] = [
      `[exit=${result.exitCode ?? "null"} | executor=${result.executor}${result.timedOut ? " | TIMED OUT" : ""}${result.aborted ? " | ABORTED" : ""}]`,
    ];
    if (result.stdout.trim()) sections.push(result.stdout.trimEnd());
    if (result.stderr.trim()) sections.push(`[stderr]\n${result.stderr.trimEnd()}`);

    const raw = sections.join("\n");
    const spilled = spillToolOutput(raw, {
      sessionId: ctx.sessionId,
      toolCallId: `cmd_${Date.now()}`,
      hanHome: ctx.hanHome,
    });
    return {
      content: spilled.content,
      isError: result.exitCode !== 0 || result.timedOut || result.aborted,
      spilledPath: spilled.spilledPath,
    };
  },
};
