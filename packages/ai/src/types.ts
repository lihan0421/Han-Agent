export type Role = "user" | "assistant";

export interface TextBlock {
  type: "text";
  text: string;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageBlock {
  type: "image";
  mediaType: ImageMediaType;
  dataBase64: string;
  label?: string;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
  encrypted?: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
}

export type ContentBlock = TextBlock | ImageBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock;

export interface Message {
  role: Role;
  content: ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
}

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCostUsd: 0,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    estimatedCostUsd: Number((a.estimatedCostUsd + b.estimatedCostUsd).toFixed(8)),
  };
}

export interface CacheBreakpoints {
  system?: boolean;
  tools?: boolean;
  /** Number of trailing history messages to mark with cache_control (up to 2). */
  recentMessages?: number;
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools?: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  cacheBreakpoints?: CacheBreakpoints;
  /** Optional cache routing key (e.g., OpenAI Responses prompt_cache_key). */
  promptCacheKey?: string;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "error";

export type StreamDelta =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string }
  | { type: "thinking_signature"; signature?: string; encrypted?: string }
  | { type: "tool_use_start"; index: number; id: string; name: string }
  | { type: "tool_use_delta"; index: number; partialJson: string }
  | { type: "tool_use_end"; index: number }
  | { type: "usage"; usage: Partial<Usage> }
  | { type: "stop"; stopReason: StopReason };

export interface ModelResponse {
  model: string;
  content: ContentBlock[];
  stopReason: StopReason;
  usage: Usage;
}

export interface Provider {
  readonly id: string;
  stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamDelta>;
}

export type ProviderErrorCode =
  | "rate_limit"
  | "overloaded"
  | "context_overflow"
  | "auth"
  | "bad_request"
  | "network"
  | "aborted";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: ProviderErrorCode,
    opts?: { statusCode?: number; retryAfterMs?: number; retryable?: boolean; cause?: unknown }
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ProviderError";
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryAfterMs = opts?.retryAfterMs;
    this.retryable =
      opts?.retryable ?? (code === "rate_limit" || code === "overloaded" || code === "network");
  }
}

export function isContextOverflowMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("context_length_exceeded") ||
    lower.includes("prompt is too long") ||
    lower.includes("maximum context length") ||
    lower.includes("context window") ||
    lower.includes("too many tokens") ||
    lower.includes("exceeds the context")
  );
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), 60_000));
  }
  return undefined;
}

export function classifyHttpError(
  status: number,
  bodyText: string,
  retryAfterHeader: string | null = null
): ProviderError {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  const snippet = bodyText.slice(0, 600);
  if (status === 401 || status === 403) {
    return new ProviderError(`Authentication failed (${status}): ${snippet}`, "auth", {
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 429) {
    return new ProviderError(`Rate limited (429): ${snippet}`, "rate_limit", {
      statusCode: status,
      retryAfterMs,
      retryable: true,
    });
  }
  if (status === 502 || status === 503 || status === 504 || status === 529) {
    return new ProviderError(`Provider overloaded (${status}): ${snippet}`, "overloaded", {
      statusCode: status,
      retryAfterMs,
      retryable: true,
    });
  }
  if (isContextOverflowMessage(bodyText)) {
    return new ProviderError(`Context overflow (${status}): ${snippet}`, "context_overflow", {
      statusCode: status,
      retryable: false,
    });
  }
  if (status >= 500) {
    return new ProviderError(`Provider server error (${status}): ${snippet}`, "overloaded", {
      statusCode: status,
      retryAfterMs,
      retryable: true,
    });
  }
  return new ProviderError(`Bad request (${status}): ${snippet}`, "bad_request", {
    statusCode: status,
    retryable: false,
  });
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { __raw: raw };
  }
}

export async function collectStream(
  model: string,
  stream: AsyncIterable<StreamDelta>,
  onDelta?: (delta: StreamDelta) => void,
  costEstimator?: (model: string, usage: Omit<Usage, "estimatedCostUsd">) => number
): Promise<ModelResponse> {
  let currentText = "";
  let currentThinking = "";
  let currentSig: string | undefined;
  let currentEncrypted: string | undefined;
  const blocks: ContentBlock[] = [];
  const openTools = new Map<number, { id: string; name: string; json: string }>();
  let stopReason: StopReason = "end_turn";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  const flushText = () => {
    if (currentText.length > 0) {
      blocks.push({ type: "text", text: currentText });
      currentText = "";
    }
  };

  const flushThinking = () => {
    if (currentThinking.length > 0 || currentSig || currentEncrypted) {
      const tb: ThinkingBlock = { type: "thinking", thinking: currentThinking };
      if (currentSig) tb.signature = currentSig;
      if (currentEncrypted) tb.encrypted = currentEncrypted;
      blocks.push(tb);
      currentThinking = "";
      currentSig = undefined;
      currentEncrypted = undefined;
    }
  };

  for await (const delta of stream) {
    onDelta?.(delta);
    switch (delta.type) {
      case "thinking_delta":
        flushText();
        currentThinking += delta.thinking;
        break;
      case "thinking_signature":
        if (delta.signature) currentSig = delta.signature;
        if (delta.encrypted) currentEncrypted = delta.encrypted;
        break;
      case "text_delta":
        flushThinking();
        currentText += delta.text;
        break;
      case "tool_use_start":
        flushThinking();
        flushText();
        openTools.set(delta.index, { id: delta.id, name: delta.name, json: "" });
        break;
      case "tool_use_delta": {
        const tool = openTools.get(delta.index);
        if (tool) tool.json += delta.partialJson;
        break;
      }
      case "tool_use_end": {
        const tool = openTools.get(delta.index);
        if (tool) {
          blocks.push({
            type: "tool_use",
            id: tool.id,
            name: tool.name,
            input: safeParseJsonObject(tool.json),
          });
          openTools.delete(delta.index);
        }
        break;
      }
      case "usage":
        if (delta.usage.inputTokens !== undefined) inputTokens = delta.usage.inputTokens;
        if (delta.usage.outputTokens !== undefined) outputTokens = delta.usage.outputTokens;
        if (delta.usage.cacheReadTokens !== undefined) cacheReadTokens = delta.usage.cacheReadTokens;
        if (delta.usage.cacheWriteTokens !== undefined) cacheWriteTokens = delta.usage.cacheWriteTokens;
        break;
      case "stop":
        stopReason = delta.stopReason;
        break;
    }
  }

  flushThinking();
  flushText();
  // Flush any tool call not explicitly closed.
  const remaining = [...openTools.entries()].sort(([a], [b]) => a - b);
  for (const [, tool] of remaining) {
    blocks.push({
      type: "tool_use",
      id: tool.id,
      name: tool.name,
      input: safeParseJsonObject(tool.json),
    });
  }

  const rawUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  const estimatedCostUsd = costEstimator ? costEstimator(model, rawUsage) : 0;

  return {
    model,
    content: blocks,
    stopReason,
    usage: { ...rawUsage, estimatedCostUsd },
  };
}
