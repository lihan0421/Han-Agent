import fs from "node:fs";
import path from "node:path";
import { runPostEditDiagnostics } from "../diagnostics.js";
import { createUnifiedDiff } from "../diff.js";
import { atomicWriteFile } from "../ledger.js";
import type { Tool } from "./types.js";

export const writeFileTool: Tool = {
  definition: {
    name: "write_file",
    description:
      "Create a new file or overwrite an existing file (must have been read first if it already exists). Prefer patch_file for partial edits.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        content: { type: "string", description: "Full UTF-8 content to write." },
      },
      required: ["path", "content"],
    },
  },

  async execute(input, ctx) {
    const rawPath = String(input.path ?? "");
    const content = String(input.content ?? "");
    if (!rawPath) return { content: "Error: missing required parameter 'path'", isError: true };
    const absPath = path.resolve(ctx.workspaceRoot, rawPath);

    const preCheck = ctx.policy.evaluate({
      toolName: "write_file",
      action: "write",
      targetPath: absPath,
    });
    if (preCheck.source === "hard-guard" && !preCheck.allowed) {
      return { content: `Permission denied: ${preCheck.reason}`, isError: true };
    }

    const staleness = ctx.ledger.checkBeforeWrite(absPath, { allowCreate: true });
    if (!staleness.ok) {
      return { content: staleness.reason ?? "Staleness check failed", isError: true };
    }

    const existed = fs.existsSync(absPath);
    const oldContent = existed ? fs.readFileSync(absPath, "utf8") : "";
    const diffPreview = createUnifiedDiff(rawPath, oldContent, content);

    const perm = await ctx.policy.check({
      toolName: "write_file",
      action: "write",
      targetPath: absPath,
      diffPreview,
      reason: existed ? `Overwrite ${rawPath}` : `Create ${rawPath}`,
    });
    if (!perm.allowed) {
      return { content: `Permission denied: ${perm.reason}`, isError: true };
    }

    const checkpoint = ctx.ledger.captureCheckpoint(absPath, ctx.turn);
    ctx.recordCheckpoint(checkpoint);

    atomicWriteFile(absPath, content);
    ctx.ledger.recordWrite(absPath, content, ctx.turn);

    const diag = await runPostEditDiagnostics(absPath, ctx.workspaceRoot, {
      customCommand: ctx.postEditCommand,
    });

    const summary = `${existed ? "Overwrote" : "Created"} ${rawPath} (${content.length} chars, ${content.split("\n").length} lines)`;
    if (diag) {
      return {
        content: diag.ok
          ? `${summary}\n[diagnostics: ${diag.checker} OK]`
          : `${summary}\n[diagnostics: ${diag.checker} FAILED]\n${diag.output ?? ""}`,
      };
    }
    return { content: summary };
  },
};
