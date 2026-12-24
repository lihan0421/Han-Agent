import type { ModelRouter } from "@han-agent/ai";
import { getHanHome, type SessionState } from "@han-agent/core";
import { screenMemoryContent } from "./screener.js";
import { archiveSkill, scanSkills } from "./skills.js";
import type { MemoryStore } from "./store-sqlite.js";

export interface MemoryProposal {
  scope: "user" | "project";
  section: string;
  content: string;
}

export interface SkillProposal {
  name: string;
  description: string;
  scope: "global" | "project";
  body: string;
}

export interface DistillationResult {
  memories: MemoryProposal[];
  skills: SkillProposal[];
  blockedCount: number;
}

const DISTILL_SYSTEM = [
  "Extract reusable personal preferences, project facts, and repeatable workflows from a finished coding-agent session.",
  "Return ONLY valid JSON matching:",
  '{"memories":[{"scope":"user|project","section":"string","content":"concise single fact"}],"skills":[{"name":"slug","description":"<=60 chars","scope":"global|project","body":"markdown instructions"}]}',
  "Only include genuinely durable, non-secret facts. Return empty arrays if nothing worth keeping.",
].join("\n");

/**
 * Distill durable memory & skill proposals from a session with >= minSuccessfulTools.
 * Uses auxModel (silently falls back to mainModel). Screens every proposal for secrets/injection.
 */
export async function distillSession(
  router: ModelRouter,
  state: SessionState,
  opts?: { minSuccessfulTools?: number; signal?: AbortSignal }
): Promise<DistillationResult> {
  const minTools = opts?.minSuccessfulTools ?? 5;
  if (state.successfulToolCount < minTools) {
    return { memories: [], skills: [], blockedCount: 0 };
  }

  const snippetLines: string[] = [`Goal: ${state.initialGoal}`];
  for (const m of state.messages.slice(-16)) {
    for (const b of m.content) {
      if (b.type === "text") snippetLines.push(`[${m.role}] ${b.text.slice(0, 600)}`);
    }
  }

  const resp = await router.generate(
    "aux",
    {
      system: DISTILL_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: snippetLines.join("\n").slice(0, 12_000) }] }],
      maxTokens: 900,
    },
    { signal: opts?.signal }
  );

  const rawText = resp.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return { memories: [], skills: [], blockedCount: 0 };

  let parsed: { memories?: unknown[]; skills?: unknown[] };
  try {
    parsed = JSON.parse(jsonMatch[0]) as { memories?: unknown[]; skills?: unknown[] };
  } catch {
    return { memories: [], skills: [], blockedCount: 0 };
  }

  const memories: MemoryProposal[] = [];
  const skills: SkillProposal[] = [];
  let blockedCount = 0;

  for (const item of parsed.memories ?? []) {
    const obj = item as Record<string, unknown>;
    const content = String(obj.content ?? "").trim();
    if (!content) continue;
    if (!screenMemoryContent(content).safe) {
      blockedCount++;
      continue;
    }
    memories.push({
      scope: obj.scope === "user" ? "user" : "project",
      section: String(obj.section ?? "Lessons").trim(),
      content,
    });
  }

  for (const item of parsed.skills ?? []) {
    const obj = item as Record<string, unknown>;
    const name = String(obj.name ?? "").trim();
    const description = String(obj.description ?? "").trim();
    const body = String(obj.body ?? "").trim();
    if (!name || !body) continue;
    if (!screenMemoryContent(`${description}\n${body}`).safe) {
      blockedCount++;
      continue;
    }
    skills.push({
      name,
      description,
      scope: obj.scope === "global" ? "global" : "project",
      body,
    });
  }

  return { memories, skills, blockedCount };
}

export interface CuratorPassResult {
  archived: Array<{ name: string; scope: "global" | "project"; archivePath: string }>;
  checkedCount: number;
}

/**
 * Lightweight Curator: moves skills idle longer than `maxIdleDays` (default 30) into `.archive/`.
 * NEVER physically deletes skills.
 */
export function runCuratorPass(opts: {
  store: MemoryStore;
  workspaceRoot: string;
  hanHome?: string;
  maxIdleDays?: number;
  nowMs?: number;
}): CuratorPassResult {
  const hanHome = opts.hanHome ?? getHanHome();
  const maxIdleMs = (opts.maxIdleDays ?? 30) * 24 * 60 * 60 * 1000;
  const nowMs = opts.nowMs ?? Date.now();

  const skills = scanSkills(opts.workspaceRoot, hanHome);
  const stats = opts.store.getSkillStats();
  const statsByKey = new Map(stats.map((s) => [`${s.scope}:${s.skillName}`, s]));

  const archived: CuratorPassResult["archived"] = [];
  for (const skill of skills) {
    const stat = statsByKey.get(`${skill.scope}:${skill.name}`);
    const lastActiveMs = stat ? Date.parse(stat.lastUsedAt) : skill.mtimeMs;
    if (!Number.isFinite(lastActiveMs)) continue;
    if (nowMs - lastActiveMs > maxIdleMs) {
      const res = archiveSkill(skill.name, skill.scope, opts.workspaceRoot, hanHome);
      if (res.archived && res.archivePath) {
        archived.push({ name: skill.name, scope: skill.scope, archivePath: res.archivePath });
      }
    }
  }

  opts.store.setMeta("last_curator_run", new Date(nowMs).toISOString());
  return { archived, checkedCount: skills.length };
}

/**
 * Automatically run the Curator pass when more than `intervalDays` (default 7)
 * have elapsed since the previous run (or on first run when skills exist).
 */
export function maybeRunScheduledCurator(opts: {
  store: MemoryStore;
  workspaceRoot: string;
  hanHome?: string;
  intervalDays?: number;
  maxIdleDays?: number;
  nowMs?: number;
}): CuratorPassResult | null {
  const hanHome = opts.hanHome ?? getHanHome();
  const nowMs = opts.nowMs ?? Date.now();
  const intervalMs = (opts.intervalDays ?? 7) * 24 * 60 * 60 * 1000;
  const lastRunRaw = opts.store.getMeta("last_curator_run");
  if (lastRunRaw) {
    const lastMs = Date.parse(lastRunRaw);
    if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
      return null;
    }
  }
  const skills = scanSkills(opts.workspaceRoot, hanHome);
  if (skills.length === 0) {
    opts.store.setMeta("last_curator_run", new Date(nowMs).toISOString());
    return null;
  }
  return runCuratorPass({
    store: opts.store,
    workspaceRoot: opts.workspaceRoot,
    hanHome,
    maxIdleDays: opts.maxIdleDays ?? 30,
    nowMs,
  });
}
