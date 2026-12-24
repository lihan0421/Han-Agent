# Han-Agent (`han`) v0.3.0

Lightweight, production-grade personal coding agent with **zero external runtime dependencies**, a **strict 8-package single-direction DAG**, **differential ANSI TUI**, **reproducible 8-task benchmark suite**, **multimodal images**, **concurrent read-only tool execution**, **transparent cache-safe personal memory**, **deferred MCP tool discovery**, and **scoped subagent orchestration**.

## Architecture (8-Package Strict DAG)

```text
@han-agent/ai       (0 internal deps — Anthropic / OpenAI Responses / OpenAI-Compat / Images / ModelRouter)
@han-agent/tui      (0 internal deps — DiffScreen, Themes, Markdown, Fuzzy Picker, Multiline LineEditor)
    ↓
@han-agent/core     (ai — JSONL event log, AsyncEventQueue streaming, concurrent readOnly batching,
                     two-stage compaction, LoopGuard, surgical edits, FileLedger, policy & OS sandbox)
    ├── @han-agent/memory  (ai, core — node:sqlite FTS5, USER/AGENTS/CLAUDE/MEMORY, SKILL.md & Curator)
    ├── @han-agent/mcp     (core — zero-dep MCP stdio client with cache-safe 2-tool deferred discovery)
    ├── @han-agent/team    (ai, core — isolated subagents, parallel_research & bounded review loop)
    └── @han-agent/bench   (ai, core, memory — 8-task reproducible Pass@1 coding benchmark)
            ↓
@han-agent/cli      (TUI, -p, --json, --rpc, --image, init, bench, doctor, sessions, memory, skills)
```

Enforced on every CI run by `npm run check:deps` — **0 external runtime dependencies**.

## Key Production Capabilities

- **Standalone `@han-agent/tui`**: Differential ANSI `DiffScreen` renderer, `dark`/`light`/`mono` themes, Markdown & diff coloring, pure testable `EditorState` multiline line editor with cursor navigation, persistent history (`~/.han/history`), and fuzzy `Tab` completion for `/` commands and `@file` paths.
- **Standalone `@han-agent/bench`**: 8 deterministic, self-grading coding tasks (`ts-multi-hunk`, `cross-file-rename`, `async-cache-bug`, `csv-edge-parser`, `multi-file-search-fix`, `write-and-verify`, `cross-session-memory`, `read-only-audit`) reporting `Pass@1`, tool counts, cache hit rate, latency, and USD cost.
- **Multimodal & Concurrent Core**: `--image <path>` attachment across all 3 providers, contiguous `readOnly` tool batching (`read_file`, `search_files`, `find_files`, `session_search`, `skill_read`, `mcp_search_tools`) via `Promise.all` with deterministic result ordering, and warning-free TypeScript syntax diagnostics.
- **Cache-Safe Personal Memory**: Byte-locked `FrozenPrefix` SHA-256, native 4-breakpoint Anthropic `cache_control`, OpenAI Responses `prompt_cache_key`, deferred `memory_write`, SQLite FTS5 cross-session recall (`p95 < 50ms` on 1,000 events), `AGENTS.md`/`CLAUDE.md` read-only interop, secret/injection screening, `SKILL.md` progressive disclosure, `auxModel` distillation, and scheduled Curator soft-archiving.
- **Layered Safety**: Hard-guards (`.env*`, `.git/hooks/**`, `~/.ssh/**`, `~/.aws/**`, symlink-resolved workspace escapes), declarative `execpolicy`, session-scoped `[y/a/n]` approvals (never bypassing hard-guards or `deny`), and pluggable OS sandboxes (macOS `Seatbelt`, Linux `bwrap`).

## Live Benchmark Scorecard (`gpt-6.1-sol`)

| Task | Result | Tools | Cache Hit | Cost | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `ts-multi-hunk` | PASS | 4 | 69.7% | $0.01082 | 2-hunk TS fix + quiet `stripTypeScriptTypes` |
| `cross-file-rename` | PASS | 11 | 84.9% | $0.02196 | Renamed across 3 files |
| `async-cache-bug` | PASS | 8 | 85.7% | $0.01529 | Fixed TTL expiration & eviction |
| `csv-edge-parser` | PASS | 8 | 67.4% | $0.02377 | Quoted commas & doubled quotes |
| `multi-file-search-fix` | PASS | 15 | 84.9% | $0.02178 | Located off-by-one across 5 files |
| `write-and-verify` | PASS | 4 | 75.8% | $0.01163 | Implemented `compareSemver` |
| `cross-session-memory` | PASS* | 5 | 60.7% | $0.01362 | Fixed FTS5 `[greet]` bracket marker caught by initial 7/8 run; re-verified 1/1 |
| `read-only-audit` | PASS | 1 | 47.3% | $0.00436 | Zero disk writes + exact line diagnosis |

- **Initial full run**: 7/8 (87.5%), Avg Cache Hit **70.3%**, Total Cost **$0.12588** — caught & fixed the FTS5 snippet highlight-bracket bug (`src/[greet].js` → `src/greet.js`), re-verified `cross-session-memory` **PASS (1/1)**!
- **Self-hosting read-only audit** on Han-Agent's own repo: fired 3 concurrent `read_file` calls and accurately verified the 8-package zero-dep DAG (`$0.01638`).

## Quick Start

Requires **Node.js `>= 22.13.0`**.

```bash
npm install
npm run check:deps
npm run build
npm test

# Zero-key offline demo & mock benchmark
node packages/cli/dist/bin.js --demo
node packages/cli/dist/bin.js bench --mock

# Initialize ~/.han/config.json (0600 permissions)
node packages/cli/dist/bin.js init --provider openai-responses --model gpt-6.1-sol --base-url https://api.openai.com/v1

# Attach screenshot/image to prompt
node packages/cli/dist/bin.js --image error.png -p "Diagnose this error screenshot"

# Run live benchmark & save Markdown scorecard
node packages/cli/dist/bin.js bench --provider openai-responses --model gpt-6.1-sol --out bench-report.md

# Pack self-contained single-tarball release
npm run pack:release
```

## Slash Commands

`/help` `/inspect` `/cost` `/plan` `/compact` `/fork` `/diff` `/memory [show|search|reindex|distill]` `/skills [list|show|archive|restore|curate]` `/undo` `/mode` `/theme <dark|light|mono>` `/sandbox` `/resume` `/clear` `/exit`

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for full engineering details.
