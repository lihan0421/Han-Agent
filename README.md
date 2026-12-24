# Han-Agent (`han`)

Lightweight, production-grade personal coding agent with **zero external runtime dependencies**, a **strict 4-package single-direction DAG**, and **transparent cache-safe personal memory**.

## Design Philosophy

- **Minimalist & Transparent (`pure-agent` DNA)**: Tiny system prompt, append-only JSONL event log with pure `fold()`, `/inspect` to see the exact frozen prompt prefix and SHA-256 hash sent to the model.
- **Personal Memory That Never Breaks Prompt Cache (`Hermes` DNA)**: Local `node:sqlite` FTS5 cross-session recall, human-editable `USER.md` & `.han/MEMORY.md`, ecosystem interop with read-only `AGENTS.md` & `CLAUDE.md`, `SKILL.md` progressive disclosure (`description <= 60` chars, full unpaginated read), secret/injection screening, and Curator soft-archiving to `.archive/`.
- **Production Safety & Cost Control (`Codex` / `Claude Code` / `Antigravity` DNA)**:
  - Native 4-breakpoint Anthropic Prompt Cache + OpenAI Responses reasoning passthrough + OpenAI-compatible adapter (DeepSeek / Qwen / OpenRouter / Ollama)
  - Optional `auxModel` for compaction, distillation, and curation + fallback model chain + `Retry-After` exponential backoff
  - Two-stage compaction (free Stage 1 micro-compaction → safe-split Stage 2 summary preserving `activePlan`) + reactive `context_overflow` rescue
  - Surgical atomic multi-hunk `patch_file` (3-tier anchor matching), staleness ledger, post-edit syntax diagnostics, unified diff approvals, and `/undo`
  - Oversized output spill-to-file (`outputs/<id>.log`) + `LoopGuard` (3× identical & `A,B,A,B` cycle detection) + mid-run `steer()`
  - Layered `PermissionGate` (hard-protected paths + declarative `execpolicy` + modes) + pluggable `Executor` (`local` default, macOS `Seatbelt`, Linux `bwrap`)

## Quick Start

Requires **Node.js `>= 22.13.0`** (for built-in `node:sqlite` with FTS5).

```bash
npm install
npm run check:deps
npm run build
npm test

# Zero-key offline demo inside an isolated temp workspace
node packages/cli/dist/bin.js --demo
node packages/cli/dist/bin.js --demo --json

# Check environment health
node packages/cli/dist/bin.js doctor

# Run with Anthropic
export ANTHROPIC_API_KEY="sk-ant-..."
node packages/cli/dist/bin.js

# Run with OpenAI Responses
export OPENAI_API_KEY="sk-..."
node packages/cli/dist/bin.js --provider openai-responses --model gpt-4.1

# Run with DeepSeek / Qwen / OpenRouter / Ollama
export HAN_BASE_URL="https://api.deepseek.com/v1"
export HAN_API_KEY="sk-..."
node packages/cli/dist/bin.js --provider openai-compat --model deepseek-chat --aux-model deepseek-chat

# Pack self-contained single-tarball release
npm run pack:release
```

## Architecture

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).
