import { parseSSE } from "../sse.js";
import {
  classifyHttpError,
  ProviderError,
  type ModelRequest,
  type Provider,
  type StopReason,
  type StreamDelta,
} from "../types.js";

export interface OpenAICompatOptions {
  apiKey?: string;
  baseURL: string;
  id?: string;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export function buildOpenAICompatPayload(req: ModelRequest): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  if (req.system.length > 0) {
    messages.push({ role: "system", content: req.system });
  }

  for (const msg of req.messages) {
    if (msg.role === "assistant") {
      let text = "";
      let reasoning = "";
      const toolCalls: Record<string, unknown>[] = [];
      for (const b of msg.content) {
        if (b.type === "text") text += b.text;
        else if (b.type === "thinking") reasoning += b.thinking;
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input) },
          });
        }
      }
      const out: Record<string, unknown> = {
        role: "assistant",
        content: text.length > 0 ? text : toolCalls.length > 0 ? null : "",
      };
      if (reasoning) out.reasoning_content = reasoning;
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      messages.push(out);
    } else {
      const contentParts: Array<Record<string, unknown>> = [];
      let hasImage = false;
      for (const b of msg.content) {
        if (b.type === "tool_result") {
          messages.push({
            role: "tool",
            tool_call_id: b.toolUseId,
            content: b.content,
          });
        } else if (b.type === "text") {
          contentParts.push({ type: "text", text: b.text });
        } else if (b.type === "image") {
          hasImage = true;
          contentParts.push({
            type: "image_url",
            image_url: { url: `data:${b.mediaType};base64,${b.dataBase64}` },
          });
        }
      }
      if (contentParts.length > 0) {
        if (hasImage) {
          messages.push({ role: "user", content: contentParts });
        } else {
          messages.push({
            role: "user",
            content: contentParts.map((p) => String(p.text ?? "")).join("\n"),
          });
        }
      }
    }
  }

  const tools = (req.tools ?? []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));

  const payload: Record<string, unknown> = {
    model: req.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    max_tokens: req.maxTokens ?? 4096,
  };
  if (tools.length > 0) payload.tools = tools;
  if (req.temperature !== undefined) payload.temperature = req.temperature;
  return payload;
}

function mapFinishReason(raw: unknown): StopReason {
  if (raw === "tool_calls") return "tool_use";
  if (raw === "length") return "max_tokens";
  if (raw === "stop") return "end_turn";
  return "end_turn";
}

/**
 * OpenAI-compatible Chat Completions adapter.
 * Covers DeepSeek, Qwen, OpenRouter, Ollama, vLLM, and LiteLLM proxies.
 */
export class OpenAICompatProvider implements Provider {
  readonly id: string;
  private readonly apiKey?: string;
  private readonly baseURL: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatOptions) {
    this.id = opts.id ?? "openai-compat";
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL.replace(/\/+$/, "");
    this.extraHeaders = opts.extraHeaders ?? {};
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamDelta> {
    const url = this.baseURL.endsWith("/chat/completions")
      ? this.baseURL
      : `${this.baseURL}/chat/completions`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.extraHeaders,
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(buildOpenAICompatPayload(req)),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new ProviderError("Request aborted", "aborted", { retryable: false, cause: err });
      }
      throw new ProviderError(`Network error calling ${this.id}: ${String(err)}`, "network", {
        retryable: true,
        cause: err,
      });
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw classifyHttpError(res.status, bodyText, res.headers.get("retry-after"));
    }
    if (!res.body) {
      throw new ProviderError(`${this.id} returned empty body`, "network", { retryable: true });
    }

    const startedToolIndices = new Set<number>();
    let stopReason: StopReason = "end_turn";

    for await (const ev of parseSSE(res.body, signal)) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (choice) {
        const delta = choice.delta as Record<string, unknown> | undefined;
        if (delta) {
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
            yield { type: "thinking_delta", thinking: delta.reasoning_content };
          }
          if (typeof delta.content === "string" && delta.content.length > 0) {
            yield { type: "text_delta", text: delta.content };
          }
          const toolCalls = delta.tool_calls as Array<Record<string, unknown>> | undefined;
          if (Array.isArray(toolCalls)) {
            for (const tc of toolCalls) {
              const idx = Number(tc.index ?? 0);
              const fn = tc.function as Record<string, unknown> | undefined;
              if (!startedToolIndices.has(idx)) {
                startedToolIndices.add(idx);
                yield {
                  type: "tool_use_start",
                  index: idx,
                  id: String(tc.id ?? `call_${idx}`),
                  name: String(fn?.name ?? ""),
                };
              }
              if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
                yield { type: "tool_use_delta", index: idx, partialJson: fn.arguments };
              }
            }
          }
        }
        if (choice.finish_reason) {
          stopReason = mapFinishReason(choice.finish_reason);
        }
      }

      const u = data.usage as Record<string, unknown> | undefined;
      if (u) {
        const promptDetails = u.prompt_tokens_details as Record<string, unknown> | undefined;
        const cached = Number(promptDetails?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        const promptTokens = Number(u.prompt_tokens ?? 0);
        yield {
          type: "usage",
          usage: {
            inputTokens: Math.max(0, promptTokens - cached),
            outputTokens: Number(u.completion_tokens ?? 0),
            cacheReadTokens: cached,
            cacheWriteTokens: 0,
          },
        };
      }
    }

    for (const idx of startedToolIndices) {
      yield { type: "tool_use_end", index: idx };
    }
    yield { type: "stop", stopReason };
  }
}
