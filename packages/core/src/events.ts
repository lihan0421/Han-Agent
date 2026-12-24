import type { ContentBlock, Message, ToolDefinition, Usage } from "@han-agent/ai";
import { emptyUsage, addUsage } from "@han-agent/ai";

export interface PlanStep {
  title: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
}

export interface FileCheckpoint {
  path: string;
  existed: boolean;
  /** Original raw content before edit (UTF-8). */
  previousContent: string;
  previousSha256: string | null;
  turn: number;
}

export type SessionEvent =
  | {
      id: number;
      ts: string;
      type: "session_start";
      sessionId: string;
      workspaceRoot: string;
      model: string;
      auxModel?: string;
      prefixHash: string;
    }
  | {
      id: number;
      ts: string;
      type: "user_msg";
      turn: number;
      text: string;
      runtimeContext?: string;
      images?: Array<{ mediaType: string; bytes: number; label?: string }>;
    }
  | {
      id: number;
      ts: string;
      type: "steer_msg";
      turn: number;
      text: string;
    }
  | {
      id: number;
      ts: string;
      type: "assistant_msg";
      turn: number;
      model: string;
      role: "main" | "aux";
      content: ContentBlock[];
      stopReason: string;
      usage: Usage;
    }
  | {
      id: number;
      ts: string;
      type: "tool_call";
      turn: number;
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      id: number;
      ts: string;
      type: "tool_result";
      turn: number;
      toolUseId: string;
      name: string;
      content: string;
      isError: boolean;
      spilledPath?: string;
    }
  | {
      id: number;
      ts: string;
      type: "compaction";
      turn: number;
      stage: 1 | 2;
      summary: string;
      replacedCount: number;
      retainedTailCount: number;
      preservedPlan: PlanStep[];
      usage?: Usage;
    }
  | {
      id: number;
      ts: string;
      type: "file_checkpoint";
      turn: number;
      checkpoint: FileCheckpoint;
    }
  | {
      id: number;
      ts: string;
      type: "plan_update";
      turn: number;
      steps: PlanStep[];
    }
  | {
      id: number;
      ts: string;
      type: "session_end";
      reason: string;
      totalUsage: Usage;
    };

export type NewSessionEvent<T extends SessionEvent = SessionEvent> = T extends SessionEvent
  ? Omit<T, "id" | "ts">
  : never;

export interface SessionState {
  sessionId: string;
  workspaceRoot: string;
  model: string;
  prefixHash: string;
  turn: number;
  messages: Message[];
  activePlan: PlanStep[];
  checkpoints: FileCheckpoint[];
  mainUsage: Usage;
  auxUsage: Usage;
  totalUsage: Usage;
  toolCallCount: number;
  successfulToolCount: number;
  compactionCount: number;
  initialGoal: string;
  ended: boolean;
}

export function foldEvents(events: SessionEvent[]): SessionState {
  const state: SessionState = {
    sessionId: "",
    workspaceRoot: "",
    model: "",
    prefixHash: "",
    turn: 0,
    messages: [],
    activePlan: [],
    checkpoints: [],
    mainUsage: emptyUsage(),
    auxUsage: emptyUsage(),
    totalUsage: emptyUsage(),
    toolCallCount: 0,
    successfulToolCount: 0,
    compactionCount: 0,
    initialGoal: "",
    ended: false,
  };

  for (const ev of events) {
    switch (ev.type) {
      case "session_start":
        state.sessionId = ev.sessionId;
        state.workspaceRoot = ev.workspaceRoot;
        state.model = ev.model;
        state.prefixHash = ev.prefixHash;
        break;
      case "user_msg": {
        state.turn = Math.max(state.turn, ev.turn);
        if (!state.initialGoal) state.initialGoal = ev.text;
        const text = ev.runtimeContext ? `${ev.text}\n\n${ev.runtimeContext}` : ev.text;
        state.messages.push({ role: "user", content: [{ type: "text", text }] });
        break;
      }
      case "steer_msg": {
        state.turn = Math.max(state.turn, ev.turn);
        const steerText = `<user_steering>\n${ev.text}\n</user_steering>`;
        const last = state.messages[state.messages.length - 1];
        if (last && last.role === "user") {
          last.content.push({ type: "text", text: steerText });
        } else {
          state.messages.push({ role: "user", content: [{ type: "text", text: steerText }] });
        }
        break;
      }
      case "assistant_msg":
        state.turn = Math.max(state.turn, ev.turn);
        if (ev.role === "main") {
          state.mainUsage = addUsage(state.mainUsage, ev.usage);
          state.messages.push({ role: "assistant", content: structuredClone(ev.content) });
        } else {
          state.auxUsage = addUsage(state.auxUsage, ev.usage);
        }
        state.totalUsage = addUsage(state.mainUsage, state.auxUsage);
        break;
      case "tool_call":
        state.toolCallCount++;
        break;
      case "tool_result": {
        if (!ev.isError) state.successfulToolCount++;
        const block = {
          type: "tool_result" as const,
          toolUseId: ev.toolUseId,
          content: ev.content,
          isError: ev.isError || undefined,
        };
        const last = state.messages[state.messages.length - 1];
        if (last && last.role === "user" && last.content.every((b) => b.type === "tool_result")) {
          last.content.push(block);
        } else {
          state.messages.push({ role: "user", content: [block] });
        }
        break;
      }
      case "compaction": {
        state.compactionCount++;
        if (ev.usage) {
          state.auxUsage = addUsage(state.auxUsage, ev.usage);
          state.totalUsage = addUsage(state.mainUsage, state.auxUsage);
        }
        if (ev.stage === 2) {
          const tailStart = Math.max(0, state.messages.length - ev.retainedTailCount);
          const tail = state.messages.slice(tailStart);
          const planText =
            ev.preservedPlan.length > 0
              ? `\n\nActive Plan (preserved):\n${ev.preservedPlan.map((s) => `- [${s.status}] ${s.title}`).join("\n")}`
              : "";
          state.messages = [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `<compacted_history>\n${ev.summary}${planText}\n</compacted_history>`,
                },
              ],
            },
            ...tail,
          ];
        }
        break;
      }
      case "file_checkpoint":
        state.checkpoints.push(ev.checkpoint);
        break;
      case "plan_update":
        state.activePlan = structuredClone(ev.steps);
        break;
      case "session_end":
        state.ended = true;
        break;
    }
  }

  return state;
}

export interface RunEventBase {
  sessionId: string;
}

export type RunEvent =
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string }
  | { type: "assistant_message"; content: ContentBlock[]; usage: Usage; model: string; stopReason: string }
  | { type: "tool_start"; toolUseId: string; name: string; input: Record<string, unknown> }
  | { type: "tool_end"; toolUseId: string; name: string; content: string; isError: boolean; spilledPath?: string }
  | { type: "plan_updated"; steps: PlanStep[] }
  | { type: "steer_applied"; text: string }
  | { type: "compaction"; stage: 1 | 2; reason: string; beforeTokens: number; afterTokens: number }
  | { type: "loop_guard"; action: "warn" | "halt"; reason: string }
  | { type: "retry"; attempt: number; code: string; delayMs: number }
  | { type: "warning"; message: string }
  | { type: "error"; message: string; code?: string }
  | { type: "turn_end"; turn: number; totalUsage: Usage; contextTokens: number; contextWindow: number; finalText: string };

export interface FrozenPrefix {
  system: string;
  tools: ToolDefinition[];
  sections: Array<{ label: string; content: string }>;
  prefixHash: string;
}
