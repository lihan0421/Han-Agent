import {
  estimateMessagesTokens,
  type ContentBlock,
  type Message,
  type ModelRouter,
  type ToolDefinition,
  type Usage,
} from "@han-agent/ai";
import type { PlanStep } from "./events.js";

export interface CompactionConfig {
  contextWindow: number;
  stage1Ratio?: number;
  stage2Ratio?: number;
  keepRecentMessages?: number;
  microCompressMinChars?: number;
}

export interface MicroCompactResult {
  messages: Message[];
  compressedCount: number;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * Stage 1 micro-compaction (0 tokens, 0 latency):
 * Folds oversized tool_result blocks older than the recent tail into compact stubs.
 */
export function microCompact(
  system: string,
  tools: ToolDefinition[],
  messages: Message[],
  opts?: { keepRecentMessages?: number; minChars?: number }
): MicroCompactResult {
  const keepRecent = opts?.keepRecentMessages ?? 8;
  const minChars = opts?.minChars ?? 1500;
  const beforeTokens = estimateMessagesTokens(system, messages, tools);
  const cutoff = Math.max(0, messages.length - keepRecent);

  let compressedCount = 0;
  const out = messages.map((msg, idx) => {
    if (idx >= cutoff) return msg;
    const newContent: ContentBlock[] = msg.content.map((block) => {
      if (block.type !== "tool_result") return block;
      if (block.content.length <= minChars) return block;
      if (block.content.startsWith("[micro-compacted")) return block;
      compressedCount++;
      const lines = block.content.split("\n");
      const preview = lines.slice(0, 5).join("\n").slice(0, 320);
      const status = block.isError ? "error" : "ok";
      return {
        ...block,
        content: `[micro-compacted ${status} tool_result (${block.content.length} chars, ${lines.length} lines) | call=${block.toolUseId}]\n${preview}`,
      };
    });
    return { ...msg, content: newContent };
  });

  const afterTokens = estimateMessagesTokens(system, out, tools);
  return { messages: out, compressedCount, beforeTokens, afterTokens };
}

function getToolUseIds(msg: Message): string[] {
  return msg.content.filter((b) => b.type === "tool_use").map((b) => b.id);
}

function getToolResultIds(msg: Message): string[] {
  return msg.content.filter((b) => b.type === "tool_result").map((b) => b.toolUseId);
}

/**
 * Find a split index in `messages` such that NO tool_use block in the head is separated
 * from its matching tool_result block in the tail (and vice versa).
 * Returns the index of the first message kept in the verbatim tail.
 */
export function findSafeSplitIndex(messages: Message[], desiredKeepTail: number): number {
  if (messages.length <= 2) return 0;
  let split = Math.max(1, messages.length - desiredKeepTail);

  // Move split backwards until every tool_result in the tail has its tool_use in the tail,
  // and no assistant message in the head has an unmatched tool_use waiting in the tail.
  while (split > 0) {
    const headToolUses = new Set<string>();
    for (let i = 0; i < split; i++) {
      for (const id of getToolUseIds(messages[i]!)) headToolUses.add(id);
    }
    const tailToolResults = new Set<string>();
    for (let i = split; i < messages.length; i++) {
      for (const id of getToolResultIds(messages[i]!)) tailToolResults.add(id);
    }
    let brokenPair = false;
    for (const id of tailToolResults) {
      if (headToolUses.has(id)) {
        brokenPair = true;
        break;
      }
    }
    if (!brokenPair && messages[split]?.role === "user") {
      // Starting tail on a user message without orphan tool_results is valid.
      break;
    }
    split--;
  }
  return split;
}

export interface SemanticCompactResult {
  summary: string;
  replacedCount: number;
  retainedTailCount: number;
  compactedMessages: Message[];
  usage: Usage;
  beforeTokens: number;
  afterTokens: number;
}

const COMPACTION_SYSTEM = [
  "You compress coding-agent conversation history into a concise, factual 5-section handoff summary.",
  "Always include exact file paths, function names, test commands, and error details.",
  "Output strictly these 5 markdown sections:",
  "## Goal",
  "## Verified Facts",
  "## Files Changed",
  "## Failed Attempts",
  "## Next Steps",
].join("\n");

function renderMessagesForSummary(messages: Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    parts.push(`[${m.role.toUpperCase()}]`);
    for (const b of m.content) {
      if (b.type === "text") parts.push(b.text.slice(0, 2000));
      else if (b.type === "tool_use") parts.push(`CALL ${b.name}(${JSON.stringify(b.input).slice(0, 500)})`);
      else if (b.type === "tool_result") parts.push(`RESULT(${b.isError ? "ERR" : "OK"}): ${b.content.slice(0, 800)}`);
    }
  }
  return parts.join("\n").slice(0, 40_000);
}

/**
 * Stage 2 safe-split semantic compaction using auxModel (falls back to mainModel automatically).
 * Preserves initial goal, activePlan verbatim, and recent complete message turns.
 */
export async function semanticCompact(
  router: ModelRouter,
  system: string,
  tools: ToolDefinition[],
  messages: Message[],
  opts: {
    initialGoal: string;
    activePlan: PlanStep[];
    keepRecentMessages?: number;
    signal?: AbortSignal;
  }
): Promise<SemanticCompactResult> {
  const beforeTokens = estimateMessagesTokens(system, messages, tools);
  const splitIdx = findSafeSplitIndex(messages, opts.keepRecentMessages ?? 6);
  // Nothing safely compactable before the tail: avoid calling auxModel or inflating context.
  if (splitIdx === 0 && opts.keepRecentMessages !== 2) {
    return {
      summary: "",
      replacedCount: 0,
      retainedTailCount: messages.length,
      compactedMessages: messages,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0 },
      beforeTokens,
      afterTokens: beforeTokens,
    };
  }
  const effectiveSplit = splitIdx === 0 ? Math.max(1, messages.length - 1) : splitIdx;
  const head = messages.slice(0, effectiveSplit);
  const tail = messages.slice(effectiveSplit);

  const transcript = renderMessagesForSummary(head);
  const goalBlock = opts.initialGoal ? `Initial User Goal:\n${opts.initialGoal}\n\n` : "";
  const resp = await router.generate(
    "aux",
    {
      system: COMPACTION_SYSTEM,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `${goalBlock}History to compact:\n${transcript}` }],
        },
      ],
      maxTokens: 1200,
    },
    { signal: opts.signal }
  );

  const summary = resp.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

  const planBlock =
    opts.activePlan.length > 0
      ? `\n\nActive Plan (preserved):\n${opts.activePlan.map((s) => `- [${s.status}] ${s.title}`).join("\n")}`
      : "";

  const compactedMessages: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `<compacted_history>\n${summary || "## Goal\n" + opts.initialGoal}${planBlock}\n</compacted_history>`,
        },
      ],
    },
    ...tail,
  ];

  const afterTokens = estimateMessagesTokens(system, compactedMessages, tools);
  return {
    summary,
    replacedCount: head.length,
    retainedTailCount: tail.length,
    compactedMessages,
    usage: resp.usage,
    beforeTokens,
    afterTokens,
  };
}
