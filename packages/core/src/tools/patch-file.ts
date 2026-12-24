import fs from "node:fs";
import path from "node:path";
import { runPostEditDiagnostics } from "../diagnostics.js";
import { createUnifiedDiff } from "../diff.js";
import { atomicWriteFile } from "../ledger.js";
import type { Tool } from "./types.js";

interface PatchEdit {
  oldText: string;
  newText: string;
}

interface MatchResult {
  content: string;
  strategy: "exact" | "trim-trailing" | "indent-normalized";
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function findUniqueLineMatch(
  source: string,
  target: string,
  replacement: string,
  normalize: (line: string) => string,
  reindent: boolean
): MatchResult | { error: string } {
  const srcLines = source.split("\n");
  const tgtLines = target.split("\n");
  const repLines = replacement.split("\n");
  if (tgtLines.length === 0) return { error: "empty oldText" };

  const normTgt = tgtLines.map(normalize);
  const matches: number[] = [];

  for (let i = 0; i <= srcLines.length - tgtLines.length; i++) {
    let ok = true;
    for (let j = 0; j < tgtLines.length; j++) {
      if (normalize(srcLines[i + j]!) !== normTgt[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(i);
  }

  if (matches.length !== 1) {
    return { error: `matched ${matches.length} locations` };
  }

  const startIdx = matches[0]!;
  let finalRep = repLines;
  if (reindent) {
    // Rebase replacement lines by indentation delta relative to first non-empty target line.
    const srcFirst = srcLines[startIdx] ?? "";
    const tgtFirst = tgtLines[0] ?? "";
    const srcIndent = srcFirst.match(/^[ \t]*/)?.[0] ?? "";
    const tgtIndent = tgtFirst.match(/^[ \t]*/)?.[0] ?? "";
    finalRep = repLines.map((line) => {
      if (line.trim().length === 0) return "";
      if (line.startsWith(tgtIndent)) return srcIndent + line.slice(tgtIndent.length);
      return srcIndent + line.trimStart();
    });
  }

  const nextLines = [
    ...srcLines.slice(0, startIdx),
    ...finalRep,
    ...srcLines.slice(startIdx + tgtLines.length),
  ];
  return {
    content: nextLines.join("\n"),
    strategy: reindent ? "indent-normalized" : "trim-trailing",
  };
}

/**
 * 3-tier unique anchor matcher:
 *   1. Exact substring match (must match exactly once)
 *   2. Trailing-whitespace-insensitive line match (must match exactly once)
 *   3. Indentation-normalized line match (must match exactly once, reindents replacement)
 */
export function applySingleEdit(source: string, oldText: string, newText: string): MatchResult | { error: string } {
  if (!oldText) return { error: "oldText cannot be empty" };

  // Tier 1: Exact substring match.
  const exactCount = countOccurrences(source, oldText);
  if (exactCount === 1) {
    const idx = source.indexOf(oldText);
    return {
      content: source.slice(0, idx) + newText + source.slice(idx + oldText.length),
      strategy: "exact",
    };
  }
  if (exactCount > 1) {
    return { error: `oldText matched ${exactCount} locations (must be unique; add surrounding context lines)` };
  }

  // Tier 2: Trailing whitespace normalized.
  const tier2 = findUniqueLineMatch(
    source,
    oldText,
    newText,
    (line) => line.replace(/[ \t]+$/, ""),
    false
  );
  if ("content" in tier2) return tier2;

  // Tier 3: Leading & trailing whitespace normalized with automatic reindent.
  const tier3 = findUniqueLineMatch(
    source,
    oldText,
    newText,
    (line) => line.trim(),
    true
  );
  if ("content" in tier3) return tier3;

  return { error: `oldText not found in file (exact: 0, trim-trailing: ${tier2.error}, indent-normalized: ${tier3.error})` };
}

export const patchFileTool: Tool = {
  definition: {
    name: "patch_file",
    description:
      "Apply surgical edit(s) to an existing file atomically. Supports either {oldText, newText} or batch edits: [{oldText, newText}, ...]. All hunks are validated in memory before writing.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to patch." },
        oldText: { type: "string", description: "Unique existing snippet to replace." },
        newText: { type: "string", description: "Replacement snippet." },
        edits: {
          type: "array",
          description: "Optional batch of atomic edits applied sequentially in memory before a single write.",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string" },
              newText: { type: "string" },
            },
            required: ["oldText", "newText"],
          },
        },
      },
      required: ["path"],
    },
  },

  async execute(input, ctx) {
    const rawPath = String(input.path ?? "");
    if (!rawPath) return { content: "Error: missing required parameter 'path'", isError: true };
    const absPath = path.resolve(ctx.workspaceRoot, rawPath);

    // Build edits list.
    const edits: PatchEdit[] = [];
    if (Array.isArray(input.edits) && input.edits.length > 0) {
      for (const item of input.edits) {
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          edits.push({ oldText: String(obj.oldText ?? ""), newText: String(obj.newText ?? "") });
        }
      }
    } else if (typeof input.oldText === "string" && typeof input.newText === "string") {
      edits.push({ oldText: input.oldText, newText: input.newText });
    } else {
      return { content: "Error: provide either {oldText, newText} or non-empty edits[]", isError: true };
    }

    // Check path guard before reading disk.
    const preCheck = ctx.policy.evaluate({
      toolName: "patch_file",
      action: "write",
      targetPath: absPath,
    });
    if (preCheck.source === "hard-guard" && !preCheck.allowed) {
      return { content: `Permission denied: ${preCheck.reason}`, isError: true };
    }

    // Enforce staleness ledger.
    const staleness = ctx.ledger.checkBeforeWrite(absPath, { allowCreate: false });
    if (!staleness.ok) {
      return { content: staleness.reason ?? "Staleness check failed", isError: true };
    }

    const original = fs.readFileSync(absPath, "utf8");
    let candidate = original;
    const strategies: string[] = [];

    // Validate and apply all hunks in memory first (all-or-nothing atomicity).
    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i]!;
      const res = applySingleEdit(candidate, edit.oldText, edit.newText);
      if ("error" in res) {
        return {
          content: `Atomic patch aborted (hunk ${i + 1}/${edits.length} failed; file untouched): ${res.error}`,
          isError: true,
        };
      }
      candidate = res.content;
      strategies.push(res.strategy);
    }

    const diffPreview = createUnifiedDiff(rawPath, original, candidate);
    const perm = await ctx.policy.check({
      toolName: "patch_file",
      action: "write",
      targetPath: absPath,
      diffPreview,
      reason: `Apply ${edits.length} edit(s) to ${rawPath}`,
    });
    if (!perm.allowed) {
      return { content: `Permission denied: ${perm.reason}`, isError: true };
    }

    const checkpoint = ctx.ledger.captureCheckpoint(absPath, ctx.turn);
    ctx.recordCheckpoint(checkpoint);

    atomicWriteFile(absPath, candidate);
    ctx.ledger.recordWrite(absPath, candidate, ctx.turn);

    const diag = await runPostEditDiagnostics(absPath, ctx.workspaceRoot, {
      customCommand: ctx.postEditCommand,
    });

    const parts = [
      `Patched ${rawPath} (${edits.length} edit(s), strategies: ${[...new Set(strategies)].join(", ")})`,
    ];
    if (diffPreview) parts.push(diffPreview);
    if (diag) {
      if (diag.ok) {
        parts.push(`[diagnostics: ${diag.checker} OK]`);
      } else {
        parts.push(`[diagnostics: ${diag.checker} FAILED]\n${diag.output ?? ""}`);
      }
    }
    return { content: parts.join("\n\n") };
  },
};
