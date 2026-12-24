import type { ToolDefinition } from "@han-agent/ai";
import type { FileCheckpoint, PlanStep } from "../events.js";
import type { Executor } from "../executor/port.js";
import type { FileLedger } from "../ledger.js";
import type { PermissionGate } from "../policy.js";

export interface ToolContext {
  workspaceRoot: string;
  sessionId: string;
  turn: number;
  hanHome: string;
  ledger: FileLedger;
  policy: PermissionGate;
  executor: Executor;
  signal?: AbortSignal;
  postEditCommand?: string;
  recordCheckpoint: (checkpoint: FileCheckpoint) => void;
  updatePlan: (steps: PlanStep[]) => void;
  getPlan: () => PlanStep[];
}

export interface ToolOutput {
  content: string;
  isError?: boolean;
  spilledPath?: string;
}

export interface Tool {
  readonly definition: ToolDefinition;
  /** When true, consecutive read-only tool calls in the same turn run concurrently. */
  readonly readOnly?: boolean;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}
