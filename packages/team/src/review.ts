import type { ModelRouter } from "@han-agent/ai";
import type { Executor } from "@han-agent/core";
import { runSubagent, type SubagentResult } from "./delegate.js";

export interface ReviewLoopOptions {
  task: string;
  workspaceRoot: string;
  router: ModelRouter;
  executor: Executor;
  hanHome: string;
  maxRounds?: number;
  signal?: AbortSignal;
}

export interface ReviewRound {
  round: number;
  coder: SubagentResult;
  reviewer: SubagentResult;
  approved: boolean;
}

export interface ReviewLoopResult {
  approved: boolean;
  rounds: ReviewRound[];
  finalSummary: string;
}

/**
 * Bounded coder -> independent read-only reviewer verification loop.
 * Terminates early as soon as the reviewer emits `APPROVED`.
 */
export async function runReviewLoop(opts: ReviewLoopOptions): Promise<ReviewLoopResult> {
  const maxRounds = Math.min(Math.max(opts.maxRounds ?? 2, 1), 4);
  const rounds: ReviewRound[] = [];
  let feedback = "";

  for (let round = 1; round <= maxRounds; round++) {
    const coderPrompt =
      round === 1
        ? opts.task
        : `${opts.task}\n\nAddress the following review feedback precisely:\n${feedback}`;

    const coder = await runSubagent({
      task: coderPrompt,
      role: "coder",
      mode: "auto-workspace",
      workspaceRoot: opts.workspaceRoot,
      router: opts.router,
      executor: opts.executor,
      hanHome: opts.hanHome,
      signal: opts.signal,
    });

    const reviewer = await runSubagent({
      task: [
        `Review the changes made for task:\n${opts.task}`,
        `Coder summary:\n${coder.finalText}`,
        "Inspect modified files carefully. If everything is correct and clean, include the exact word APPROVED. Otherwise list specific actionable issues to fix.",
      ].join("\n\n"),
      role: "reviewer",
      mode: "read-only",
      workspaceRoot: opts.workspaceRoot,
      router: opts.router,
      executor: opts.executor,
      hanHome: opts.hanHome,
      signal: opts.signal,
    });

    const approved = /\bAPPROVED\b/i.test(reviewer.finalText) && !/\bNOT\s+APPROVED\b/i.test(reviewer.finalText);
    rounds.push({ round, coder, reviewer, approved });
    if (approved) {
      return {
        approved: true,
        rounds,
        finalSummary: reviewer.finalText,
      };
    }
    feedback = reviewer.finalText;
  }

  const last = rounds[rounds.length - 1];
  return {
    approved: false,
    rounds,
    finalSummary: last?.reviewer.finalText ?? "Review loop finished without approval.",
  };
}
