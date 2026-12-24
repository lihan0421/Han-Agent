import type { ModelRouter, Usage } from "@han-agent/ai";
import {
  Agent,
  generateSessionId,
  PermissionGate,
  SessionLog,
  type Executor,
  type PermissionMode,
} from "@han-agent/core";

export interface SubagentRequest {
  task: string;
  role?: string;
  mode?: PermissionMode;
  maxSteps?: number;
  workspaceRoot: string;
  router: ModelRouter;
  executor: Executor;
  hanHome: string;
  signal?: AbortSignal;
}

export interface SubagentResult {
  sessionId: string;
  role: string;
  mode: PermissionMode;
  finalText: string;
  usage: Usage;
  toolCallCount: number;
}

/**
 * Spawn an isolated child Agent with scoped permissions (default: read-only),
 * bounded maxStepsPerTurn, dedicated JSONL log, and AbortSignal propagation.
 */
export async function runSubagent(req: SubagentRequest): Promise<SubagentResult> {
  const mode: PermissionMode = req.mode ?? "read-only";
  const role = req.role ?? (mode === "read-only" ? "researcher" : "worker");
  const sessionId = `sub-${generateSessionId()}`;
  const log = new SessionLog(sessionId, req.hanHome);
  const policy = new PermissionGate({ workspaceRoot: req.workspaceRoot, mode });

  const child = new Agent({
    workspaceRoot: req.workspaceRoot,
    router: req.router,
    log,
    policy,
    executor: req.executor,
    hanHome: req.hanHome,
    maxStepsPerTurn: req.maxSteps ?? 10,
    basePrompt: [
      `You are a focused Han subagent with role="${role}" and mode="${mode}".`,
      mode === "read-only"
        ? "You may ONLY inspect and analyze files (no edits or shell writes)."
        : "Complete the delegated task cleanly, verify your edits, and summarize exact changes.",
      "Return a concise, factual final report with exact paths and findings.",
    ].join("\n"),
  });

  await child.init();
  let finalText = "";
  for await (const ev of child.runTurn(req.task, { signal: req.signal })) {
    if (ev.type === "turn_end") {
      finalText = ev.finalText;
    }
  }
  await child.endSession("subagent_complete");
  const state = child.getState();

  return {
    sessionId,
    role,
    mode,
    finalText,
    usage: state.totalUsage,
    toolCallCount: state.toolCallCount,
  };
}
