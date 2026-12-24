<div align="center">

<img src="assets/han-avatar.png" alt="Han-Agent Mascot — Emperor Wu of Han (汉武帝娘化)" width="190" style="border-radius: 50%;" />

# Han-Agent (`han`)

**极简零依赖内核 × 越用越聪明的本地个人记忆 × 生产级安全边界**

*A lightweight, zero-runtime-dependency personal coding agent with cache-safe memory, surgical edits, differential TUI, deferred MCP, and a reproducible coding benchmark.*

<p>
  <a href="https://github.com/lihan0421/Han-Agent/releases/tag/v0.3.0"><img src="https://img.shields.io/badge/release-v0.3.0-f5c451?style=flat-square&logo=github" alt="Release v0.3.0" /></a>
  <a href="https://github.com/lihan0421/Han-Agent/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/lihan0421/Han-Agent/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >=22.13" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-38bdf8?style=flat-square" alt="Zero Runtime Deps" />
  <img src="https://img.shields.io/badge/packages-8--pkg%20DAG-818cf8?style=flat-square" alt="8-Package DAG" />
  <img src="https://img.shields.io/badge/live%20bench-8%2F8%20PASS*-22c55e?style=flat-square" alt="Live Bench" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <a href="#-为什么选择-han-agent">核心亮点</a> •
  <a href="#-架构总览8-包严格单向-dag">架构拓扑</a> •
  <a href="#-横向对标">横向对标</a> •
  <a href="#-真实跑分-scorecard">Benchmark 跑分</a> •
  <a href="#-快速上手">快速上手</a> •
  <a href="#-维护与贡献">参与贡献</a>
</p>

</div>

---

```text
Han-Agent v0.3.0 | type /help | Tab completes /commands & @files
[ han | gpt-6.1-sol | auto-workspace | seatbelt | ctx:14% | cache:83% | $0.0166 ]

han> Fix the cross-file bug in @src/format.js and remember our test convention

→ read_file  src/format.js
→ read_file  src/parser.js          ← 相邻只读工具自动 Promise.all 并发执行
→ read_file  test/app.test.js
  ✓ [src/format.js | 10 lines]  [src/parser.js | 4 lines]  [test/app.test.js | 6 lines]

→ patch_file src/format.js (atomic 1 edit, strategy: exact)
  --- a/src/format.js
  +++ b/src/format.js
  @@ -3,5 +3,5 @@
  -    total -= parseAmount(item);
  +    total += parseAmount(item);
  [diagnostics: node --check OK]

→ memory_write (scope=project, deferred to next session — active prompt cache intact)
  ✓ Saved to .han/MEMORY.md  |  Prefix SHA-256 unchanged  |  cache hit=83.4%
```

---

## ✨ 为什么选择 Han-Agent

| 🪶 极致轻量，零运行时依赖 | 🧠 会记住你，却不击穿缓存 |
| :--- | :--- |
| 严格 **8 包单向 DAG**（`npm run check:deps` 强校验），**0 个外部 npm 运行时依赖**；原生 `node:sqlite`（FTS5）+ `fetch` + `node:test`，单包发布仅 **~172 kB**，启动毫秒级。 | `USER.md` + `AGENTS.md`/`CLAUDE.md`（只读兼容）+ `.han/MEMORY.md` 启动期冻结快照；**写入延迟至下次会话生效**，配合 SQLite FTS5 跨会话召回（1,000 条日志 `p95 < 50ms`）、密钥/注入筛查、`SKILL.md` 渐进加载与 Curator 自动软归档。 |
| **🎯 精准手术刀编辑与防卡死** | **🎨 独立 `@han-agent/tui` 交互体验** |
| `FileLedger` 防过期账本拒绝覆盖人类外部修改；`patch_file` 支持三级锚点匹配与多处原子批处理；即时语法诊断（`.ts` 零警告 `stripTypeScriptTypes` / `.js` / `.py` / `.json`）+ `/undo` 一键回滚 + `LoopGuard` 周期熔断。 | 零依赖差量 ANSI `DiffScreen` 渲染器、`dark`/`light`/`mono` 主题、多行编辑与光标导航、`↑/↓` 持久化历史、`/` 命令与 `@file` 路径模糊 `Tab` 补全、工具运行中直接敲字实时 `steer()`。 |
| **🛡️ 生产级分层安全与 OS 沙箱** | **🔌 缓存安全 MCP 与团队编排** |
| 硬保护层（`.env*`、`.git/hooks/**`、`~/.ssh/**`、`~/.aws/**`、symlink 越界）不可被任何模式或会话审批绕过；声明式 `execpolicy`、环境变量脱敏、进程组超时查杀，一键开启 **macOS Seatbelt / Linux `bwrap`** 沙箱。 | `@han-agent/mcp` 无论接入多少 MCP Server，永远只在前缀暴露 **2 个固定元工具**（`mcp_search_tools` / `mcp_call_tool`）；`@han-agent/team` 支持只读隔离 `delegate_task`、并发 `parallel_research` 与有界 coder→reviewer `runReviewLoop`。 |

---

## 🏗 架构总览（8 包严格单向 DAG）

```mermaid
flowchart TB
    AI["@han-agent/ai<br/>(0 依赖 | Anthropic / OpenAI Responses / Compat / Images / ModelRouter)"]
    TUI["@han-agent/tui<br/>(0 依赖 | DiffScreen / Themes / Markdown / Fuzzy Picker / LineEditor)"]
    CORE["@han-agent/core<br/>(JSONL Log / AsyncEventQueue / 并发只读 / 两阶段压缩 / 编辑与沙箱)"]
    MEM["@han-agent/memory<br/>(node:sqlite FTS5 / USER·AGENTS·CLAUDE·MEMORY / SKILL / Curator)"]
    MCP["@han-agent/mcp<br/>(零依赖 MCP stdio | 2 工具延迟发现)"]
    TEAM["@han-agent/team<br/>(Subagent 隔离 / parallel_research / Review Loop)"]
    BENCH["@han-agent/bench<br/>(8 题自评分 Pass@1 基准套件)"]
    CLI["@han-agent/cli<br/>(TUI / -p / --json / --rpc / --image / init / bench / doctor)"]

    AI --> CORE
    AI --> MEM
    CORE --> MEM
    CORE --> MCP
    AI --> TEAM
    CORE --> TEAM
    AI --> BENCH
    CORE --> BENCH
    MEM --> BENCH

    AI --> CLI
    TUI --> CLI
    CORE --> CLI
    MEM --> CLI
    MCP --> CLI
    TEAM --> CLI
    BENCH --> CLI
```

> 详见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 与依赖校验脚本 [scripts/check-deps.mjs](./scripts/check-deps.mjs)。

---

## ⚔️ 横向对标

| 维度 | `pure-agent` | Hermes Agent | Codex CLI | **Han-Agent `v0.3.0`** |
| :--- | :---: | :---: | :---: | :---: |
| **运行时外部依赖** | 极少 | 较多 (Python) | Rust 原生 | **0（纯 Node >=22.13 原生）** |
| **单向严格 DAG** | 7 包 | — | Workspace Crates | **8 包（CI 强制拦截）** |
| **透明本地个人记忆 & FTS5** | 无 | 强 | 弱 | **强（且写入不破 Prompt Cache）** |
| **`SKILL.md` & 自动软归档** | 无 | 强 | 有限 | **内置（`.archive/` 永不误删）** |
| **防过期账本 & 原子回滚** | 基础 | 基础 | 强 | **内置（`FileLedger` + `/undo`）** |
| **OS 级沙箱** | 无 | 可选 Docker | 强（Seatbelt/bwrap） | **可插拔（默认零配置 / 按需开）** |
| **延迟 MCP（不破缓存）** | 支持 | 支持 | 支持 | **2 工具固定 Schema** |
| **独立差量 TUI + Benchmark** | 支持 | CLI/IM | 支持 | **内置 `@han-agent/tui` + `bench`** |
| **多模态图片 `--image`** | 支持 | 支持 | 支持 | **三套 Provider 全支持** |

---

## 📊 真实跑分 Scorecard

使用 `@han-agent/bench` 对真实 **`gpt-6.1-sol`（OpenAI Responses）** 实测（每题独立 `/tmp` 工作区与 `HAN_HOME`）：

| Benchmark 题目 | 结果 | 工具调用 | 缓存命中 | 成本 | 说明 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `ts-multi-hunk` | **PASS** | 4 | 69.7% | \$0.01082 | TypeScript 多处原子修复 + 无警告语法校验 |
| `cross-file-rename` | **PASS** | 11 | 84.9% | \$0.02196 | 跨 3 文件符号重命名并通过测试 |
| `async-cache-bug` | **PASS** | 8 | 85.7% | \$0.01529 | 修复 TTL 过期判断与缓存驱逐 |
| `csv-edge-parser` | **PASS** | 8 | 67.4% | \$0.02377 | 引号逗号与双引号转义解析 |
| `multi-file-search-fix` | **PASS** | 15 | 84.9% | \$0.02178 | 5 文件仓库中定位并修复越界 Bug |
| `write-and-verify` | **PASS** | 4 | 75.8% | \$0.01163 | 新建 `src/semver.js` 通过全套测试 |
| `cross-session-memory` | **PASS\*** | 5 | 60.7% | \$0.01362 | 初跑抓到 FTS5 `[greet]` 高亮方括号污染路径 Bug；修复后重跑 **1/1 PASS** |
| `read-only-audit` | **PASS** | 1 | 47.3% | \$0.00436 | 零写入 + 精准定位第 3 行 Bug |

- **初轮全量**：**7/8（87.5%）** · 平均缓存命中率 **70.3%** · 总成本 **\$0.12588** · 修复 FTS5 snippet 标记后 **`cross-session-memory` 复测通过（等效 8/8）**。
- **自举审计**：让 Han-Agent 以 `read-only` 模式审计自身仓库，一次性并发发出 3 个 `read_file` 并精准总结出 8 包零依赖架构（`\$0.01638`）。
- **离线验证**：`npm test` 全部 10 个测试套件通过（含实时流、40 轮长会话压测、symlink 越界 fuzz、真实 stdio MCP、Team Review Loop、1,000 条 FTS5 `p95 < 50ms`、TUI 差量渲染与编辑器状态机）。

---

## 🚀 快速上手

环境要求：**Node.js `>= 22.13.0`**（原生内置 `node:sqlite` FTS5）。

### 方式一：直接下载 Release 单包安装（推荐）

前往 [Releases](https://github.com/lihan0421/Han-Agent/releases/tag/v0.3.0) 下载 `han-agent-0.3.0.tgz`（~172 kB，零外部依赖）：

```bash
npm install -g ./han-agent-0.3.0.tgz
han --version
han doctor
han --demo
```

### 方式二：从源码运行

```bash
git clone https://github.com/lihan0421/Han-Agent.git
cd Han-Agent
npm install
npm run check:deps && npm run build && npm test

# 零 Key 离线体验完整闭环 + Mock 基准跑分
node packages/cli/dist/bin.js --demo
node packages/cli/dist/bin.js bench --mock

# 初始化配置（自动设置 0600 权限）
node packages/cli/dist/bin.js init --provider openai-responses --model gpt-6.1-sol --base-url https://api.openai.com/v1
```

### 常用运行方式

```bash
han                                                   # 启动交互式 TUI（支持 Tab 补全 / 与 @file）
han -p "修复测试并说明原因"                           # 非交互 Print 模式
han --json -p "..."                                   # CI/自动化 NDJSON 流
han --rpc                                             # IDE/前端 stdio JSON-RPC 2.0 服务
han --image error.png -p "帮我定位这个报错截图"        # 多模态图片附件
han --sandbox seatbelt                                # 开启 macOS Seatbelt OS 沙箱
han bench --provider openai-responses --model <name> --out report.md
han memory search "关键词"                            # SQLite FTS5 跨会话搜索
han skills curate                                     # 手动运行技能软归档 Curator
```

### 内置斜杠命令

| 命令 | 说明 | 命令 | 说明 |
| :--- | :--- | :--- | :--- |
| `/inspect` | 查看冻结前缀 SHA-256、工具与 Token | `/memory [show\|search\|reindex\|distill]` | 管理个人与跨会话记忆 |
| `/cost` | 查看主/辅模型 Token、缓存率与费用 | `/skills [list\|show\|archive\|restore\|curate]` | 管理与软归档 `SKILL.md` |
| `/plan` | 查看当前多步任务清单 | `/mode <read-only\|ask-on-write\|auto-workspace>` | 热切换权限模式 |
| `/compact` | 立即执行上下文压缩 | `/theme <dark\|light\|mono>` | 热切换 TUI 配色主题 |
| `/fork` | 分叉当前 JSONL 会话分支 | `/resume [id]` | 列出或恢复历史会话 |
| `/diff` | 查看 `git status` 与 diff 摘要 | `/undo` | 原子回滚上一轮文件修改 |

---

## 🤝 维护与贡献

Han-Agent 采用标准的开源 GitHub 协作流程：

1. 在 [Issues](https://github.com/lihan0421/Han-Agent/issues) 提交 Bug 或新特性建议（使用内置模板）。
2. 从 `main` 切出分支（`feat/...` / `fix/...`），确保 `npm run check:deps`、`npm run build`、`npm test` 全绿。
3. 提交 PR 并关联 `Closes #<issue>`，CI 通过后 Squash Merge，更新 [CHANGELOG.md](./CHANGELOG.md) 并发布带 `.tgz` 附件的 Release。

完整说明见 [CONTRIBUTING.md](./CONTRIBUTING.md) · 安全披露见 [SECURITY.md](./SECURITY.md) · 许可协议 [MIT](./LICENSE)。

<div align="center">
  <sub>Built with zero runtime dependencies · Powered by Node.js built-ins · Mascot inspired by Emperor Wu of Han (汉武帝娘化)</sub>
</div>
