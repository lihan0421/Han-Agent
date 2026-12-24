#!/usr/bin/env node
import fs from "node:fs";
import {
  AnthropicProvider,
  ModelRouter,
  OpenAICompatProvider,
  OpenAIResponsesProvider,
  type ImageBlock,
} from "@han-agent/ai";
import { formatBenchmarkMarkdown, runBenchmark } from "@han-agent/bench";
import {
  getSessionFilePath,
  listSessionIds,
  loadImageAttachment,
  SessionLog,
  type PermissionMode,
  type SandboxMode,
} from "@han-agent/core";
import { listArchivedSkills, MemoryStore, restoreSkill, runCuratorPass, scanSkills } from "@han-agent/memory";
import { loadConfig, type HanConfig, type ProviderKind } from "./config.js";
import { runDoctor } from "./doctor.js";
import { runInit } from "./init.js";
import { runRpcServer } from "./rpc.js";
import { HanSession } from "./session.js";
import { runInteractiveTui } from "./tui/app.js";

const VERSION = "0.3.0";

function checkNodeVersion(): void {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(
      `Han-Agent requires Node.js >= 22.13.0 (built-in node:sqlite FTS5). Current: v${process.versions.node}`
    );
    process.exit(1);
  }
}

interface ParsedArgs {
  prompt?: string;
  json: boolean;
  rpc: boolean;
  demo: boolean;
  mock: boolean;
  help: boolean;
  version: boolean;
  subcommand?: "doctor" | "init" | "sessions" | "memory-reindex" | "memory-search" | "skills" | "bench";
  subArg?: string;
  images: string[];
  tasks?: string[];
  outFile?: string;
  resume?: string;
  model?: string;
  auxModel?: string;
  baseURL?: string;
  provider?: ProviderKind;
  mode?: PermissionMode;
  sandbox?: SandboxMode;
  noTeam: boolean;
  noMcp: boolean;
  cwd?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    json: false,
    rpc: false,
    demo: false,
    mock: false,
    help: false,
    version: false,
    noTeam: false,
    noMcp: false,
    images: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") out.help = true;
    else if (arg === "-v" || arg === "--version") out.version = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--rpc") out.rpc = true;
    else if (arg === "--demo") out.demo = true;
    else if (arg === "--mock") out.mock = true;
    else if (arg === "--image") {
      const p = argv[++i];
      if (p) out.images.push(p);
    } else if (arg === "--tasks") {
      const t = argv[++i];
      if (t) out.tasks = t.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--out") out.outFile = argv[++i];
    else if (arg === "-p" || arg === "--print") out.prompt = argv[++i] ?? "";
    else if (arg === "--model") out.model = argv[++i];
    else if (arg === "--aux-model") out.auxModel = argv[++i];
    else if (arg === "--base-url") out.baseURL = argv[++i];
    else if (arg === "--provider") out.provider = argv[++i] as ProviderKind;
    else if (arg === "--mode") out.mode = argv[++i] as PermissionMode;
    else if (arg === "--sandbox") out.sandbox = argv[++i] as SandboxMode;
    else if (arg === "--no-team") out.noTeam = true;
    else if (arg === "--no-mcp") out.noMcp = true;
    else if (arg === "--resume") out.resume = argv[++i];
    else if (arg === "--cwd") out.cwd = argv[++i];
    else if (!out.subcommand && arg === "doctor") out.subcommand = "doctor";
    else if (!out.subcommand && arg === "init") out.subcommand = "init";
    else if (!out.subcommand && arg === "bench") out.subcommand = "bench";
    else if (!out.subcommand && arg === "sessions") out.subcommand = "sessions";
    else if (!out.subcommand && arg === "memory" && argv[i + 1] === "reindex") {
      out.subcommand = "memory-reindex";
      i++;
    } else if (!out.subcommand && arg === "memory" && argv[i + 1] === "search") {
      out.subcommand = "memory-search";
      out.subArg = argv.slice(i + 2).join(" ");
      break;
    } else if (!out.subcommand && arg === "skills") {
      out.subcommand = "skills";
      out.subArg = argv.slice(i + 1).join(" ");
      break;
    } else if (!arg.startsWith("-") && out.prompt === undefined) {
      out.prompt = arg;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`Han-Agent (han) v${VERSION} — Lightweight personal coding agent

Usage:
  han                                  Start interactive TUI
  han -p "<prompt>"                    Run single turn (print mode)
  han --json -p "<prompt>"             Run single turn and emit NDJSON events
  han --rpc                            Start stdio JSON-RPC 2.0 server
  han --demo [--json]                  Run zero-key offline demo in isolated temp workspace
  han init [options]                   Initialize ~/.han/config.json (0600 permissions)
  han bench [--mock] [--tasks a,b]     Run 8-task coding benchmark (Pass@1, cache, cost)
  han doctor                           Check runtime, SQLite FTS5, git, rg & OS sandbox
  han sessions                         List recent saved JSONL sessions
  han memory search "<query>"          Search past sessions via SQLite FTS5
  han memory reindex                   Rebuild SQLite FTS5 index from JSONL session logs
  han skills [list|curate|restore <n>] Manage reusable SKILL.md entries

Options:
  --provider <anthropic|openai-responses|openai-compat>
  --model <name>                       Main model name
  --aux-model <name>                   Optional cheaper model for compaction & distillation
  --base-url <url>                     Custom API base URL
  --mode <read-only|ask-on-write|auto-workspace>
  --sandbox <off|auto|seatbelt|bwrap>
  --image <path>                       Attach image file to prompt (repeatable)
  --out <file>                         Write benchmark report (Markdown/JSON) to file
  --no-team                            Disable subagent delegation tools
  --no-mcp                             Disable MCP servers
  --resume <session-id>                Resume a saved JSONL session
  --cwd <path>                         Workspace directory
  -v, --version                        Print version
  -h, --help                           Show this help
`);
}

async function main(): Promise<void> {
  checkNodeVersion();
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(VERSION);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }

  const workspaceRoot = args.cwd ?? process.cwd();
  const overrides: Partial<HanConfig> = {};
  if (args.provider) overrides.provider = args.provider;
  if (args.model) overrides.model = args.model;
  if (args.auxModel) overrides.auxModel = args.auxModel;
  if (args.baseURL) overrides.baseURL = args.baseURL;
  if (args.mode) overrides.mode = args.mode;
  if (args.sandbox) overrides.sandbox = args.sandbox;
  if (args.noTeam) overrides.enableTeam = false;
  if (args.noMcp) overrides.mcpServers = {};

  const config = loadConfig(workspaceRoot, overrides);

  if (args.subcommand === "bench") {
    const routerFactory = () => {
      const mk = () => {
        if (config.provider === "anthropic") {
          if (!config.apiKey) throw new Error("Missing ANTHROPIC_API_KEY (or pass --mock)");
          return new AnthropicProvider({ apiKey: config.apiKey, baseURL: config.baseURL, extraHeaders: config.httpHeaders });
        }
        if (config.provider === "openai-responses") {
          if (!config.apiKey) throw new Error("Missing OPENAI_API_KEY (or pass --mock)");
          return new OpenAIResponsesProvider({ apiKey: config.apiKey, baseURL: config.baseURL, extraHeaders: config.httpHeaders });
        }
        if (!config.baseURL) throw new Error("Missing HAN_BASE_URL for openai-compat (or pass --mock)");
        return new OpenAICompatProvider({ apiKey: config.apiKey, baseURL: config.baseURL, extraHeaders: config.httpHeaders });
      };
      return new ModelRouter({ main: { provider: mk(), model: config.model } });
    };

    const report = await runBenchmark({
      taskIds: args.tasks,
      model: args.mock ? "mock-model" : config.model,
      mock: args.mock,
      routerFactory: args.mock ? undefined : routerFactory,
      onTaskEnd: args.json
        ? undefined
        : (r) => {
            console.log(
              `${r.passed ? "✓" : "✗"} ${r.id.padEnd(22)} tools=${r.toolCalls} cache=${r.cacheHitPct}% $${r.costUsd.toFixed(5)} (${(r.durationMs / 1000).toFixed(1)}s) — ${r.detail}`
            );
          },
    });
    const rendered = args.json ? JSON.stringify(report, null, 2) : formatBenchmarkMarkdown(report);
    if (args.outFile) fs.writeFileSync(args.outFile, `${rendered}\n`, "utf8");
    if (args.json) {
      console.log(rendered);
    } else {
      console.log(`\n${rendered}`);
    }
    process.exitCode = report.passed === report.total ? 0 : 1;
    return;
  }

  if (args.subcommand === "init") {
    const res = runInit({
      hanHome: config.hanHome,
      provider: args.provider,
      model: args.model,
      baseURL: args.baseURL,
      auxModel: args.auxModel,
      mode: args.mode,
      sandbox: args.sandbox,
    });
    console.log(`${res.created ? "Created" : "Updated"} ${res.configPath} (0600)`);
    for (const [k, v] of Object.entries(res.configSummary)) {
      console.log(`  ${k}: ${v}`);
    }
    return;
  }

  if (args.subcommand === "doctor") {
    const res = await runDoctor(config);
    for (const check of res.checks) {
      console.log(`${check.ok ? "✓" : "✗"} ${check.name.padEnd(14)} ${check.detail}`);
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (args.subcommand === "sessions") {
    const ids = listSessionIds(config.hanHome).slice(0, 20);
    if (ids.length === 0) {
      console.log("No saved sessions.");
      return;
    }
    for (const id of ids) {
      const events = SessionLog.readFile(getSessionFilePath(id, config.hanHome));
      const turns = events.filter((e) => e.type === "user_msg").length;
      const firstGoal = events.find((e) => e.type === "user_msg");
      const preview =
        firstGoal && firstGoal.type === "user_msg" ? firstGoal.text.replace(/\s+/g, " ").slice(0, 60) : "";
      console.log(`- ${id} (turns=${turns}) ${preview}`);
    }
    return;
  }

  if (args.subcommand === "memory-reindex") {
    const store = new MemoryStore(config.hanHome);
    const stats = store.rebuildFromJsonl(config.hanHome);
    store.close();
    console.log(`Rebuilt FTS5 index: ${stats.sessions} session(s), ${stats.eventsIndexed} event(s) indexed.`);
    return;
  }

  if (args.subcommand === "memory-search") {
    const query = (args.subArg ?? "").trim();
    if (!query) {
      console.error('Usage: han memory search "<query>"');
      process.exitCode = 1;
      return;
    }
    const store = new MemoryStore(config.hanHome);
    const hits = store.search(query, { workspaceRoot, limit: 10 });
    store.close();
    if (hits.length === 0) {
      console.log(`No matches for "${query}".`);
      return;
    }
    for (const h of hits) {
      console.log(`- [${h.ts.slice(0, 10)} | ${h.sessionId} | ${h.eventType}] ${h.snippet}`);
    }
    return;
  }

  if (args.subcommand === "skills") {
    const parts = (args.subArg ?? "").trim().split(/\s+/).filter(Boolean);
    const action = parts[0] ?? "list";
    const name = parts.slice(1).join(" ");
    if (action === "curate") {
      const store = new MemoryStore(config.hanHome);
      const res = runCuratorPass({ store, workspaceRoot, hanHome: config.hanHome });
      store.close();
      console.log(`Curator checked ${res.checkedCount} skill(s); archived ${res.archived.length}.`);
      for (const a of res.archived) console.log(`  - archived ${a.name} [${a.scope}] -> ${a.archivePath}`);
      return;
    }
    if (action === "restore") {
      if (!name) {
        console.error("Usage: han skills restore <name>");
        process.exitCode = 1;
        return;
      }
      const p = restoreSkill(name, "project", workspaceRoot, config.hanHome);
      if (p.restored) {
        console.log(p.reason);
        return;
      }
      const g = restoreSkill(name, "global", workspaceRoot, config.hanHome);
      console.log(g.reason);
      process.exitCode = g.restored ? 0 : 1;
      return;
    }
    const active = scanSkills(workspaceRoot, config.hanHome);
    const archived = listArchivedSkills(workspaceRoot, config.hanHome);
    console.log("Active skills:");
    if (active.length === 0) console.log("  (none)");
    else for (const s of active) console.log(`  - ${s.name} [${s.scope}]: ${s.description}`);
    if (archived.length > 0) {
      console.log("Archived (.archive/):");
      for (const s of archived) console.log(`  - ${s.name} [${s.scope}]`);
    }
    return;
  }

  const session = args.demo
    ? await HanSession.createDemo(config)
    : await HanSession.create({
        workspaceRoot,
        config,
        resumeSessionId: args.resume,
      });

  try {
    if (args.rpc) {
      await runRpcServer(session);
      return;
    }

    if (args.demo || args.prompt !== undefined) {
      const prompt = args.prompt ?? "Fix the bugs in math.js and save a project note.";
      const attachedImages: ImageBlock[] = args.images.map((p) => loadImageAttachment(p, workspaceRoot));
      for await (const ev of session.agent.runTurn(prompt, { images: attachedImages })) {
        if (args.json) {
          process.stdout.write(`${JSON.stringify(ev)}\n`);
        } else {
          if (ev.type === "text_delta") process.stdout.write(ev.text);
          else if (ev.type === "tool_start") console.log(`\n→ ${ev.name}`);
          else if (ev.type === "tool_end") console.log(`  ${ev.isError ? "✗" : "✓"} ${(ev.content.split("\n")[0] ?? "").slice(0, 120)}`);
          else if (ev.type === "error") {
            console.error(`\nERROR: ${ev.message}`);
            process.exitCode = 1;
          } else if (ev.type === "turn_end") {
            const totalIn =
              ev.totalUsage.inputTokens + ev.totalUsage.cacheReadTokens + ev.totalUsage.cacheWriteTokens;
            const hitPct = totalIn > 0 ? ((ev.totalUsage.cacheReadTokens / totalIn) * 100).toFixed(1) : "0.0";
            console.log(`\n[done | cache hit=${hitPct}% | cost=$${ev.totalUsage.estimatedCostUsd.toFixed(5)}]`);
          }
        }
      }
      await session.agent.endSession(args.demo ? "demo_complete" : "print_complete");
      return;
    }

    await runInteractiveTui(session);
  } finally {
    await session.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
