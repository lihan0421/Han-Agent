# Han-Agent Architecture (v0.3.0)

## 1. Strict 8-Package Single-Direction DAG

Enforced automatically by `node scripts/check-deps.mjs` (0 external runtime dependencies):

| Package | Internal Workspace Deps | Responsibility |
| :--- | :--- | :--- |
| `@han-agent/ai` | `[]` | Vendor-neutral messages + `ImageBlock`, SSE parser, Anthropic/OpenAI Responses/Compat adapters, `prompt_cache_key`, retry, pricing catalog & `ModelRouter` |
| `@han-agent/tui` | `[]` | Zero-dep `DiffScreen` differential ANSI renderer, `dark`/`light`/`mono` themes, Markdown & diff coloring, fuzzy `/` + `@file` picker, and testable `EditorState` / `LineEditor` |
| `@han-agent/core` | `ai` | Append-only JSONL `SessionLog`, `foldEvents()`, `AsyncEventQueue` real-time streaming, concurrent `readOnly` tool batching, `loadImageAttachment`, `FrozenPrefix`, two-stage compaction, `LoopGuard`, surgical edits, `PermissionGate`, and `Executor` (`local` / `seatbelt` / `bwrap`) |
| `@han-agent/memory` | `ai`, `core` | `node:sqlite` WAL + FTS5 recall (plain unbracketed snippets), secret/injection screener, `USER.md`/`AGENTS.md`/`CLAUDE.md`/`.han/MEMORY.md` snapshots, `SKILL.md` progressive loading, `auxModel` distillation & scheduled Curator |
| `@han-agent/mcp` | `core` | Zero-dep MCP stdio JSON-RPC 2.0 client exposing 2 constant-schema deferred tools (`mcp_search_tools`, `mcp_call_tool`) |
| `@han-agent/team` | `ai`, `core` | Isolated `runSubagent()` (default `read-only`), `parallel_research` fan-out (max 4), and bounded coder→reviewer `runReviewLoop()` |
| `@han-agent/bench` | `ai`, `core`, `memory` | 8-task self-grading coding benchmark suite (`Pass@1`, cache hit rate, latency, USD cost, Markdown/JSON reports) |
| `@han-agent/cli` | `ai`, `tui`, `core`, `memory`, `mcp`, `team`, `bench` | Interactive TUI, `-p`, `--json`, `--rpc`, `--image`, `init`, `bench`, `doctor`, `sessions`, `memory`, `skills` |

## 2. Cache-Safe Engineering

- `FrozenPrefix` is computed once per session from base prompt + sorted tool schemas + static memory/skill snapshots.
- Dynamic context (`date`, `cwd`) attaches only to `<runtime_context>` inside user turns.
- OpenAI Responses requests attach `prompt_cache_key = "<sessionId>:<prefixHash12>"`.
- `memory_write` is deferred until the next session.
- MCP tool discovery never mutates the active tool schema list.

## 3. Concurrency, Reliability & Security Guarantees

- **Real-time streaming**: `AsyncEventQueue` yields SSE deltas as frames arrive.
- **Read-only concurrency**: Contiguous batches of `readOnly: true` tools execute concurrently via `Promise.all` while emitting events and results in original deterministic order; mutating/exec tools run strictly sequentially.
- **Quiet TS diagnostics**: Inline `.ts`/`.mts` syntax checks use `node:module`'s `stripTypeScriptTypes()` with filtered `ExperimentalWarning` emission.
- **Compaction safety**: Normal compaction no-ops if `splitIdx === 0`; emergency `context_overflow` rescue tightens `keepRecentMessages=2` to recover gracefully while never breaking tool pairs.
- **Layered policy**: Layer 1 hard-guards (`.env*`, `.git/hooks/**`, `~/.ssh/**`, `~/.aws/**`, symlink-resolved workspace escapes) and Layer 2 `execpolicy` `deny` rules **cannot** be overridden by session approvals (`allow-session`).
- **Clean subagent isolation**: `read-only` parents cannot spawn `auto-workspace` children via `delegate_task`.

## 4. Packaging & Distribution

`npm run pack:release` copies all 8 compiled packages into `vendor/`, rewrites internal `@han-agent/*` imports to relative ESM paths, packs `dist-release/han-agent-0.3.0.tgz`, and smoke-verifies `han --version`, `han doctor`, and `han bench --mock` from an isolated temporary unpack directory.
