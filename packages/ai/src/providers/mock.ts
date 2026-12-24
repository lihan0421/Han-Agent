import type {
  ModelRequest,
  Provider,
  ProviderError,
  StopReason,
  StreamDelta,
  Usage,
} from "../types.js";

export type MockStep =
  | {
      type: "response";
      text?: string;
      thinking?: string;
      toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
      usage?: Partial<Usage>;
      stopReason?: StopReason;
      /** Chunk text into smaller streaming deltas. */
      chunkSize?: number;
    }
  | {
      type: "error";
      error: ProviderError;
    }
  | {
      type: "fn";
      handler: (req: ModelRequest, callIndex: number) => MockStep | Promise<MockStep>;
    };

/**
 * Deterministic scriptable mock provider for hermetic tests and `han --demo`.
 */
export class MockProvider implements Provider {
  readonly id: string;
  readonly requests: ModelRequest[] = [];
  private readonly steps: MockStep[];
  private cursor = 0;

  constructor(steps: MockStep[], id = "mock") {
    this.steps = [...steps];
    this.id = id;
  }

  enqueue(...steps: MockStep[]): void {
    this.steps.push(...steps);
  }

  async *stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamDelta> {
    this.requests.push(structuredClone(req));
    const callIdx = this.cursor;
    let step: MockStep = this.steps[this.cursor++] ?? {
      type: "response",
      text: "Done (mock default response).",
    };

    while (step.type === "fn") {
      step = await step.handler(req, callIdx);
    }

    if (step.type === "error") {
      throw step.error;
    }

    if (step.thinking) {
      yield { type: "thinking_delta", thinking: step.thinking };
    }
    if (step.text) {
      const size = step.chunkSize ?? Math.max(1, step.text.length);
      for (let i = 0; i < step.text.length; i += size) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        yield { type: "text_delta", text: step.text.slice(i, i + size) };
      }
    }
    if (step.toolCalls) {
      for (let i = 0; i < step.toolCalls.length; i++) {
        const tc = step.toolCalls[i]!;
        yield { type: "tool_use_start", index: i, id: tc.id, name: tc.name };
        yield { type: "tool_use_delta", index: i, partialJson: JSON.stringify(tc.input) };
        yield { type: "tool_use_end", index: i };
      }
    }
    const usage: Partial<Usage> = step.usage ?? {
      inputTokens: callIdx === 0 ? 1200 : 180,
      outputTokens: 90,
      cacheReadTokens: callIdx === 0 ? 0 : 1100,
      cacheWriteTokens: callIdx === 0 ? 1200 : 0,
    };
    yield { type: "usage", usage };
    const stopReason: StopReason =
      step.stopReason ?? (step.toolCalls && step.toolCalls.length > 0 ? "tool_use" : "end_turn");
    yield { type: "stop", stopReason };
  }
}
