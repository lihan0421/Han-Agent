# Han-Agent Architecture

## 1. Strict 4-Package Single-Direction DAG

Enforced automatically by `node scripts/check-deps.mjs` (zero external runtime dependencies):

```text
@han-agent/ai       (0 internal deps)
    ↓
@han-agent/core     (depends on: ai)
    ↓
@han-agent/memory   (depends on: ai, core)
    ↓
@han-agent/cli      (depends on: ai, core, memory)
```

Future v0.2 extensions (`@han-agent/mcp`, `@han-agent/team`, `@han-agent/gateway`) attach strictly through `@han-agent/core`'s `SessionHook` and `Tool` contracts without changing core internals.

## 2. Prompt Cache Invariance

- `buildFrozenPrefix()` runs **once** at session start: base system prompt + lexicographically sorted tool schemas + static memory/skill snapshots.
- Dynamic metadata (date, cwd, notes) is attached only to the user turn inside `<runtime_context>`.
- `memory_write` updates `USER.md` / `.han/MEMORY.md` on disk for the **next** session and never mutates the active `FrozenPrefix`.

## 3. Event-Sourced Reliability & Memory

- Single source of truth: `~/.han/sessions/<session-id>.jsonl`
- Pure `foldEvents()` reconstructs messages, plan, checkpoints, and main/aux usage.
- Derived SQLite FTS5 index (`~/.han/state.db`) can be rebuilt anytime via `han memory reindex`.
- File edits check `FileLedger` (`mtime + sha256`), apply all hunks in memory before atomic write + rename, run post-edit syntax probes, and support `/undo`.

## 4. Layered Security Boundary

1. **Hard-Guard** (all modes): blocks `.env*`, `.git/hooks/**`, `~/.ssh/**`, `~/.aws/**`, and workspace-escaping writes (with `realpathSync` symlink resolution).
2. **Declarative `execpolicy`**: built-in safe defaults + `~/.han/policy.json` overrides (`allow` / `ask` / `deny`).
3. **Permission Mode**: `read-only` / `ask-on-write` (default) / `auto-workspace`.
4. **Pluggable `Executor`**: `local` (env sanitization + process-group kill), macOS `Seatbelt` (`sandbox-exec`), Linux `bwrap`.

## 5. Runtime Interfaces

- Interactive TUI (`han`) with streaming output, top plan bar, colored unified diffs, soft `Ctrl+C` abort, mid-run steering, and live cost/cache HUD.
- Headless print (`han -p "..."`) and NDJSON (`han --json -p "..."`).
- Line-delimited stdio JSON-RPC 2.0 (`han --rpc`).
