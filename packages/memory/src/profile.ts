import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, getHanHome, type StaticSection } from "@han-agent/core";
import { screenMemoryContent } from "./screener.js";

export const USER_MEMORY_SOFT_CAP = 2048;
export const PROJECT_MEMORY_SOFT_CAP = 4096;

export interface MemoryFileEntry {
  label: string;
  path: string;
  readOnly: boolean;
  content: string;
  truncated: boolean;
}

function readCapped(filePath: string, maxBytes: number): { content: string; truncated: boolean } | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return null;
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes <= maxBytes) return { content: raw, truncated: false };
  // Trim cleanly on line boundaries.
  const lines = raw.split("\n");
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (size + lineBytes > maxBytes - 80) break;
    kept.push(line);
    size += lineBytes;
  }
  kept.push(`\n... [truncated to ${maxBytes}B budget; edit ${filePath} to prune]`);
  return { content: kept.join("\n"), truncated: true };
}

/**
 * Deterministic priority discovery of human-editable memory & ecosystem instruction files:
 *   1. ~/.han/USER.md (global habits, writable)
 *   2. <workspace>/AGENTS.md (ecosystem interop, read-only)
 *   3. <workspace>/CLAUDE.md (ecosystem interop, read-only)
 *   4. <workspace>/.han/MEMORY.md (project facts, writable)
 */
export function loadMemoryFiles(workspaceRoot: string, hanHome = getHanHome()): MemoryFileEntry[] {
  const candidates: Array<{ label: string; filePath: string; readOnly: boolean; cap: number }> = [
    { label: "user_memory", filePath: path.join(hanHome, "USER.md"), readOnly: false, cap: USER_MEMORY_SOFT_CAP },
    { label: "agents_md", filePath: path.join(workspaceRoot, "AGENTS.md"), readOnly: true, cap: 6144 },
    { label: "claude_md", filePath: path.join(workspaceRoot, "CLAUDE.md"), readOnly: true, cap: 6144 },
    { label: "project_memory", filePath: path.join(workspaceRoot, ".han", "MEMORY.md"), readOnly: false, cap: PROJECT_MEMORY_SOFT_CAP },
  ];

  const entries: MemoryFileEntry[] = [];
  for (const c of candidates) {
    const loaded = readCapped(c.filePath, c.cap);
    if (loaded) {
      entries.push({
        label: c.label,
        path: c.filePath,
        readOnly: c.readOnly,
        content: loaded.content,
        truncated: loaded.truncated,
      });
    }
  }
  return entries;
}

/**
 * Lightweight cold-start repo orientation (branch + top-level entries).
 * Snapshotted once at session start so it never invalidates prompt cache mid-session.
 */
export function buildRepoSnapshot(workspaceRoot: string): string {
  const lines: string[] = [];
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (branch) lines.push(`git_branch: ${branch}`);
  } catch {
    // not a git repo
  }

  try {
    const entries = fs
      .readdirSync(workspaceRoot, { withFileTypes: true })
      .filter((d) => !d.name.startsWith(".") || d.name === ".github")
      .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
      .sort()
      .slice(0, 30);
    if (entries.length > 0) lines.push(`top_level: ${entries.join(", ")}`);
  } catch {
    // unreadable
  }
  return lines.join("\n");
}

export function buildMemoryStaticSections(
  workspaceRoot: string,
  hanHome = getHanHome()
): StaticSection[] {
  const sections: StaticSection[] = [];
  for (const entry of loadMemoryFiles(workspaceRoot, hanHome)) {
    sections.push({
      label: entry.label,
      content: entry.content,
    });
  }
  const repoSnap = buildRepoSnapshot(workspaceRoot);
  if (repoSnap) {
    sections.push({ label: "repo_snapshot", content: repoSnap });
  }
  return sections;
}

export interface AppendMemoryResult {
  saved: boolean;
  filePath?: string;
  reason: string;
}

/**
 * Cache-safe deferred write to USER.md or <workspace>/.han/MEMORY.md.
 * NEVER mutates AGENTS.md, CLAUDE.md, or the active session's FrozenPrefix.
 */
export function appendMemory(
  opts: {
    scope: "user" | "project";
    section: string;
    content: string;
    workspaceRoot: string;
    hanHome?: string;
  }
): AppendMemoryResult {
  const trimmed = opts.content.trim();
  if (!trimmed) return { saved: false, reason: "Memory content cannot be empty" };

  const screen = screenMemoryContent(trimmed);
  if (!screen.safe) {
    return {
      saved: false,
      reason: `Blocked by memory security screener: ${screen.reasons.join("; ")}`,
    };
  }

  const targetPath =
    opts.scope === "user"
      ? path.join(opts.hanHome ?? getHanHome(), "USER.md")
      : path.join(opts.workspaceRoot, ".han", "MEMORY.md");

  const sectionTitle = opts.section.trim() || "Notes";
  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";

  // Deduplicate exact bullet line.
  const bullet = `- ${trimmed.replace(/\s+/g, " ")}`;
  if (existing.toLowerCase().includes(bullet.toLowerCase())) {
    return { saved: false, filePath: targetPath, reason: "Duplicate entry already present in memory" };
  }

  const header = `## ${sectionTitle}`;
  let updated: string;
  if (existing.includes(header)) {
    const idx = existing.indexOf(header) + header.length;
    const afterHeader = existing.slice(idx);
    const nextHeaderMatch = afterHeader.search(/\n##\s/);
    if (nextHeaderMatch === -1) {
      updated = `${existing.trimEnd()}\n${bullet}\n`;
    } else {
      const insertAt = idx + nextHeaderMatch;
      updated = `${existing.slice(0, insertAt).trimEnd()}\n${bullet}\n${existing.slice(insertAt)}`;
    }
  } else {
    const prefix = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n` : "";
    updated = `${prefix}${header}\n${bullet}\n`;
  }

  atomicWriteFile(targetPath, updated);
  return {
    saved: true,
    filePath: targetPath,
    reason: `Saved to ${targetPath}. Takes effect in the NEXT session (active prompt cache preserved).`,
  };
}
