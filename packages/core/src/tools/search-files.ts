import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { spillToolOutput } from "../spill.js";
import type { Tool } from "./types.js";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "dist-test", ".next", "target", "__pycache__"]);

function runRg(query: string, searchDir: string, glob?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const args = ["--line-number", "--no-heading", "--color", "never", "--max-count", "40"];
    if (glob) args.push("--glob", glob);
    args.push("--", query, searchDir);
    execFile("rg", args, { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }, (err, stdout) => {
      if (err) {
        // Exit code 1 means no matches (still a valid rg execution).
        if ((err as { code?: number | string }).code === 1) {
          resolve("");
          return;
        }
        resolve(null); // rg missing or failed -> fallback
        return;
      }
      resolve(stdout);
    });
  });
}

function fallbackSearch(query: string, searchDir: string, maxResults = 150): string {
  const results: string[] = [];
  const lowerQuery = query.toLowerCase();

  function walk(dir: string): void {
    if (results.length >= maxResults) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (results.length >= maxResults) return;
      if (SKIP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full);
      } else if (item.isFile()) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 512 * 1024) continue;
          const content = fs.readFileSync(full, "utf8");
          if (content.includes("\0")) continue; // binary
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]!.toLowerCase().includes(lowerQuery)) {
              results.push(`${path.relative(searchDir, full)}:${i + 1}:${lines[i]}`);
              if (results.length >= maxResults) return;
            }
          }
        } catch {
          // skip unreadable
        }
      }
    }
  }

  walk(searchDir);
  return results.join("\n");
}

export const searchFilesTool: Tool = {
  readOnly: true,
  definition: {
    name: "search_files",
    description: "Search text across files in the workspace (uses ripgrep when available, Node fallback otherwise).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search string or pattern." },
        path: { type: "string", description: "Optional subdirectory or file path." },
        glob: { type: "string", description: "Optional ripgrep glob filter, e.g. '*.ts'." },
      },
      required: ["query"],
    },
  },

  async execute(input, ctx) {
    const query = String(input.query ?? "");
    if (!query) return { content: "Error: missing required parameter 'query'", isError: true };
    const searchDir = path.resolve(ctx.workspaceRoot, String(input.path ?? "."));

    const perm = await ctx.policy.check({
      toolName: "search_files",
      action: "read",
      targetPath: searchDir,
    });
    if (!perm.allowed) return { content: `Permission denied: ${perm.reason}`, isError: true };

    if (!fs.existsSync(searchDir)) {
      return { content: `Error: path does not exist: ${searchDir}`, isError: true };
    }

    const glob = input.glob ? String(input.glob) : undefined;
    let raw = await runRg(query, searchDir, glob);
    let backend = "rg";
    if (raw === null) {
      raw = fallbackSearch(query, searchDir);
      backend = "node-fallback";
    }

    const trimmed = raw.trim();
    if (!trimmed) return { content: `No matches found for "${query}" (${backend}).` };

    const spilled = spillToolOutput(trimmed, {
      sessionId: ctx.sessionId,
      toolCallId: `search_${Date.now()}`,
      hanHome: ctx.hanHome,
    });
    return { content: spilled.content, spilledPath: spilled.spilledPath };
  },
};
