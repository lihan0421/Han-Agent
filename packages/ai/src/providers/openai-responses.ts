import { parseSSE } from "../sse.js";
import {
  classifyHttpError,
  isContextOverflowMessage,
  ProviderError,
  type ModelRequest,
  type Provider,
  type StreamDelta,
} from "../types.js";

export interface OpenAIResponsesOptions {
  apiKey: string;
  baseURL?: string;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export function resolveOpenAIResponsesUrl(baseURL: string): string {
  const clean = baseURL.replace(/\/+$/, "");
  if (clean.endsWith("/responses")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/responses`;
  return `${clean}/v1/responses`;
}

export function buildOpenAIResponsesPayload(req: ModelRequest): Record<string, unknown> {
  const input: Record<string, unknown>[] = [];
  for (const msg of req.messages) {
    for (const block of msg.content) {
      if (block.type === "thinking" && block.encrypted) {
        // Preserve encrypted reasoning item verbatim across turns.
        input.push({
          type: "reasoning",
          encrypted_content: block.encrypted,
          summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [],
        });
      } else if (block.type === "text") {
        input.push({
          type: "message",
          role: msg.role,
          content: [
            {
              type: msg.role === "assistant" ? "output_text" : "input_text",
              text: block.text,
            },
          ],
        });
      } else if (block.type === "image") {
        input.push({
          type: "message",
          role: "user",
          content: [
            {
              type: "input_image",
              image_url: `data:${block.mediaType};base64,${block.dataBase64}`,
            },
          ],
        });
      } else if (block.type === "tool_use") {
        input.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      } else if (block.type === "tool_result") {
        input.push({
          type: "function_call_output",
          call_id: block.toolUseId,
          output: block.content,
        });
      }
    }
  }

  const tools = (req.tools ?? []).map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));

  const payload: Record<string, unknown> = {
    model: req.model,
    stream: true,
    store: false,
    instructions: req.system,
    input,
  };
  if (req.maxTokens !== undefined) payload.max_output_tokens = req.maxTokens;
  if (req.promptCacheKey) payload.prompt_cache_key = req.promptCacheKey;
  if (tools.length > 0) payload.tools = tools;
  if (req.temperature !== undefined) payload.temperature = req.temperature;
  return payload;
}

export class OpenAIResponsesProvider implements Provider {
  readonly id = "openai-responses";
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAIResponsesOptions) {
    this.apiKey = opts.apiKey;
    this.baseURL = (opts.baseURL ?? "https://api.openai.com").replace(/\/+$/, "");
    this.extraHeaders = opts.extraHeaders ?? {};
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamDelta> {
    const url = resolveOpenAIResponsesUrl(this.baseURL);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
        body: JSON.stringify(buildOpenAIResponsesPayload(req)),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new ProviderError("Request aborted", "aborted", { retryable: false, cause: err });
      }
      throw new ProviderError(`Network error calling OpenAI Responses: ${String(err)}`, "network", {
        retryable: true,
        cause: err,
      });
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw classifyHttpError(res.status, bodyText, res.headers.get("retry-after"));
    }
    if (!res.body) {
      throw new ProviderError("OpenAI Responses returned empty body", "network", { retryable: true });
    }

    let sawToolCall = false;
    let sawTextDelta = false;
    const itemIdToIndex = new Map<string, number>();
    const startedToolIndices = new Set<number>();
    const receivedToolArgDelta = new Set<number>();

    for await (const ev of parseSSE(res.body, signal)) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = (data.type as string | undefined) ?? ev.event;
      if (type === "response.output_text.delta") {
        sawTextDelta = true;
        yield { type: "text_delta", text: String(data.delta ?? "") };
      } else if (type === "response.output_text.done") {
        if (!sawTextDelta && typeof data.text === "string" && data.text.length > 0) {
          yield { type: "text_delta", text: data.text };
          sawTextDelta = true;
        }
      } else if (type === "response.reasoning_summary_text.delta") {
        yield { type: "thinking_delta", thinking: String(data.delta ?? "") };
      } else if (type === "response.output_item.added") {
        const item = data.item as Record<string, unknown> | undefined;
        const outputIndex = Number(data.output_index ?? 0);
        if (item?.type === "function_call") {
          sawToolCall = true;
          const itemId = String(item.id ?? `item_${outputIndex}`);
          itemIdToIndex.set(itemId, outputIndex);
          startedToolIndices.add(outputIndex);
          yield {
            type: "tool_use_start",
            index: outputIndex,
            id: String(item.call_id ?? itemId),
            name: String(item.name ?? ""),
          };
        } else if (item?.type === "reasoning" && typeof item.encrypted_content === "string") {
          yield { type: "thinking_signature", encrypted: item.encrypted_content };
        }
      } else if (type === "response.function_call_arguments.delta") {
        const itemId = String(data.item_id ?? "");
        const idx = itemIdToIndex.get(itemId) ?? Number(data.output_index ?? 0);
        receivedToolArgDelta.add(idx);
        yield { type: "tool_use_delta", index: idx, partialJson: String(data.delta ?? "") };
      } else if (type === "response.function_call_arguments.done") {
        const itemId = String(data.item_id ?? "");
        const idx = itemIdToIndex.get(itemId) ?? Number(data.output_index ?? 0);
        if (!receivedToolArgDelta.has(idx) && typeof data.arguments === "string" && data.arguments.length > 0) {
          receivedToolArgDelta.add(idx);
          yield { type: "tool_use_delta", index: idx, partialJson: data.arguments };
        }
      } else if (type === "response.output_item.done") {
        const item = data.item as Record<string, unknown> | undefined;
        const outputIndex = Number(data.output_index ?? 0);
        if (item?.type === "function_call") {
          sawToolCall = true;
          const itemId = String(item.id ?? `item_${outputIndex}`);
          if (!startedToolIndices.has(outputIndex)) {
            startedToolIndices.add(outputIndex);
            itemIdToIndex.set(itemId, outputIndex);
            yield {
              type: "tool_use_start",
              index: outputIndex,
              id: String(item.call_id ?? itemId),
              name: String(item.name ?? ""),
            };
          }
          if (
            !receivedToolArgDelta.has(outputIndex) &&
            typeof item.arguments === "string" &&
            item.arguments.length > 0
          ) {
            receivedToolArgDelta.add(outputIndex);
            yield { type: "tool_use_delta", index: outputIndex, partialJson: item.arguments };
          }
          yield { type: "tool_use_end", index: outputIndex };
        } else if (item?.type === "reasoning" && typeof item.encrypted_content === "string") {
          yield { type: "thinking_signature", encrypted: item.encrypted_content };
        }
      } else if (type === "response.completed") {
        const resp = data.response as Record<string, unknown> | undefined;
        const u = resp?.usage as Record<string, unknown> | undefined;
        if (u) {
          const details = u.input_tokens_details as Record<string, unknown> | undefined;
          const cached = Number(details?.cached_tokens ?? 0);
          const totalIn = Number(u.input_tokens ?? 0);
          yield {
            type: "usage",
            usage: {
              inputTokens: Math.max(0, totalIn - cached),
              outputTokens: Number(u.output_tokens ?? 0),
              cacheReadTokens: cached,
              cacheWriteTokens: 0,
            },
          };
        }
        yield { type: "stop", stopReason: sawToolCall ? "tool_use" : "end_turn" };
      } else if (type === "response.failed" || type === "error") {
        const errMsg = JSON.stringify(data.error ?? data.response ?? data);
        throw new ProviderError(
          `OpenAI Responses error: ${errMsg}`,
          isContextOverflowMessage(errMsg) ? "context_overflow" : "network"
        );
      }
    }
  }
}
