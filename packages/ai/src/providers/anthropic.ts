import { parseSSE } from "../sse.js";
import {
  classifyHttpError,
  isContextOverflowMessage,
  ProviderError,
  type ContentBlock,
  type Message,
  type ModelRequest,
  type Provider,
  type StopReason,
  type StreamDelta,
} from "../types.js";

export interface AnthropicProviderOptions {
  apiKey: string;
  baseURL?: string;
  anthropicVersion?: string;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export function resolveAnthropicMessagesUrl(baseURL: string): string {
  const clean = baseURL.replace(/\/+$/, "");
  if (clean.endsWith("/messages")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

interface CacheControl {
  type: "ephemeral";
}

function mapStopReason(raw: unknown): StopReason {
  if (raw === "tool_use") return "tool_use";
  if (raw === "max_tokens") return "max_tokens";
  if (raw === "stop_sequence") return "stop_sequence";
  return "end_turn";
}

function toAnthropicBlock(block: ContentBlock, cache?: CacheControl): Record<string, unknown> {
  const cc = cache ? { cache_control: cache } : {};
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text, ...cc };
    case "image":
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: block.mediaType,
          data: block.dataBase64,
        },
        ...cc,
      };
    case "thinking":
      return block.signature
        ? { type: "thinking", thinking: block.thinking, signature: block.signature }
        : { type: "text", text: `[thinking] ${block.thinking}` };
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input, ...cc };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.toolUseId,
        content: block.content,
        ...(block.isError ? { is_error: true } : {}),
        ...cc,
      };
  }
}

export function buildAnthropicPayload(req: ModelRequest): Record<string, unknown> {
  const useSystemCache = req.cacheBreakpoints?.system !== false;
  const useToolsCache = req.cacheBreakpoints?.tools !== false;
  const recentMsgBreakpoints = Math.min(Math.max(req.cacheBreakpoints?.recentMessages ?? 2, 0), 2);

  // Anthropic allows up to 4 cache_control breakpoints per request.
  let remainingBreakpoints = 4;

  const systemBlock: Record<string, unknown> = { type: "text", text: req.system };
  if (useSystemCache && req.system.length > 0 && remainingBreakpoints > 0) {
    systemBlock.cache_control = { type: "ephemeral" };
    remainingBreakpoints--;
  }

  const toolsPayload = (req.tools ?? []).map((t, idx, arr) => {
    const isLast = idx === arr.length - 1;
    const item: Record<string, unknown> = {
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    };
    if (isLast && useToolsCache && remainingBreakpoints > 0) {
      item.cache_control = { type: "ephemeral" };
      remainingBreakpoints--;
    }
    return item;
  });

  // Choose up to `recentMsgBreakpoints` history messages (prefer penultimate user/assistant boundaries).
  const msgCacheIndices = new Set<number>();
  const targetCount = Math.min(recentMsgBreakpoints, remainingBreakpoints);
  if (targetCount > 0 && req.messages.length >= 2) {
    for (let i = req.messages.length - 2; i >= 0 && msgCacheIndices.size < targetCount; i--) {
      const m = req.messages[i];
      if (m && m.content.length > 0) {
        msgCacheIndices.add(i);
      }
    }
  }

  const messagesPayload = req.messages.map((m: Message, msgIdx: number) => {
    const markLast = msgCacheIndices.has(msgIdx);
    return {
      role: m.role,
      content: m.content.map((b, bIdx, arr) =>
        toAnthropicBlock(b, markLast && bIdx === arr.length - 1 ? { type: "ephemeral" } : undefined)
      ),
    };
  });

  const payload: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens ?? 4096,
    stream: true,
    system: req.system.length > 0 ? [systemBlock] : [],
    messages: messagesPayload,
  };
  if (toolsPayload.length > 0) {
    payload.tools = toolsPayload;
  }
  if (req.temperature !== undefined) {
    payload.temperature = req.temperature;
  }
  return payload;
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly version: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AnthropicProviderOptions) {
    this.apiKey = opts.apiKey;
    this.baseURL = (opts.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.version = opts.anthropicVersion ?? "2023-06-01";
    this.extraHeaders = opts.extraHeaders ?? {};
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamDelta> {
    const url = resolveAnthropicMessagesUrl(this.baseURL);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": this.version,
          ...this.extraHeaders,
        },
        body: JSON.stringify(buildAnthropicPayload(req)),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new ProviderError("Request aborted", "aborted", { retryable: false, cause: err });
      }
      throw new ProviderError(`Network error calling Anthropic: ${String(err)}`, "network", {
        retryable: true,
        cause: err,
      });
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw classifyHttpError(res.status, bodyText, res.headers.get("retry-after"));
    }
    if (!res.body) {
      throw new ProviderError("Anthropic returned empty response body", "network", { retryable: true });
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;

    for await (const ev of parseSSE(res.body, signal)) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = (data.type as string | undefined) ?? ev.event;
      if (type === "error") {
        const errObj = data.error as Record<string, unknown> | undefined;
        const msg = String(errObj?.message ?? ev.data);
        const code = isContextOverflowMessage(msg)
          ? "context_overflow"
          : errObj?.type === "overloaded_error"
            ? "overloaded"
            : errObj?.type === "rate_limit_error"
              ? "rate_limit"
              : "network";
        throw new ProviderError(`Anthropic stream error: ${msg}`, code);
      }

      if (type === "message_start") {
        const msgObj = data.message as Record<string, unknown> | undefined;
        const u = msgObj?.usage as Record<string, unknown> | undefined;
        if (u) {
          inputTokens = Number(u.input_tokens ?? 0);
          cacheReadTokens = Number(u.cache_read_input_tokens ?? 0);
          cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0);
          yield {
            type: "usage",
            usage: { inputTokens, cacheReadTokens, cacheWriteTokens },
          };
        }
      } else if (type === "content_block_start") {
        const idx = Number(data.index ?? 0);
        const block = data.content_block as Record<string, unknown> | undefined;
        if (block?.type === "tool_use") {
          yield {
            type: "tool_use_start",
            index: idx,
            id: String(block.id ?? `call_${idx}`),
            name: String(block.name ?? ""),
          };
        }
      } else if (type === "content_block_delta") {
        const idx = Number(data.index ?? 0);
        const delta = data.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        if (delta.type === "text_delta") {
          yield { type: "text_delta", text: String(delta.text ?? "") };
        } else if (delta.type === "thinking_delta") {
          yield { type: "thinking_delta", thinking: String(delta.thinking ?? "") };
        } else if (delta.type === "signature_delta") {
          yield { type: "thinking_signature", signature: String(delta.signature ?? "") };
        } else if (delta.type === "input_json_delta") {
          yield { type: "tool_use_delta", index: idx, partialJson: String(delta.partial_json ?? "") };
        }
      } else if (type === "content_block_stop") {
        const idx = Number(data.index ?? 0);
        yield { type: "tool_use_end", index: idx };
      } else if (type === "message_delta") {
        const u = data.usage as Record<string, unknown> | undefined;
        if (u && u.output_tokens !== undefined) {
          outputTokens = Number(u.output_tokens);
          yield {
            type: "usage",
            usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
          };
        }
        const delta = data.delta as Record<string, unknown> | undefined;
        if (delta?.stop_reason) {
          yield { type: "stop", stopReason: mapStopReason(delta.stop_reason) };
        }
      }
    }
  }
}
