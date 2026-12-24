# Han-Agent Architecture (v0.2.0)

## 1. Strict 6-Package Single-Direction DAG

Enforced automatically by `node scripts/check-deps.mjs` (0 external runtime dependencies):

| Package | Internal Workspace Deps | Responsibility |
| :--- | :--- | :--- |
| `@han-agent/ai` | `[]` | Vendor-neutral messages, SSE parser, Anthropic/OpenAI Responses/Compat adapters, `prompt_cache_key`, retry, pricing catalog & `ModelRouter` |
| `@han-agent/core` | `ai` | Append-only JSONL `SessionLog`, `foldEvents()`, `AsyncEventQueue` real-time streaming, `FrozenPrefix`, two-stage compaction, `LoopGuard`, surgical edit tools (`find_files`, `read_file`, `patch_file`, `write_file`, `search_files`, `run_command`, `undo_edit`, `update_plan`), `PermissionGate`, and `Executor` (`local` / `seatbelt` / `bwrap`) |
| `@han-agent/memory` | `ai`, `core` | `node:sqlite` WAL + FTS5 recall, secret/injection screener, `USER.md`/`AGENTS.md`/`CLAUDE.md`/`.han/MEMORY.md` snapshots, `SKILL.md` progressive loading, `auxModel` distillation & scheduled Curator |
| `@han-agent/mcp` | `core` | Zero-dep MCP stdio JSON-RPC 2.0 client exposing 2 constant-schema deferred tools (`mcp_search_tools`, `mcp_call_tool`) |
| `@han-agent/team` | `ai`, `core` | Isolated `runSubagent()` (default `read-only`), `parallel_research` fan-out (max 4), and bounded coder→reviewer `runReviewLoop()` |
| `@han-agent/cli` | `ai`, `core`, `memory`, `mcp`, `team` | Concurrent TUI (live steering, ANSI Markdown, colored diff approvals), `-p`, `--json`, `--rpc`, `init`, `doctor`, `sessions`, `memory`, `skills` |

## 2. Cache-Safe Engineering

- `FrozenPrefix` is computed once per session from base prompt + sorted tool schemas + static memory/skill snapshots.
- Dynamic context (`date`, `cwd`) attaches only to `<runtime_context>` inside user turns.
- OpenAI Responses requests attach `prompt_cache_key = "<sessionId>:<prefixHash12>"`.
- `memory_write` is deferred until the next session.
- MCP tool discovery never mutates the active tool schema list.

## 3. Reliability & Security Guarantees

- **Real-time streaming**: `AsyncEventQueue` pushes deltas out as SSE frames arrive.
- **Compaction safety**: Stage 1 folds oversized old `tool_result` blocks at 0 cost; Stage 2 uses safe-split indexing so `tool_use`/`tool_result` pairs are never separated, preserves `activePlan`, and triggers reactively on `context_overflow`.
- **Layered policy**: Layer 1 hard-guards (`.env*`, `.git/hooks/**`, `~/.ssh/**`, `~/.aws/**`, symlink-resolved workspace escapes) and Layer 2 `execpolicy` `deny` rules **cannot** be overridden by session approvals (`allow-session`).
- **Clean subagent isolation**: `read-only` parents cannot spawn `auto-workspace` children via `delegate_task`.

## 4. Packaging & Distribution

`npm run pack:release` copies all 6 compiled packages into `vendor/`, rewrites internal `@han-agent/*` imports to relative ESM paths, packs `dist-release/han-agent-0.2.0.tgz`, and smoke-verifies `han --version` and `han doctor` from an isolated temporary unpack directory.
