import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { spillToolOutput } from "../spill.js";
import type { Tool } from "./types.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "dist-release",
  ".next",
  "target",
  "__pycache__",
  ".venv",
]);

function runRgFiles(dir: string, glob?: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const args = ["--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules"];
    if (glob) args.push("--glob", glob);
    execFile("rg", args, { cwd: dir, maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }, (err, stdout) => {
      if (err) {
        if ((err as { code?: number | string }).code === 1) {
          resolve([]);
          return;
        }
        resolve(null);
        return;
      }
      const list = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      resolve(list);
    });
  });
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "(?:.*/)?")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "i");
}

function fallbackWalk(rootDir: string, glob?: string, maxResults = 1000): string[] {
  const results: string[] = [];
  const matcher = glob ? globToRegex(glob) : null;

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
        const rel = path.relative(rootDir, full).replaceAll(path.sep, "/");
        if (!matcher || matcher.test(rel) || matcher.test(item.name)) {
          results.push(rel);
        }
      }
    }
  }

  walk(rootDir);
  return results;
}

export const findFilesTool: Tool = {
  readOnly: true,
  definition: {
    name: "find_files",
    description:
      "List files in the workspace quickly (uses ripgrep --files when available, pure-Node fallback otherwise). Supports optional glob or substring filter.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional subdirectory relative to workspace root." },
        glob: { type: "string", description: "Optional glob filter, e.g. '*.ts' or 'src/**/*.js'." },
        contains: { type: "string", description: "Optional case-insensitive substring filter on file paths." },
        limit: { type: "integer", description: "Max files to return (default 200, max 1000)." },
      },
    },
  },

  async execute(input, ctx) {
    const targetDir = path.resolve(ctx.workspaceRoot, String(input.path ?? "."));
    const perm = await ctx.policy.check({
      toolName: "find_files",
      action: "read",
      targetPath: targetDir,
    });
    if (!perm.allowed) return { content: `Permission denied: ${perm.reason}`, isError: true };
    if (!fs.existsSync(targetDir)) {
      return { content: `Error: directory not found: ${targetDir}`, isError: true };
    }

    const glob = input.glob ? String(input.glob) : undefined;
    const contains = input.contains ? String(input.contains).toLowerCase() : undefined;
    const limit = Math.min(Math.max(Number(input.limit ?? 200), 1), 1000);

    let files = await runRgFiles(targetDir, glob);
    let backend = "rg";
    if (files === null) {
      files = fallbackWalk(targetDir, glob, 1000);
      backend = "node-fallback";
    }

    let filtered = files.map((f) => f.replaceAll(path.sep, "/"));
    if (contains) {
      filtered = filtered.filter((f) => f.toLowerCase().includes(contains));
    }
    filtered.sort();

    if (filtered.length === 0) {
      return { content: `No files found (${backend}).` };
    }

    const shown = filtered.slice(0, limit);
    const suffix =
      filtered.length > limit
        ? `\n... (${filtered.length - limit} more files omitted; narrow with glob or contains)`
        : "";
    const body = `[${shown.length}/${filtered.length} file(s) | backend=${backend}]\n${shown.join("\n")}${suffix}`;
    const spilled = spillToolOutput(body, {
      sessionId: ctx.sessionId,
      toolCallId: `find_${Date.now()}`,
      hanHome: ctx.hanHome,
    });
    return { content: spilled.content, spilledPath: spilled.spilledPath };
  },
};
