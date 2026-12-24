import fs from "node:fs";
import path from "node:path";
import { getHanHome } from "./log.js";

export interface SpillOptions {
  sessionId: string;
  toolCallId: string;
  maxChars?: number;
  headLines?: number;
  tailLines?: number;
  hanHome?: string;
}

export interface SpillResult {
  content: string;
  spilled: boolean;
  spilledPath?: string;
  totalChars: number;
  totalLines: number;
}

/**
 * Prevent huge tool outputs (e.g. test suites, rg dumps) from blowing up context.
 * Writes raw output to `<hanHome>/sessions/<sessionId>/outputs/<toolCallId>.log`
 * and returns head + tail lines plus the exact path for targeted inspection.
 */
export function spillToolOutput(raw: string, opts: SpillOptions): SpillResult {
  const maxChars = opts.maxChars ?? 12_000;
  const headLines = opts.headLines ?? 80;
  const tailLines = opts.tailLines ?? 120;
  const lines = raw.split("\n");
  const maxLines = headLines + tailLines;

  if (raw.length <= maxChars && lines.length <= maxLines) {
    return {
      content: raw,
      spilled: false,
      totalChars: raw.length,
      totalLines: lines.length,
    };
  }

  const safeId = opts.toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const outDir = path.join(opts.hanHome ?? getHanHome(), "sessions", opts.sessionId, "outputs");
  fs.mkdirSync(outDir, { recursive: true });
  const spilledPath = path.join(outDir, `${safeId}.log`);
  fs.writeFileSync(spilledPath, raw, "utf8");

  let head = lines.slice(0, headLines).join("\n");
  let tail = lines.slice(-tailLines).join("\n");
  // Ensure combined preview also respects maxChars if lines are very long.
  const budgetEach = Math.max(500, Math.floor((maxChars - 400) / 2));
  if (head.length > budgetEach) head = `${head.slice(0, budgetEach)}\n...[line truncated]`;
  if (tail.length > budgetEach) tail = `...[line truncated]\n${tail.slice(-budgetEach)}`;

  const omittedLines = Math.max(0, lines.length - headLines - tailLines);
  const content = [
    head,
    `\n... [${omittedLines} lines omitted | full output (${raw.length} chars, ${lines.length} lines) saved to: ${spilledPath}] ...`,
    `... [Use read_file with startLine/endLine or search_files on that path to inspect details] ...\n`,
    tail,
  ].join("\n");

  return {
    content,
    spilled: true,
    spilledPath,
    totalChars: raw.length,
    totalLines: lines.length,
  };
}
