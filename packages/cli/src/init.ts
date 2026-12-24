import fs from "node:fs";
import path from "node:path";
import { getHanHome, type PermissionMode, type SandboxMode } from "@han-agent/core";
import type { ProviderKind } from "./config.js";

export interface InitOptions {
  hanHome?: string;
  provider?: ProviderKind;
  model?: string;
  baseURL?: string;
  auxModel?: string;
  mode?: PermissionMode;
  sandbox?: SandboxMode;
  apiKey?: string;
}

export interface InitResult {
  configPath: string;
  created: boolean;
  configSummary: Record<string, string>;
}

/**
 * Create or update `<hanHome>/config.json` with restrictive `0o600` permissions.
 * Never logs or echoes any API key value.
 */
export function runInit(opts: InitOptions = {}): InitResult {
  const hanHome = opts.hanHome ?? getHanHome();
  fs.mkdirSync(hanHome, { recursive: true });
  const configPath = path.join(hanHome, "config.json");
  const created = !fs.existsSync(configPath);

  let existing: Record<string, unknown> = {};
  if (!created) {
    try {
      existing = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }

  const next: Record<string, unknown> = { ...existing };
  if (opts.provider) next.provider = opts.provider;
  else if (!next.provider) next.provider = "anthropic";

  if (opts.model) next.model = opts.model;
  else if (!next.model) {
    next.model =
      next.provider === "openai-responses"
        ? "gpt-6.1-sol"
        : next.provider === "openai-compat"
          ? "deepseek-chat"
          : "claude-sonnet-4-6";
  }

  if (opts.baseURL !== undefined) next.baseURL = opts.baseURL;
  if (opts.auxModel !== undefined) next.auxModel = opts.auxModel;
  if (opts.mode) next.mode = opts.mode;
  else if (!next.mode) next.mode = "ask-on-write";
  if (opts.sandbox) next.sandbox = opts.sandbox;
  else if (!next.sandbox) next.sandbox = "off";
  if (opts.apiKey !== undefined) next.apiKey = opts.apiKey;

  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // ignore on platforms without chmod semantics
  }

  const configSummary: Record<string, string> = {};
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) continue;
    if (k.toLowerCase().includes("key") || k.toLowerCase().includes("token")) {
      configSummary[k] = "(set)";
    } else if (typeof v === "object") {
      configSummary[k] = JSON.stringify(v);
    } else {
      configSummary[k] = String(v);
    }
  }
  return { configPath, created, configSummary };
}
