import fs from "node:fs";
import path from "node:path";

export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

/**
 * Simple deterministic fuzzy subsequence matcher returning score (>0 match, 0 no match).
 * Rewards prefix matches, word-boundary hits, and consecutive characters.
 */
export function fuzzyScore(query: string, candidate: string): number {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (!q) return 1;
  if (c === q) return 1000;
  if (c.startsWith(q)) return 500 + (100 - Math.min(99, c.length - q.length));

  let qi = 0;
  let score = 0;
  let prevHit = -2;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      score += 10;
      if (ci === prevHit + 1) score += 15; // consecutive bonus
      if (ci === 0 || c[ci - 1] === "/" || c[ci - 1] === "-" || c[ci - 1] === "_") score += 20; // boundary bonus
      prevHit = ci;
      qi++;
    }
  }
  return qi === q.length ? score : 0;
}

export function rankCompletions(query: string, items: CompletionItem[], limit = 8): CompletionItem[] {
  const scored: Array<{ item: CompletionItem; score: number }> = [];
  for (const item of items) {
    const primary = fuzzyScore(query, item.label);
    const secondary = item.description ? fuzzyScore(query, item.description) * 0.4 : 0;
    const score = Math.max(primary, secondary);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, limit).map((s) => s.item);
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "dist-test", "dist-release", ".next", "target"]);

export function scanWorkspaceFiles(workspaceRoot: string, maxFiles = 300): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(path.relative(workspaceRoot, full).replaceAll(path.sep, "/"));
    }
  }
  walk(workspaceRoot);
  return out.sort();
}
