import crypto from "node:crypto";
import type { ToolDefinition } from "@han-agent/ai";
import type { FrozenPrefix } from "./events.js";

export const BASE_SYSTEM_PROMPT = [
  "You are Han (han), a lightweight, transparent, precision-focused personal coding agent.",
  "Follow these principles:",
  "1. Read files before modifying them. Prefer surgical patch_file edits over full rewrites.",
  "2. Use update_plan for multi-step tasks and keep step statuses accurate.",
  "3. Verify changes with targeted tests or commands when appropriate.",
  "4. Never fabricate tool outputs, file paths, or test results. Report failures honestly.",
  "5. Keep responses concise, structured, and direct.",
  "6. Respect safety boundaries and workspace conventions. Do not attempt to bypass policy denials.",
].join("\n");

export interface StaticSection {
  label: string;
  content: string;
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Build a byte-stable frozen prompt prefix once at session start.
 * Dynamic values (timestamps, git status changes, mid-session memory edits) MUST NOT enter here.
 */
export function buildFrozenPrefix(
  tools: ToolDefinition[],
  staticSections: StaticSection[] = [],
  basePrompt = BASE_SYSTEM_PROMPT
): FrozenPrefix {
  const sortedTools = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const cleanSections = staticSections
    .filter((s) => s.content.trim().length > 0)
    .map((s) => ({ label: s.label, content: s.content.trim() }));

  const parts = [basePrompt.trim()];
  for (const s of cleanSections) {
    parts.push(`\n<${s.label}>\n${s.content}\n</${s.label}>`);
  }
  const system = parts.join("\n");

  const hashInput = JSON.stringify({
    system,
    tools: sortedTools.map((t) => ({
      name: t.name,
      description: t.description,
      schema: canonicalJson(t.inputSchema),
    })),
  });
  const prefixHash = crypto.createHash("sha256").update(hashInput).digest("hex");

  return {
    system,
    tools: sortedTools,
    sections: cleanSections,
    prefixHash,
  };
}

/**
 * Dynamic runtime context attached ONLY to the user turn (never to the frozen system prefix).
 */
export function formatRuntimeContext(info: {
  cwd: string;
  now?: Date;
  note?: string;
}): string {
  const date = (info.now ?? new Date()).toISOString().slice(0, 10);
  const lines = [`date: ${date}`, `cwd: ${info.cwd}`];
  if (info.note) lines.push(info.note);
  return `<runtime_context>\n${lines.join("\n")}\n</runtime_context>`;
}
