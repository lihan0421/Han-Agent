#!/usr/bin/env node
import { type PermissionMode, type SandboxMode } from "@han-agent/core";
import { MemoryStore } from "@han-agent/memory";
import { loadConfig, type HanConfig, type ProviderKind } from "./config.js";
import { runDoctor } from "./doctor.js";
import { runRpcServer } from "./rpc.js";
import { HanSession } from "./session.js";
import { runInteractiveTui } from "./tui/app.js";

const VERSION = "0.1.0";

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
  help: boolean;
  version: boolean;
  doctor: boolean;
  memoryReindex: boolean;
  resume?: string;
  model?: string;
  auxModel?: string;
  provider?: ProviderKind;
  mode?: PermissionMode;
  sandbox?: SandboxMode;
  cwd?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    json: false,
    rpc: false,
    demo: false,
    help: false,
    version: false,
    doctor: false,
    memoryReindex: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") out.help = true;
    else if (arg === "-v" || arg === "--version") out.version = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--rpc") out.rpc = true;
    else if (arg === "--demo") out.demo = true;
    else if (arg === "-p" || arg === "--print") out.prompt = argv[++i] ?? "";
    else if (arg === "--model") out.model = argv[++i];
    else if (arg === "--aux-model") out.auxModel = argv[++i];
    else if (arg === "--provider") out.provider = argv[++i] as ProviderKind;
    else if (arg === "--mode") out.mode = argv[++i] as PermissionMode;
    else if (arg === "--sandbox") out.sandbox = argv[++i] as SandboxMode;
    else if (arg === "--resume") out.resume = argv[++i];
    else if (arg === "--cwd") out.cwd = argv[++i];
    else if (arg === "doctor") out.doctor = true;
    else if (arg === "memory" && argv[i + 1] === "reindex") {
      out.memoryReindex = true;
      i++;
    } else if (!arg.startsWith("-") && out.prompt === undefined) {
      out.prompt = arg;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`Han-Agent (han) v${VERSION} — Lightweight personal coding agent

Usage:
  han                              Start interactive TUI
  han -p "<prompt>"                Run single turn (print mode)
  han --json -p "<prompt>"         Run single turn and emit NDJSON events
  han --rpc                        Start stdio JSON-RPC 2.0 server
  han --demo [--json]              Run zero-key offline demo in isolated temp workspace
  han doctor                       Check runtime, SQLite FTS5, git, rg & OS sandbox
  han memory reindex               Rebuild SQLite FTS5 index from JSONL session logs

Options:
  --provider <anthropic|openai-responses|openai-compat>
  --model <name>                   Main model name
  --aux-model <name>               Optional cheaper model for compaction & distillation
  --mode <read-only|ask-on-write|auto-workspace>
  --sandbox <off|auto|seatbelt|bwrap>
  --resume <session-id>            Resume a saved JSONL session
  --cwd <path>                     Workspace directory
  -v, --version                    Print version
  -h, --help                       Show this help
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
  if (args.mode) overrides.mode = args.mode;
  if (args.sandbox) overrides.sandbox = args.sandbox;

  const config = loadConfig(workspaceRoot, overrides);

  if (args.doctor) {
    const res = await runDoctor(config);
    for (const check of res.checks) {
      console.log(`${check.ok ? "✓" : "✗"} ${check.name.padEnd(14)} ${check.detail}`);
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (args.memoryReindex) {
    const store = new MemoryStore(config.hanHome);
    const stats = store.rebuildFromJsonl(config.hanHome);
    store.close();
    console.log(`Rebuilt FTS5 index: ${stats.sessions} session(s), ${stats.eventsIndexed} event(s) indexed.`);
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
      for await (const ev of session.agent.runTurn(prompt)) {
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
