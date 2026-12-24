import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, getHanHome } from "@han-agent/core";
import { screenMemoryContent } from "./screener.js";

export interface SkillMeta {
  name: string;
  /** Enforced <= 60 chars inside the frozen index table. */
  description: string;
  scope: "global" | "project";
  filePath: string;
  dirPath: string;
  mtimeMs: number;
}

export interface SkillDocument extends SkillMeta {
  body: string;
  raw: string;
}

function skillsBaseDir(scope: "global" | "project", workspaceRoot: string, hanHome: string): string {
  return scope === "global"
    ? path.join(hanHome, "skills")
    : path.join(workspaceRoot, ".han", "skills");
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
    meta[key] = val;
  }
  return { meta, body: match[2] ?? "" };
}

export function clampDescription(desc: string, maxLen = 60): string {
  const clean = desc.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeSkillName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * Scan active SKILL.md files (strictly ignores `.archive/`).
 * Project skills shadow global skills of the same name.
 */
export function scanSkills(workspaceRoot: string, hanHome = getHanHome()): SkillMeta[] {
  const byName = new Map<string, SkillMeta>();

  for (const scope of ["global", "project"] as const) {
    const base = skillsBaseDir(scope, workspaceRoot, hanHome);
    if (!fs.existsSync(base)) continue;
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory() || d.name === ".archive" || d.name.startsWith(".")) continue;
      const skillFile = path.join(base, d.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, "utf8");
      const { meta } = parseFrontmatter(raw);
      const stat = fs.statSync(skillFile);
      const name = sanitizeSkillName(meta.name || d.name);
      if (!name) continue;
      byName.set(name, {
        name,
        description: clampDescription(meta.description || `Skill: ${name}`, 60),
        scope,
        filePath: skillFile,
        dirPath: path.join(base, d.name),
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function formatSkillsIndex(skills: SkillMeta[]): string {
  if (skills.length === 0) return "";
  const lines = [
    "Available skills (call skill_read with the skill name to load full instructions):",
    ...skills.map((s) => `- ${s.name} [${s.scope}]: ${s.description}`),
  ];
  return lines.join("\n");
}

/**
 * Always returns the FULL unpaginated SKILL.md body (progressive disclosure contract).
 */
export function readSkillFull(
  name: string,
  workspaceRoot: string,
  hanHome = getHanHome()
): SkillDocument | null {
  const target = sanitizeSkillName(name);
  const all = scanSkills(workspaceRoot, hanHome);
  const found = all.find((s) => s.name === target);
  if (!found) return null;
  const raw = fs.readFileSync(found.filePath, "utf8");
  const { body } = parseFrontmatter(raw);
  return { ...found, body, raw };
}

export function saveSkill(opts: {
  name: string;
  description: string;
  body: string;
  scope: "global" | "project";
  workspaceRoot: string;
  hanHome?: string;
}): { saved: boolean; filePath?: string; reason: string } {
  const safeName = sanitizeSkillName(opts.name);
  if (!safeName) return { saved: false, reason: "Invalid skill name" };
  const desc = clampDescription(opts.description, 60);
  const full = `---\nname: ${safeName}\ndescription: ${desc}\n---\n\n${opts.body.trim()}\n`;

  const screen = screenMemoryContent(full);
  if (!screen.safe) {
    return {
      saved: false,
      reason: `Blocked by memory security screener: ${screen.reasons.join("; ")}`,
    };
  }

  const base = skillsBaseDir(opts.scope, opts.workspaceRoot, opts.hanHome ?? getHanHome());
  const filePath = path.join(base, safeName, "SKILL.md");
  atomicWriteFile(filePath, full);
  return {
    saved: true,
    filePath,
    reason: `Saved skill "${safeName}" (${opts.scope}). Appears in index on the next session.`,
  };
}

/**
 * Move skill to `<skills>/.archive/<name>` — NEVER physically deletes user skills.
 */
export function archiveSkill(
  name: string,
  scope: "global" | "project",
  workspaceRoot: string,
  hanHome = getHanHome()
): { archived: boolean; archivePath?: string; reason: string } {
  const safeName = sanitizeSkillName(name);
  const base = skillsBaseDir(scope, workspaceRoot, hanHome);
  const srcDir = path.join(base, safeName);
  if (!fs.existsSync(srcDir)) {
    return { archived: false, reason: `Skill "${safeName}" not found in ${scope} scope` };
  }
  const archiveRoot = path.join(base, ".archive");
  fs.mkdirSync(archiveRoot, { recursive: true });
  let destDir = path.join(archiveRoot, safeName);
  if (fs.existsSync(destDir)) {
    destDir = path.join(archiveRoot, `${safeName}-${Date.now()}`);
  }
  fs.renameSync(srcDir, destDir);
  return { archived: true, archivePath: destDir, reason: `Archived "${safeName}" to ${destDir}` };
}

export function listArchivedSkills(
  workspaceRoot: string,
  hanHome = getHanHome()
): Array<{ name: string; scope: "global" | "project"; archivePath: string }> {
  const out: Array<{ name: string; scope: "global" | "project"; archivePath: string }> = [];
  for (const scope of ["global", "project"] as const) {
    const archiveRoot = path.join(skillsBaseDir(scope, workspaceRoot, hanHome), ".archive");
    if (!fs.existsSync(archiveRoot)) continue;
    for (const d of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
      if (d.isDirectory()) {
        out.push({ name: d.name, scope, archivePath: path.join(archiveRoot, d.name) });
      }
    }
  }
  return out;
}

export function restoreSkill(
  name: string,
  scope: "global" | "project",
  workspaceRoot: string,
  hanHome = getHanHome()
): { restored: boolean; dirPath?: string; reason: string } {
  const base = skillsBaseDir(scope, workspaceRoot, hanHome);
  const archiveDir = path.join(base, ".archive", name);
  if (!fs.existsSync(archiveDir)) {
    return { restored: false, reason: `Archived skill "${name}" not found in ${scope} .archive/` };
  }
  const destDir = path.join(base, name);
  if (fs.existsSync(destDir)) {
    return { restored: false, reason: `Active skill "${name}" already exists at ${destDir}` };
  }
  fs.renameSync(archiveDir, destDir);
  return { restored: true, dirPath: destDir, reason: `Restored "${name}" to ${destDir}` };
}
