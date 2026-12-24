# Security Policy

## Reporting a Vulnerability

If you discover a security issue in Han-Agent (such as a sandbox bypass, hard-guard escape, prompt-injection bypass in memory screening, or credential leak), please **do not** open a public issue with exploit details.

Instead, please report it privately via **GitHub Security Advisories** (`Security` tab → `Report a vulnerability`) on [lihan0421/Han-Agent](https://github.com/lihan0421/Han-Agent/security/advisories).

## Security Model Overview

Han-Agent uses layered defense-in-depth:

1. **Layer 1 Hard-Guards** (cannot be bypassed by `auto-workspace` mode or session approvals):
   - Blocks access to `~/.ssh/**`, `~/.aws/**`, `.git/hooks/**`, and secret `.env` / `.env.*` files.
   - Resolves symlinks with `realpathSync` to prevent workspace-escaping writes.
2. **Layer 2 Declarative `execpolicy`**:
   - Built-in deny rules for catastrophic commands (`rm -rf /`, `curl ... | sh`), plus user overrides in `~/.han/policy.json`.
3. **Layer 3 Secret & Injection Screening**:
   - `screenMemoryContent()` scans candidate `USER.md`, `.han/MEMORY.md`, and `SKILL.md` writes for API keys, tokens, private keys, prompt-injection phrases, and invisible Unicode control characters.
4. **Layer 4 Child Process Hardening & Optional OS Sandboxing**:
   - `LocalExecutor` strips sensitive env vars matching `/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i` and kills process groups on timeout/abort.
   - `--sandbox seatbelt` (macOS `/usr/bin/sandbox-exec`) and `--sandbox bwrap` (Linux `bubblewrap`) provide OS-level filesystem write isolation and optional network denial.
5. **Zero Telemetry & Local-First Config**:
   - `han init` writes `~/.han/config.json` with `0600` permissions.
   - Han-Agent sends zero telemetry and logs only local JSONL sessions under `~/.han/sessions/`.
