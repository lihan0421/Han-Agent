import type { PlanStep } from "@han-agent/core";

const isTTY = () => Boolean(process.stdout.isTTY);

function ansi(code: string, text: string): string {
  return isTTY() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const c = {
  dim: (s: string) => ansi("2", s),
  bold: (s: string) => ansi("1", s),
  green: (s: string) => ansi("32", s),
  red: (s: string) => ansi("31", s),
  yellow: (s: string) => ansi("33", s),
  cyan: (s: string) => ansi("36", s),
  magenta: (s: string) => ansi("35", s),
};

export function colorizeDiff(diff: string): string {
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return c.bold(line);
      if (line.startsWith("@@")) return c.cyan(line);
      if (line.startsWith("+")) return c.green(line);
      if (line.startsWith("-")) return c.red(line);
      return c.dim(line);
    })
    .join("\n");
}

export function renderPlanBar(steps: PlanStep[]): string {
  if (steps.length === 0) return "";
  const icon = (s: PlanStep["status"]) =>
    s === "done" ? c.green("✓") : s === "in_progress" ? c.cyan("▸") : s === "failed" ? c.red("✗") : c.dim("·");
  const lines = steps.map((s) => `  ${icon(s.status)} ${s.title}`);
  return `${c.bold("Plan:")}\n${lines.join("\n")}\n`;
}

export function renderHud(info: {
  model: string;
  mode: string;
  executor: string;
  contextTokens: number;
  contextWindow: number;
  cacheHitPct: number;
  costUsd: number;
}): string {
  const ctxPct = ((info.contextTokens / Math.max(1, info.contextWindow)) * 100).toFixed(0);
  const parts = [
    c.bold("han"),
    info.model,
    info.mode,
    info.executor !== "local" ? `sandbox:${info.executor}` : "local",
    `ctx:${ctxPct}%`,
    `cache:${info.cacheHitPct.toFixed(0)}%`,
    `$${info.costUsd.toFixed(4)}`,
  ];
  return c.dim(`[ ${parts.join(" | ")} ]`);
}
