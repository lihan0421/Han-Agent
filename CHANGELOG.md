# Changelog

All notable changes to **Han-Agent** are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-24

### Added
- **`@han-agent/tui`**: Standalone zero-dependency package featuring `DiffScreen` differential ANSI line renderer, `dark`/`light`/`mono` themes (`/theme`), Markdown & unified diff coloring, fuzzy `/` command and `@file` path picker, and unit-testable `EditorState` / `LineEditor` (cursor navigation, multiline input, persistent history).
- **`@han-agent/bench`**: Standalone zero-dependency 8-task self-grading coding benchmark suite (`han bench`, `--mock`, `--tasks`, `--json`, `--out`) reporting `Pass@1`, tool counts, cache hit rate, latency, and USD cost.
- **Multimodal image attachments**: `ImageBlock` support across Anthropic Messages, OpenAI Responses, and OpenAI-Compatible adapters, plus CLI `--image <path>` flag (`loadImageAttachment`, 10 MB cap, metadata-only JSONL logging).
- **Concurrent read-only tool batching**: Adjacent `readOnly: true` tools (`read_file`, `search_files`, `find_files`, `session_search`, `skill_read`, `mcp_search_tools`) execute in parallel via `Promise.all` with deterministic result ordering.
- **Live verification**: Completed 8-task live `han bench` against `gpt-6.1-sol` (initial 7/8 exposed the FTS5 highlight-bracket bug below; fixed & re-verified 1/1 → 8/8 effective) plus self-hosting parallel read-only audit of Han-Agent's own repository.

### Fixed
- **SQLite FTS5 plain snippets**: Switched `snippet(events_fts, 0, '[', ']', ...)` to empty markers (`''`, `''`) so retrieved file paths are no longer corrupted into `src/[greet].js`.
- **Quiet TypeScript diagnostics**: Filtered Node's one-time `ExperimentalWarning` for `stripTypeScriptTypes` during inline `.ts`/`.mts` syntax checks.

## [0.2.0] - 2026-12-24

### Added
- **`@han-agent/mcp`**: Zero-dependency MCP stdio JSON-RPC 2.0 client exposing only 2 constant-schema deferred tools (`mcp_search_tools`, `mcp_call_tool`) to preserve prompt cache stability.
- **`@han-agent/team`**: Isolated `runSubagent()` (default `read-only`, prevents privilege escalation), `parallel_research` (up to 4 concurrent subagents), and bounded coder→reviewer `runReviewLoop()`.
- **Real-time streaming & session tooling**: Push-pull `AsyncEventQueue`, `compactNow()`, `forkSession()`, `find_files`, binary `read_file` guard, `.ts`/`.mts` syntax diagnostics, `prompt_cache_key`, session-scoped `[y/a/n]` approvals (never bypassing hard-guards or `deny`).
- **Memory lifecycle & CLI UX**: Scheduled `maybeRunScheduledCurator()`, end-of-session distillation prompt, concurrent TUI steering, `han init` (`0600` config), `han sessions`, `han memory search`, `han skills`, `/compact`, `/fork`, `/diff`, and GitHub Actions CI.

### Fixed
- **Short-context compaction**: Normal `compactNow()` and proactive compaction now no-op cleanly when `splitIdx === 0` instead of inflating short conversations; emergency `context_overflow` rescue tightens `keepRecentMessages` to `2`.
- **RPC shutdown safety**: `session.close` now aborts and awaits any active turn before appending `session_end`.
- **Custom proxy compatibility**: Smart `/v1` URL joining, `httpHeaders` / `HAN_HTTP_HEADERS`, and Responses SSE `done`-only `function_call` argument fallbacks.

## [0.1.0] - 2026-12-24

### Added
- Initial 4-package strict DAG monorepo (`@han-agent/ai`, `@han-agent/core`, `@han-agent/memory`, `@han-agent/cli`) with **0 external runtime dependencies**.
- Native Anthropic Messages (4-breakpoint `cache_control`), OpenAI Responses, and OpenAI-Compatible Chat adapters with `Retry-After` backoff and `ModelRouter` (`main` + optional `auxModel` + `fallbackModels`).
- Append-only JSONL `SessionLog` + `foldEvents()`, byte-locked `FrozenPrefix`, two-stage compaction, `LoopGuard`, spill-to-file logs, `FileLedger` staleness guard, atomic multi-hunk `patch_file`, `/undo`, layered `PermissionGate`, and pluggable `Executor` (`local` / macOS `Seatbelt` / Linux `bwrap`).
- Transparent local memory: `node:sqlite` FTS5 recall, `USER.md`/`AGENTS.md`/`CLAUDE.md`/`.han/MEMORY.md`, secret/injection screener, `SKILL.md` progressive disclosure, and soft-archiving Curator.
- Single-tarball release packager (`scripts/pack-release.mjs`), `han doctor`, `han --demo`, `--json`, and `--rpc`.
