import { getTheme, type Theme } from "./theme.js";

export interface PlanStepLike {
  title: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
}

function formatInlineMarkdown(line: string, theme: Theme): string {
  const parts = line.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        return theme.cyan(part.slice(1, -1));
      }
      return part
        .replace(/\*\*([^*]+)\*\*/g, (_m, inner: string) => theme.bold(inner))
        .replace(/(^|\s)\*([^*\s][^*]*)\*(?=\s|[.,;:!?]|$)/g, (_m, lead: string, inner: string) => `${lead}${theme.italic(inner)}`);
    })
    .join("");
}

/**
 * Lightweight zero-dependency ANSI Markdown block formatter.
 * Supports headings, bold, italic, inline code, fenced code blocks, bullet lists, and tables.
 */
export function formatMarkdownBlock(text: string, theme: Theme = getTheme("dark")): string {
  if (!text) return "";
  const lines = text.split("\n");
  const out: string[] = [];
  let inCode = false;

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
      const lang = line.trim().slice(3).trim();
      out.push(theme.dim(inCode ? `┌─ ${lang || "code"}` : "└─"));
      continue;
    }
    if (inCode) {
      out.push(`${theme.dim("│")} ${theme.cyan(line)}`);
      continue;
    }
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      out.push(theme.accent(headingMatch[2] ?? ""));
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const formatted = formatInlineMarkdown(line.replace(/^(\s*)[-*]\s+/, "$1• "), theme);
      out.push(formatted);
      continue;
    }
    out.push(formatInlineMarkdown(line, theme));
  }
  return out.join("\n");
}

export function colorizeDiff(diff: string, theme: Theme = getTheme("dark")): string {
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return theme.bold(line);
      if (line.startsWith("@@")) return theme.cyan(line);
      if (line.startsWith("+")) return theme.green(line);
      if (line.startsWith("-")) return theme.red(line);
      return theme.dim(line);
    })
    .join("\n");
}

export function renderPlanBar(steps: PlanStepLike[], theme: Theme = getTheme("dark")): string {
  if (steps.length === 0) return "";
  const icon = (s: PlanStepLike["status"]) =>
    s === "done"
      ? theme.green("✓")
      : s === "in_progress"
        ? theme.cyan("▸")
        : s === "failed"
          ? theme.red("✗")
          : theme.dim("·");
  const lines = steps.map((s) => `  ${icon(s.status)} ${s.title}`);
  return `${theme.bold("Plan:")}\n${lines.join("\n")}\n`;
}

export function renderHud(
  info: {
    model: string;
    mode: string;
    executor: string;
    contextTokens: number;
    contextWindow: number;
    cacheHitPct: number;
    costUsd: number;
  },
  theme: Theme = getTheme("dark")
): string {
  const ctxPct = ((info.contextTokens / Math.max(1, info.contextWindow)) * 100).toFixed(0);
  const parts = [
    theme.bold("han"),
    info.model,
    info.mode,
    info.executor !== "local" ? `sandbox:${info.executor}` : "local",
    `ctx:${ctxPct}%`,
    `cache:${info.cacheHitPct.toFixed(0)}%`,
    `$${info.costUsd.toFixed(4)}`,
  ];
  return theme.dim(`[ ${parts.join(" | ")} ]`);
}
