import fs from "node:fs";
import path from "node:path";
import { getHanHome, type PermissionMode, type SandboxMode } from "@han-agent/core";
import type { McpServerConfig } from "@han-agent/mcp";
import type { ThemeName } from "@han-agent/tui";

export type ProviderKind = "anthropic" | "openai-responses" | "openai-compat" | "mock";

export interface HanConfig {
  provider: ProviderKind;
  model: string;
  apiKey?: string;
  baseURL?: string;
  httpHeaders?: Record<string, string>;
  auxProvider?: ProviderKind;
  auxModel?: string;
  auxApiKey?: string;
  auxBaseURL?: string;
  mode: PermissionMode;
  sandbox: SandboxMode;
  postEditCommand?: string;
  maxStepsPerTurn: number;
  mcpServers?: Record<string, McpServerConfig>;
  enableTeam: boolean;
  theme?: ThemeName;
  hanHome: string;
}

interface RawConfigFile {
  provider?: ProviderKind;
  model?: string;
  apiKey?: string;
  baseURL?: string;
  httpHeaders?: Record<string, string>;
  auxProvider?: ProviderKind;
  auxModel?: string;
  auxApiKey?: string;
  auxBaseURL?: string;
  mode?: PermissionMode;
  sandbox?: SandboxMode;
  postEditCommand?: string;
  maxStepsPerTurn?: number;
  mcpServers?: Record<string, McpServerConfig>;
  enableTeam?: boolean;
  theme?: ThemeName;
}

function readJsonSafe(filePath: string): RawConfigFile {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as RawConfigFile;
  } catch {
    return {};
  }
}

export function loadConfig(workspaceRoot: string, overrides?: Partial<HanConfig>): HanConfig {
  const hanHome = overrides?.hanHome ?? getHanHome();
  const globalCfg = readJsonSafe(path.join(hanHome, "config.json"));
  const projectCfg = readJsonSafe(path.join(workspaceRoot, ".han", "config.json"));

  const merged: RawConfigFile = { ...globalCfg, ...projectCfg };

  // Infer provider from environment if not explicitly set.
  let provider: ProviderKind =
    overrides?.provider ??
    (process.env.HAN_PROVIDER as ProviderKind | undefined) ??
    merged.provider ??
    (process.env.ANTHROPIC_API_KEY
      ? "anthropic"
      : process.env.OPENAI_API_KEY
        ? "openai-responses"
        : process.env.HAN_BASE_URL
          ? "openai-compat"
          : "anthropic");

  const defaultModel =
    provider === "anthropic"
      ? "claude-sonnet-4-5"
      : provider === "openai-responses"
        ? "gpt-4.1"
        : "deepseek-chat";

  const model = overrides?.model ?? process.env.HAN_MODEL ?? merged.model ?? defaultModel;

  const apiKey =
    overrides?.apiKey ??
    process.env.HAN_API_KEY ??
    (provider === "anthropic"
      ? process.env.ANTHROPIC_API_KEY
      : provider === "openai-responses"
        ? process.env.OPENAI_API_KEY
        : process.env.OPENAI_API_KEY ?? process.env.DEEPSEEK_API_KEY) ??
    merged.apiKey;

  const baseURL = overrides?.baseURL ?? process.env.HAN_BASE_URL ?? merged.baseURL;

  let envHeaders: Record<string, string> | undefined;
  if (process.env.HAN_HTTP_HEADERS) {
    try {
      const parsed = JSON.parse(process.env.HAN_HTTP_HEADERS) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        envHeaders = {};
        for (const [k, v] of Object.entries(parsed)) {
          envHeaders[k] = String(v);
        }
      }
    } catch {
      // Ignore malformed HAN_HTTP_HEADERS env var.
    }
  }
  const httpHeaders =
    overrides?.httpHeaders ??
    (merged.httpHeaders || envHeaders ? { ...(merged.httpHeaders ?? {}), ...(envHeaders ?? {}) } : undefined);

  const auxModel = overrides?.auxModel ?? process.env.HAN_AUX_MODEL ?? merged.auxModel;
  const auxProvider = overrides?.auxProvider ?? merged.auxProvider ?? provider;
  const auxApiKey = overrides?.auxApiKey ?? merged.auxApiKey ?? apiKey;
  const auxBaseURL = overrides?.auxBaseURL ?? merged.auxBaseURL ?? baseURL;

  const mode =
    overrides?.mode ??
    (process.env.HAN_MODE as PermissionMode | undefined) ??
    merged.mode ??
    "ask-on-write";

  const sandbox =
    overrides?.sandbox ??
    (process.env.HAN_SANDBOX as SandboxMode | undefined) ??
    merged.sandbox ??
    "off";

  return {
    provider,
    model,
    apiKey,
    baseURL,
    httpHeaders,
    auxProvider: auxModel ? auxProvider : undefined,
    auxModel,
    auxApiKey: auxModel ? auxApiKey : undefined,
    auxBaseURL: auxModel ? auxBaseURL : undefined,
    mode,
    sandbox,
    postEditCommand: overrides?.postEditCommand ?? merged.postEditCommand,
    maxStepsPerTurn: overrides?.maxStepsPerTurn ?? merged.maxStepsPerTurn ?? 24,
    mcpServers: overrides?.mcpServers ?? merged.mcpServers,
    enableTeam: overrides?.enableTeam ?? merged.enableTeam ?? true,
    theme: overrides?.theme ?? merged.theme ?? "dark",
    hanHome,
  };
}
