import type { Message, ToolDefinition, Usage } from "./types.js";

export interface ModelPricing {
  contextWindow: number;
  maxOutputTokens: number;
  /** USD per 1M tokens. */
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
}

export const MODEL_CATALOG: Record<string, ModelPricing> = {
  "claude-opus-4-6": {
    contextWindow: 200_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 15.0,
    outputPerMillion: 75.0,
    cacheReadPerMillion: 1.5,
    cacheWritePerMillion: 18.75,
  },
  "claude-sonnet-4-6": {
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  "claude-sonnet-4-5": {
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  "claude-3-7-sonnet": {
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
  "claude-haiku-4-5": {
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    inputPerMillion: 0.8,
    outputPerMillion: 4.0,
    cacheReadPerMillion: 0.08,
    cacheWritePerMillion: 1.0,
  },
  "claude-opus-4-5": {
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 15.0,
    outputPerMillion: 75.0,
    cacheReadPerMillion: 1.5,
    cacheWritePerMillion: 18.75,
  },
  "gpt-4.1": {
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 2.0,
    outputPerMillion: 8.0,
    cacheReadPerMillion: 0.5,
    cacheWritePerMillion: 2.0,
  },
  "gpt-4.1-mini": {
    contextWindow: 1_000_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 0.4,
    outputPerMillion: 1.6,
    cacheReadPerMillion: 0.1,
    cacheWritePerMillion: 0.4,
  },
  "gpt-6.1-sol": {
    contextWindow: 400_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 2.5,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.25,
    cacheWritePerMillion: 2.5,
  },
  "gpt-5.4": {
    contextWindow: 400_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 2.5,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.25,
    cacheWritePerMillion: 2.5,
  },
  "gpt-5.3-codex": {
    contextWindow: 400_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 1.75,
    outputPerMillion: 14.0,
    cacheReadPerMillion: 0.175,
    cacheWritePerMillion: 1.75,
  },
  "gpt-5": {
    contextWindow: 400_000,
    maxOutputTokens: 32_768,
    inputPerMillion: 1.25,
    outputPerMillion: 10.0,
    cacheReadPerMillion: 0.125,
    cacheWritePerMillion: 1.25,
  },
  "o4-mini": {
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 1.1,
    outputPerMillion: 4.4,
    cacheReadPerMillion: 0.275,
    cacheWritePerMillion: 1.1,
  },
  "deepseek-chat": {
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    inputPerMillion: 0.27,
    outputPerMillion: 1.1,
    cacheReadPerMillion: 0.07,
    cacheWritePerMillion: 0.27,
  },
  "deepseek-reasoner": {
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    inputPerMillion: 0.55,
    outputPerMillion: 2.19,
    cacheReadPerMillion: 0.14,
    cacheWritePerMillion: 0.55,
  },
  "gemini-2.5-pro": {
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    inputPerMillion: 1.25,
    outputPerMillion: 10.0,
    cacheReadPerMillion: 0.3125,
    cacheWritePerMillion: 1.25,
  },
  "gemini-2.5-flash": {
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    cacheReadPerMillion: 0.075,
    cacheWritePerMillion: 0.3,
  },
  "qwen-max": {
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    inputPerMillion: 0.4,
    outputPerMillion: 1.2,
    cacheReadPerMillion: 0.1,
    cacheWritePerMillion: 0.4,
  },
  "mock-model": {
    contextWindow: 32_000,
    maxOutputTokens: 4_096,
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
  },
};

const DEFAULT_PRICING: ModelPricing = {
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  inputPerMillion: 0,
  outputPerMillion: 0,
  cacheReadPerMillion: 0,
  cacheWritePerMillion: 0,
};

export function registerModelPricing(model: string, pricing: ModelPricing): void {
  MODEL_CATALOG[model.toLowerCase()] = pricing;
}

export function lookupPricing(model: string): ModelPricing {
  const normalized = model.toLowerCase();
  if (MODEL_CATALOG[normalized]) return MODEL_CATALOG[normalized];
  for (const [key, pricing] of Object.entries(MODEL_CATALOG)) {
    if (normalized.includes(key)) return pricing;
  }
  return DEFAULT_PRICING;
}

export function getContextWindow(model: string): number {
  return lookupPricing(model).contextWindow;
}

export function estimateCost(
  model: string,
  usage: Omit<Usage, "estimatedCostUsd">
): number {
  const p = lookupPricing(model);
  const usd =
    (usage.inputTokens * p.inputPerMillion +
      usage.outputTokens * p.outputPerMillion +
      usage.cacheReadTokens * p.cacheReadPerMillion +
      usage.cacheWriteTokens * p.cacheWritePerMillion) /
    1_000_000;
  return Number(usd.toFixed(8));
}

/**
 * CJK-aware lightweight token estimator (~1.3x char weight for CJK, ~0.27x for ASCII).
 * Intentionally slightly conservative to trigger compaction before hard API limits.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.3 + other * 0.27);
}

export function estimateMessagesTokens(
  system: string,
  messages: Message[],
  tools: ToolDefinition[] = []
): number {
  let total = estimateTokens(system) + 16;
  for (const t of tools) {
    total += estimateTokens(t.name) + estimateTokens(t.description) + estimateTokens(JSON.stringify(t.inputSchema)) + 12;
  }
  for (const msg of messages) {
    total += 6;
    for (const block of msg.content) {
      switch (block.type) {
        case "text":
          total += estimateTokens(block.text);
          break;
        case "image":
          total += 1000;
          break;
        case "thinking":
          total += estimateTokens(block.thinking);
          break;
        case "tool_use":
          total += estimateTokens(block.name) + estimateTokens(JSON.stringify(block.input)) + 12;
          break;
        case "tool_result":
          total += estimateTokens(block.content) + 8;
          break;
      }
    }
  }
  return total;
}
