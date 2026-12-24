import { estimateCost } from "./pricing.js";
import { withRetry, type RetryOptions } from "./retry.js";
import {
  collectStream,
  ProviderError,
  type ModelRequest,
  type ModelResponse,
  type Provider,
  type StreamDelta,
} from "./types.js";

export type ModelRole = "main" | "aux";

export interface ModelTarget {
  provider: Provider;
  model: string;
}

export interface ModelRouterConfig {
  main: ModelTarget;
  /** Optional cheaper/faster model for compaction, memory distillation, and curator. Falls back to main. */
  aux?: ModelTarget;
  /** Optional fallback targets tried when the primary target fails with retryable/outage errors. */
  fallbacks?: ModelTarget[];
  retry?: RetryOptions;
}

export interface GenerateResult extends ModelResponse {
  role: ModelRole;
  providerId: string;
  usedFallback: boolean;
}

export class ModelRouter {
  private readonly main: ModelTarget;
  private readonly aux: ModelTarget;
  private readonly fallbacks: ModelTarget[];
  private readonly retry: RetryOptions;

  constructor(config: ModelRouterConfig) {
    this.main = config.main;
    this.aux = config.aux ?? config.main;
    this.fallbacks = config.fallbacks ?? [];
    this.retry = config.retry ?? {};
  }

  targetFor(role: ModelRole): ModelTarget {
    return role === "aux" ? this.aux : this.main;
  }

  get hasDedicatedAux(): boolean {
    return this.aux !== this.main && (this.aux.model !== this.main.model || this.aux.provider !== this.main.provider);
  }

  async generate(
    role: ModelRole,
    req: Omit<ModelRequest, "model"> & { model?: string },
    opts?: {
      signal?: AbortSignal;
      onDelta?: (delta: StreamDelta) => void;
      onRetry?: RetryOptions["onRetry"];
    }
  ): Promise<GenerateResult> {
    const primary = this.targetFor(role);
    const candidates: ModelTarget[] = [
      req.model ? { provider: primary.provider, model: req.model } : primary,
      ...this.fallbacks,
    ];

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const target = candidates[i]!;
      const usedFallback = i > 0;
      const fullReq: ModelRequest = { ...req, model: target.model };
      try {
        const response = await withRetry(
          async () => {
            const stream = target.provider.stream(fullReq, opts?.signal);
            return await collectStream(target.model, stream, opts?.onDelta, estimateCost);
          },
          {
            ...this.retry,
            signal: opts?.signal,
            onRetry: opts?.onRetry ?? this.retry.onRetry,
          }
        );
        return {
          ...response,
          role,
          providerId: target.provider.id,
          usedFallback,
        };
      } catch (err) {
        lastError = err;
        // Never silently fall back on user abort, auth failure, bad_request, or context_overflow.
        if (
          err instanceof ProviderError &&
          (err.code === "aborted" || err.code === "context_overflow" || err.code === "auth" || err.code === "bad_request")
        ) {
          throw err;
        }
        if (i === candidates.length - 1) throw err;
      }
    }
    throw lastError;
  }
}
