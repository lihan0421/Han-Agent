import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AnthropicProvider,
  buildAnthropicPayload,
  buildOpenAICompatPayload,
  buildOpenAIResponsesPayload,
  collectStream,
  estimateCost,
  estimateTokens,
  MockProvider,
  ModelRouter,
  OpenAICompatProvider,
  OpenAIResponsesProvider,
  parseRetryAfterMs,
  parseSSE,
  ProviderError,
  resolveAnthropicMessagesUrl,
  resolveOpenAIResponsesUrl,
  withRetry,
} from "../dist/index.js";

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("@han-agent/ai", () => {
  it("parseSSE handles arbitrary chunk boundaries, CRLF, comments, and [DONE]", async () => {
    const stream = makeStream([
      ": keepalive\r\n",
      "event: msg\r\ndata: {\"a\":",
      "1}\r\n\r\ndata: [DONE]\r\n\r\ndata: ignored\r\n\r\n",
    ]);
    const events = [];
    for await (const ev of parseSSE(stream)) events.push(ev);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, "msg");
    assert.equal(events[0]?.data, '{"a":1}');
  });

  it("buildAnthropicPayload sets up to 4 cache_control breakpoints", () => {
    const payload = buildAnthropicPayload({
      model: "claude-sonnet-4-5",
      system: "Frozen system prompt",
      tools: [
        { name: "a", description: "a", inputSchema: { type: "object" } },
        { name: "b", description: "b", inputSchema: { type: "object" } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "reply 1" }] },
        { role: "user", content: [{ type: "text", text: "turn 2" }] },
        { role: "assistant", content: [{ type: "text", text: "reply 2" }] },
        { role: "user", content: [{ type: "text", text: "turn 3" }] },
      ],
      cacheBreakpoints: { system: true, tools: true, recentMessages: 2 },
    });

    const sys = payload.system as Array<Record<string, unknown>>;
    assert.deepEqual(sys[0]?.cache_control, { type: "ephemeral" });

    const tools = payload.tools as Array<Record<string, unknown>>;
    assert.equal(tools[0]?.cache_control, undefined);
    assert.deepEqual(tools[1]?.cache_control, { type: "ephemeral" });

    const msgs = payload.messages as Array<{ content: Array<Record<string, unknown>> }>;
    assert.deepEqual(msgs[3]?.content[0]?.cache_control, { type: "ephemeral" });
    assert.deepEqual(msgs[2]?.content[0]?.cache_control, { type: "ephemeral" });
    assert.equal(msgs[4]?.content[0]?.cache_control, undefined);
  });

  it("AnthropicProvider streams text, tool_use, and cache usage tokens", async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}\n\n',
    ];
    const provider = new AnthropicProvider({
      apiKey: "test",
      fetchImpl: async () =>
        new Response(makeStream(sse), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });

    const resp = await collectStream(
      "claude-sonnet-4-5",
      provider.stream({ model: "claude-sonnet-4-5", system: "s", messages: [] }),
      undefined,
      estimateCost
    );
    assert.equal(resp.stopReason, "tool_use");
    assert.equal(resp.usage.cacheReadTokens, 900);
    assert.equal(resp.usage.outputTokens, 42);
    assert.equal(resp.content[0]?.type, "text");
    assert.equal(resp.content[1]?.type, "tool_use");
    if (resp.content[1]?.type === "tool_use") {
      assert.deepEqual(resp.content[1].input, { path: "a.ts" });
    }
  });

  it("OpenAIResponsesProvider preserves encrypted reasoning items verbatim", async () => {
    const payload = buildOpenAIResponsesPayload({
      model: "o4-mini",
      system: "sys",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", encrypted: "ENC_BLOB_123" },
            { type: "text", text: "ok" },
          ],
        },
      ],
    });
    const input = payload.input as Array<Record<string, unknown>>;
    assert.equal(input[0]?.type, "reasoning");
    assert.equal(input[0]?.encrypted_content, "ENC_BLOB_123");

    const sse = [
      'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","encrypted_content":"ENC_NEXT"}}\n\n',
      'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":200,"output_tokens":10,"input_tokens_details":{"cached_tokens":150}}}}\n\n',
    ];
    const provider = new OpenAIResponsesProvider({
      apiKey: "test",
      fetchImpl: async () => new Response(makeStream(sse), { status: 200 }),
    });
    const resp = await collectStream("o4-mini", provider.stream({ model: "o4-mini", system: "s", messages: [] }));
    assert.equal(resp.usage.inputTokens, 50);
    assert.equal(resp.usage.cacheReadTokens, 150);
    assert.equal(resp.content[0]?.type, "thinking");
    if (resp.content[0]?.type === "thinking") assert.equal(resp.content[0].encrypted, "ENC_NEXT");
  });

  it("resolves /v1 proxy baseURLs without doubling, forwards extraHeaders, and handles done-only function_call args", async () => {
    assert.equal(resolveOpenAIResponsesUrl("https://api.openai.com"), "https://api.openai.com/v1/responses");
    assert.equal(resolveOpenAIResponsesUrl("https://proxy.example/v1"), "https://proxy.example/v1/responses");
    assert.equal(resolveOpenAIResponsesUrl("https://proxy.example/v1/"), "https://proxy.example/v1/responses");
    assert.equal(resolveOpenAIResponsesUrl("https://proxy.example/v1/responses"), "https://proxy.example/v1/responses");
    assert.equal(resolveAnthropicMessagesUrl("https://api.anthropic.com"), "https://api.anthropic.com/v1/messages");
    assert.equal(resolveAnthropicMessagesUrl("https://proxy.example/v1"), "https://proxy.example/v1/messages");
    assert.equal(resolveAnthropicMessagesUrl("https://proxy.example/v1/messages"), "https://proxy.example/v1/messages");

    const payload = buildOpenAIResponsesPayload({
      model: "gpt-test",
      system: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    assert.equal(payload.store, false);
    assert.equal(payload.max_output_tokens, undefined);
    assert.equal((payload.input as Array<Record<string, unknown>>)[0]?.type, "message");

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const sse = [
      'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"calc.js\\"}"}}\n\n',
      'data: {"type":"response.output_text.done","text":"Reading file"}\n\n',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":50,"output_tokens":12}}}\n\n',
    ];
    const provider = new OpenAIResponsesProvider({
      apiKey: "test-key",
      baseURL: "https://proxy.example/v1",
      extraHeaders: { "x-custom-header": "abc123" },
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(makeStream(sse), { status: 200 });
      },
    });
    const resp = await collectStream("gpt-test", provider.stream({ model: "gpt-test", system: "s", messages: [] }));
    assert.equal(capturedUrl, "https://proxy.example/v1/responses");
    assert.equal(capturedHeaders["x-custom-header"], "abc123");
    assert.equal(resp.stopReason, "tool_use");
    const toolBlock = resp.content.find((b) => b.type === "tool_use");
    assert.ok(toolBlock && toolBlock.type === "tool_use");
    assert.deepEqual(toolBlock.input, { path: "calc.js" });
    const textBlock = resp.content.find((b) => b.type === "text");
    assert.ok(textBlock && textBlock.type === "text" && textBlock.text === "Reading file");
  });

  it("OpenAICompatProvider reassembles streamed tool_calls and reasoning_content", async () => {
    const payload = buildOpenAICompatPayload({
      model: "deepseek-chat",
      system: "sys",
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "c1", content: "ok" }],
        },
      ],
    });
    assert.equal((payload.messages as Array<Record<string, unknown>>)[1]?.role, "tool");

    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"hmm "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"README.md\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_cache_hit_tokens":80}}\n\n',
      "data: [DONE]\n\n",
    ];
    const provider = new OpenAICompatProvider({
      baseURL: "https://example.local/v1",
      fetchImpl: async () => new Response(makeStream(sse), { status: 200 }),
    });
    const resp = await collectStream(
      "deepseek-chat",
      provider.stream({ model: "deepseek-chat", system: "s", messages: [] })
    );
    assert.equal(resp.stopReason, "tool_use");
    assert.equal(resp.usage.cacheReadTokens, 80);
    assert.equal(resp.content[0]?.type, "thinking");
    assert.equal(resp.content[1]?.type, "tool_use");
  });

  it("withRetry honors Retry-After and does not retry non-retryable errors", async () => {
    assert.equal(parseRetryAfterMs("2"), 2000);
    const delays: number[] = [];
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls === 1) {
          throw new ProviderError("rate limit", "rate_limit", { statusCode: 429, retryAfterMs: 123, retryable: true });
        }
        return "ok";
      },
      { sleep: async (ms) => void delays.push(ms) }
    );
    assert.equal(result, "ok");
    assert.equal(calls, 2);
    assert.equal(delays[0], 123);

    let overflowCalls = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            overflowCalls++;
            throw new ProviderError("too long", "context_overflow", { retryable: false });
          },
          { sleep: async () => {} }
        ),
      (err: unknown) => err instanceof ProviderError && err.code === "context_overflow"
    );
    assert.equal(overflowCalls, 1);
  });

  it("ModelRouter supports auxModel fallback and fallbackModels outage chain", async () => {
    const primary = new MockProvider([
      { type: "error", error: new ProviderError("503", "overloaded", { statusCode: 503 }) },
      { type: "error", error: new ProviderError("503", "overloaded", { statusCode: 503 }) },
    ]);
    const backup = new MockProvider([{ type: "response", text: "from backup" }], "backup");
    const router = new ModelRouter({
      main: { provider: primary, model: "mock-model" },
      fallbacks: [{ provider: backup, model: "mock-model" }],
      retry: { maxRetries: 1, sleep: async () => {} },
    });
    assert.equal(router.hasDedicatedAux, false);
    const res = await router.generate("aux", { system: "s", messages: [] });
    assert.equal(res.usedFallback, true);
    assert.equal(res.providerId, "backup");
    assert.ok(estimateTokens("你好世界hello") > 5);
  });

  it("serializes multimodal ImageBlock across Anthropic, OpenAI Responses, and OpenAI-Compat", () => {
    const req = {
      model: "gpt-6.1-sol",
      system: "s",
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "What is in this screenshot?" },
            { type: "image" as const, mediaType: "image/png" as const, dataBase64: "AAAA", label: "err.png" },
          ],
        },
      ],
    };
    const ant = buildAnthropicPayload(req);
    const antContent = (ant.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    assert.equal(antContent[1]?.type, "image");
    assert.deepEqual(antContent[1]?.source, { type: "base64", media_type: "image/png", data: "AAAA" });

    const oai = buildOpenAIResponsesPayload(req);
    const oaiInput = oai.input as Array<{ content: Array<Record<string, unknown>> }>;
    assert.equal(oaiInput[1]?.content[0]?.type, "input_image");
    assert.equal(oaiInput[1]?.content[0]?.image_url, "data:image/png;base64,AAAA");

    const compat = buildOpenAICompatPayload(req);
    const compatContent = (compat.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content;
    assert.equal(compatContent[1]?.type, "image_url");
    assert.deepEqual(compatContent[1]?.image_url, { url: "data:image/png;base64,AAAA" });
  });
});
