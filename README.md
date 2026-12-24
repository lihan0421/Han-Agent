# Han-Agent (`han`) v0.2.0

Lightweight, production-grade personal coding agent with **zero external runtime dependencies**, a **strict 6-package single-direction DAG**, **transparent cache-safe personal memory**, **deferred MCP tool discovery**, and **scoped subagent orchestration**.

## Architecture (6-Package Strict DAG)

```text
@han-agent/ai       (0 internal deps — Anthropic / OpenAI Responses / OpenAI-Compat / ModelRouter)
    ↓
@han-agent/core     (ai — Event-sourced JSONL, real-time streaming, compaction, loop guard, surgical edits, policy & OS sandbox)
    ├── @han-agent/memory  (ai, core — node:sqlite FTS5, USER/AGENTS/CLAUDE/MEMORY, SKILL.md & Curator)
    ├── @han-agent/mcp     (core — zero-dep MCP stdio client with cache-safe 2-tool deferred discovery)
    └── @han-agent/team    (ai, core — isolated subagents, parallel_research & bounded review loop)
            ↓
@han-agent/cli      (TUI w/ live steering & Markdown, -p, --json, --rpc, init, doctor, sessions, memory, skills)
```

Enforced on every CI run by `npm run check:deps` — **0 external runtime dependencies**.

## Key Production Capabilities

- **Cache-Safe Prompt Engineering**: Byte-locked `FrozenPrefix` SHA-256, native 4-breakpoint Anthropic `cache_control`, OpenAI Responses `prompt_cache_key` + encrypted reasoning passthrough, and deferred `memory_write`.
- **Real-Time Streaming & Steering**: Push-pull `AsyncEventQueue` yields SSE tokens immediately without buffering; concurrent TUI readline lets you type mid-run steering while tools execute.
- **Surgical Edits & Safety**: `find_files`, binary-safe `read_file`, atomic multi-hunk `patch_file` (3-tier anchor match + `.js`/`.ts`/`.py`/`.json` syntax diagnostics + `/undo`), `FileLedger` staleness guard, `LoopGuard` (3× identical & `A,B,A,B` cycle halt), spill-to-file logs, session-scoped `[y/a/n]` approvals (never bypassing hard-guards or `execpolicy` deny rules), and pluggable OS sandboxes (macOS `Seatbelt`, Linux `bwrap`).
- **Transparent Personal Memory**: `node:sqlite` WAL + FTS5 recall (`p95 < 50ms` on 1,000+ events), human-editable `USER.md` & `.han/MEMORY.md`, read-only `AGENTS.md` / `CLAUDE.md` interop, secret & prompt-injection screener, `SKILL.md` progressive loading, `auxModel` session distillation, and scheduled Curator soft-archiving to `.archive/`.
- **Cache-Safe MCP & Team Plugins**: `@han-agent/mcp` exposes only `mcp_search_tools` + `mcp_call_tool` regardless of how many MCP tools exist; `@han-agent/team` provides `delegate_task` (default `read-only`), `parallel_research`, and `runReviewLoop`.

## Quick Start

Requires **Node.js `>= 22.13.0`**.

```bash
npm install
npm run check:deps
npm run build
npm test

# Zero-key offline demo
node packages/cli/dist/bin.js --demo

# Initialize ~/.han/config.json (0600 permissions)
node packages/cli/dist/bin.js init --provider openai-responses --model gpt-6.1-sol --base-url https://api.openai.com/v1

# Health check, sessions, FTS5 search & skills
node packages/cli/dist/bin.js doctor
node packages/cli/dist/bin.js sessions
node packages/cli/dist/bin.js memory search "hydration"
node packages/cli/dist/bin.js skills curate

# Pack self-contained single-tarball release
npm run pack:release
```

## Slash Commands

`/help` `/inspect` `/cost` `/plan` `/compact` `/fork` `/diff` `/memory [show|search|reindex|distill]` `/skills [list|show|archive|restore|curate]` `/undo` `/mode` `/sandbox` `/resume` `/clear` `/exit`

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for full engineering details.
