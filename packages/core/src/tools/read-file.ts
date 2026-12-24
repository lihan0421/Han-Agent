import fs from "node:fs";
import path from "node:path";
import { spillToolOutput } from "../spill.js";
import type { Tool } from "./types.js";

export const readFileTool: Tool = {
  readOnly: true,
  definition: {
    name: "read_file",
    description: "Read a text file with line numbers. Always call this before editing an existing file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to workspace root or absolute)." },
        startLine: { type: "integer", description: "1-indexed inclusive start line." },
        endLine: { type: "integer", description: "1-indexed inclusive end line." },
      },
      required: ["path"],
    },
  },

  async execute(input, ctx) {
    const rawPath = String(input.path ?? "");
    if (!rawPath) return { content: "Error: missing required parameter 'path'", isError: true };
    const absPath = path.resolve(ctx.workspaceRoot, rawPath);

    const perm = await ctx.policy.check({
      toolName: "read_file",
      action: "read",
      targetPath: absPath,
    });
    if (!perm.allowed) return { content: `Permission denied: ${perm.reason}`, isError: true };

    if (!fs.existsSync(absPath)) {
      return { content: `Error: file not found: ${rawPath}`, isError: true };
    }
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(absPath).sort();
      return { content: `Directory ${rawPath} (${entries.length} entries):\n${entries.join("\n")}` };
    }

    // Binary file guard: inspect up to first 4KB for NUL bytes.
    const fd = fs.openSync(absPath, "r");
    try {
      const probeLen = Math.min(4096, stat.size);
      if (probeLen > 0) {
        const probe = Buffer.allocUnsafe(probeLen);
        fs.readSync(fd, probe, 0, probeLen, 0);
        if (probe.includes(0)) {
          return {
            content: `Error: "${rawPath}" appears to be a binary file (${stat.size} bytes) and cannot be read as UTF-8 text.`,
            isError: true,
          };
        }
      }
    } finally {
      fs.closeSync(fd);
    }

    const fullContent = fs.readFileSync(absPath, "utf8");
    // Record full file hash in staleness ledger so patch_file/write_file can detect external changes.
    ctx.ledger.recordRead(absPath, fullContent, ctx.turn);

    const lines = fullContent.split("\n");
    const start = Math.max(1, Number(input.startLine ?? 1));
    const end = Math.min(lines.length, Number(input.endLine ?? lines.length));
    const numbered: string[] = [];
    for (let i = start; i <= end; i++) {
      numbered.push(`${String(i).padStart(4, " ")} | ${lines[i - 1] ?? ""}`);
    }

    const header = `[${rawPath} | lines ${start}-${Math.max(start, end)} of ${lines.length}]`;
    const body = `${header}\n${numbered.join("\n")}`;
    const spilled = spillToolOutput(body, {
      sessionId: ctx.sessionId,
      toolCallId: `read_${Date.now()}`,
      maxChars: 24_000,
      headLines: 160,
      tailLines: 120,
      hanHome: ctx.hanHome,
    });
    return { content: spilled.content, spilledPath: spilled.spilledPath };
  },
};
