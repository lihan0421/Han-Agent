import { colorizeDiff, formatMarkdownBlock, getTheme, renderHud, renderPlanBar, type PlanStepLike } from "@han-agent/tui";

const defaultTheme = () => getTheme("dark");

export const c = {
  dim: (s: string) => defaultTheme().dim(s),
  bold: (s: string) => defaultTheme().bold(s),
  italic: (s: string) => defaultTheme().italic(s),
  green: (s: string) => defaultTheme().green(s),
  red: (s: string) => defaultTheme().red(s),
  yellow: (s: string) => defaultTheme().yellow(s),
  cyan: (s: string) => defaultTheme().cyan(s),
  magenta: (s: string) => defaultTheme().magenta(s),
};

export { colorizeDiff, formatMarkdownBlock, renderHud, renderPlanBar, type PlanStepLike };
