# Contributing to Han-Agent

Thanks for contributing! Han-Agent follows the standard open-source GitHub workflow used by modern coding-agent repositories.

## Standard Workflow

1. **Open or claim an Issue**
   - Bug reports → use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) template.
   - New ideas or roadmap tasks → use the [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) template.
2. **Create a focused branch from `main`**
   ```bash
   git checkout -b feat/short-description   # or fix/..., docs/..., test/...
   ```
3. **Respect the architectural invariants**
   - **Zero external runtime dependencies** in every package under `packages/*`.
   - **Strict single-direction DAG** enforced by `npm run check:deps`:
     - `ai`, `tui` → no internal deps
     - `core` → `ai`
     - `memory` → `ai`, `core`
     - `mcp` → `core`
     - `team` → `ai`, `core`
     - `bench` → `ai`, `core`, `memory`
     - `cli` → all packages
   - **Never commit secrets, API keys, or private proxy URLs.**
4. **Verify locally before opening a Pull Request**
   ```bash
   npm run check:deps
   npm run build
   npm test
   npm run pack:release
   ```
5. **Open a Pull Request**
   - Reference the issue with `Closes #<number>`.
   - Wait for GitHub Actions CI (Node 22 & 24) to pass, then squash-merge into `main`.
6. **Releases**
   - Changes are logged in [CHANGELOG.md](./CHANGELOG.md), versions are bumped across `packages/*/package.json`, and tagged releases (`vX.Y.Z`) attach the self-contained `han-agent-X.Y.Z.tgz` tarball.

## Commit Style

Use concise [Conventional Commits](https://www.conventionalcommits.org/):
- `feat(tui): ...`
- `fix(memory): ...`
- `test(core): ...`
- `docs: ...`
- `chore: ...`
