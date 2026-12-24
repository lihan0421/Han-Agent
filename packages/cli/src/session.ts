import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AnthropicProvider,
  MockProvider,
  ModelRouter,
  OpenAICompatProvider,
  OpenAIResponsesProvider,
  type Provider,
} from "@han-agent/ai";
import {
  Agent,
  createExecutor,
  generateSessionId,
  loadPolicyFile,
  PermissionGate,
  SessionLog,
  type ApprovalCallback,
  type SessionHook,
} from "@han-agent/core";
import { createMcpPlugin, type McpPlugin } from "@han-agent/mcp";
import {
  appendMemory,
  createMemoryPlugin,
  distillSession,
  maybeRunScheduledCurator,
  saveSkill,
  type DistillationResult,
  type MemoryPlugin,
} from "@han-agent/memory";
import { createTeamPlugin } from "@han-agent/team";
import type { HanConfig, ProviderKind } from "./config.js";

function buildProvider(
  kind: ProviderKind,
  apiKey?: string,
  baseURL?: string,
  extraHeaders?: Record<string, string>
): Provider {
  if (kind === "anthropic") {
    if (!apiKey) {
      throw new Error(
        "Missing ANTHROPIC_API_KEY (or set HAN_PROVIDER=openai-responses/openai-compat, or run with --demo)."
      );
    }
    return new AnthropicProvider({ apiKey, baseURL, extraHeaders });
  }
  if (kind === "openai-responses") {
    if (!apiKey) {
      throw new Error("Missing OPENAI_API_KEY (or run with --demo).");
    }
    return new OpenAIResponsesProvider({ apiKey, baseURL, extraHeaders });
  }
  if (kind === "openai-compat") {
    if (!baseURL) {
      throw new Error("Missing HAN_BASE_URL for openai-compat provider (e.g. https://api.deepseek.com/v1).");
    }
    return new OpenAICompatProvider({ apiKey, baseURL, extraHeaders });
  }
  return new MockProvider([]);
}

export interface HanSessionOptions {
  workspaceRoot: string;
  config: HanConfig;
  resumeSessionId?: string;
  approve?: ApprovalCallback;
  routerOverride?: ModelRouter;
}

export class HanSession {
  readonly agent: Agent;
  readonly memory: MemoryPlugin;
  readonly mcp?: McpPlugin;
  readonly log: SessionLog;
  readonly config: HanConfig;
  readonly workspaceRoot: string;
  readonly tempCleanupDir?: string;
  readonly scheduledCuratorArchived: Array<{ name: string; scope: "global" | "project"; archivePath: string }>;

  private constructor(params: {
    agent: Agent;
    memory: MemoryPlugin;
    mcp?: McpPlugin;
    log: SessionLog;
    config: HanConfig;
    workspaceRoot: string;
    tempCleanupDir?: string;
    scheduledCuratorArchived?: Array<{ name: string; scope: "global" | "project"; archivePath: string }>;
  }) {
    this.agent = params.agent;
    this.memory = params.memory;
    this.mcp = params.mcp;
    this.log = params.log;
    this.config = params.config;
    this.workspaceRoot = params.workspaceRoot;
    this.tempCleanupDir = params.tempCleanupDir;
    this.scheduledCuratorArchived = params.scheduledCuratorArchived ?? [];
  }

  static async create(opts: HanSessionOptions): Promise<HanSession> {
    const policyFile = loadPolicyFile(opts.config.hanHome);
    const executor = await createExecutor(opts.config.sandbox, {
      allowEnvVars: policyFile.allowEnvVars,
    });
    const policy = new PermissionGate({
      workspaceRoot: opts.workspaceRoot,
      mode: opts.config.mode,
      execRules: policyFile.execRules,
      protectedPaths: policyFile.protectedPaths,
      approve: opts.approve,
    });

    const router =
      opts.routerOverride ??
      new ModelRouter({
        main: {
          provider: buildProvider(
            opts.config.provider,
            opts.config.apiKey,
            opts.config.baseURL,
            opts.config.httpHeaders
          ),
          model: opts.config.model,
        },
        aux: opts.config.auxModel
          ? {
              provider: buildProvider(
                opts.config.auxProvider ?? opts.config.provider,
                opts.config.auxApiKey ?? opts.config.apiKey,
                opts.config.auxBaseURL ?? opts.config.baseURL,
                opts.config.httpHeaders
              ),
              model: opts.config.auxModel,
            }
          : undefined,
      });

    const sessionId = opts.resumeSessionId ?? generateSessionId();
    const log = new SessionLog(sessionId, opts.config.hanHome);
    const memory = createMemoryPlugin({
      workspaceRoot: opts.workspaceRoot,
      sessionId,
      hanHome: opts.config.hanHome,
    });

    const hooks: SessionHook[] = [memory];
    let mcp: McpPlugin | undefined;
    if (opts.config.mcpServers && Object.keys(opts.config.mcpServers).length > 0) {
      mcp = createMcpPlugin(opts.config.mcpServers);
      hooks.push(mcp);
    }
    if (opts.config.enableTeam) {
      hooks.push(createTeamPlugin({ router }));
    }

    const agent = new Agent({
      workspaceRoot: opts.workspaceRoot,
      router,
      log,
      policy,
      executor,
      hooks,
      maxStepsPerTurn: opts.config.maxStepsPerTurn,
      hanHome: opts.config.hanHome,
      postEditCommand: opts.config.postEditCommand,
    });
    await agent.init();

    let archived: Array<{ name: string; scope: "global" | "project"; archivePath: string }> = [];
    try {
      const curatorRes = maybeRunScheduledCurator({
        store: memory.store,
        workspaceRoot: opts.workspaceRoot,
        hanHome: opts.config.hanHome,
      });
      if (curatorRes && curatorRes.archived.length > 0) {
        archived = curatorRes.archived;
      }
    } catch {
      // Curator is best-effort and never blocks startup.
    }

    return new HanSession({
      agent,
      memory,
      mcp,
      log,
      config: opts.config,
      workspaceRoot: opts.workspaceRoot,
      scheduledCuratorArchived: archived,
    });
  }

  async distill(opts?: { minSuccessfulTools?: number }): Promise<DistillationResult> {
    return distillSession(this.agent.router, this.agent.getState(), opts);
  }

  applyProposals(proposals: DistillationResult): { savedMemories: number; savedSkills: number } {
    let savedMemories = 0;
    let savedSkills = 0;
    for (const m of proposals.memories) {
      const res = appendMemory({
        scope: m.scope,
        section: m.section,
        content: m.content,
        workspaceRoot: this.workspaceRoot,
        hanHome: this.config.hanHome,
      });
      if (res.saved) savedMemories++;
    }
    for (const s of proposals.skills) {
      const res = saveSkill({
        name: s.name,
        description: s.description,
        body: s.body,
        scope: s.scope,
        workspaceRoot: this.workspaceRoot,
        hanHome: this.config.hanHome,
      });
      if (res.saved) savedSkills++;
    }
    return { savedMemories, savedSkills };
  }

  /**
   * Self-contained zero-key demo inside an isolated temp directory.
   * Demonstrates: update_plan -> read_file -> atomic multi-hunk patch_file -> memory_write -> cache hit metrics.
   */
  static async createDemo(baseConfig: HanConfig): Promise<HanSession> {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-demo-"));
    const demoHome = path.join(tempRoot, "han-home");
    const demoWs = path.join(tempRoot, "workspace");
    fs.mkdirSync(demoWs, { recursive: true });
    fs.mkdirSync(demoHome, { recursive: true });

    const sampleFile = path.join(demoWs, "math.js");
    fs.writeFileSync(
      sampleFile,
      [
        "export function add(a, b) {",
        "  return a - b; // bug: subtraction",
        "}",
        "",
        "export function multiply(a, b) {",
        "  return a + b; // bug: addition",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );

    const mock = new MockProvider([
      {
        type: "response",
        text: "I will inspect math.js, fix both bugs atomically, and save a project memory note.",
        toolCalls: [
          {
            id: "demo_plan_1",
            name: "update_plan",
            input: {
              steps: [
                { title: "Read math.js", status: "in_progress" },
                { title: "Fix add & multiply atomically", status: "pending" },
                { title: "Record project fact in memory", status: "pending" },
              ],
            },
          },
          { id: "demo_read_1", name: "read_file", input: { path: "math.js" } },
        ],
        usage: { inputTokens: 1500, outputTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 1500 },
      },
      {
        type: "response",
        text: "Applying atomic multi-hunk patch to math.js.",
        toolCalls: [
          {
            id: "demo_patch_1",
            name: "patch_file",
            input: {
              path: "math.js",
              edits: [
                { oldText: "return a - b; // bug: subtraction", newText: "return a + b;" },
                { oldText: "return a + b; // bug: addition", newText: "return a * b;" },
              ],
            },
          },
          {
            id: "demo_mem_1",
            name: "memory_write",
            input: {
              scope: "project",
              section: "Conventions",
              content: "math.js exports pure ES module helpers add() and multiply().",
            },
          },
        ],
        usage: { inputTokens: 210, outputTokens: 120, cacheReadTokens: 1500, cacheWriteTokens: 210 },
      },
      {
        type: "response",
        text: "Done! Fixed both bugs in math.js atomically (syntax check passed) and saved the project memory note for the next session without breaking the active prompt cache.",
        toolCalls: [
          {
            id: "demo_plan_2",
            name: "update_plan",
            input: {
              steps: [
                { title: "Read math.js", status: "done" },
                { title: "Fix add & multiply atomically", status: "done" },
                { title: "Record project fact in memory", status: "done" },
              ],
            },
          },
        ],
        usage: { inputTokens: 160, outputTokens: 85, cacheReadTokens: 1710, cacheWriteTokens: 0 },
      },
      {
        type: "response",
        text: "All steps complete. Prompt cache remained byte-stable across every turn.",
        usage: { inputTokens: 120, outputTokens: 28, cacheReadTokens: 1870, cacheWriteTokens: 0 },
      },
    ]);

    const demoConfig: HanConfig = {
      ...baseConfig,
      provider: "mock",
      model: "mock-model",
      mode: "auto-workspace",
      sandbox: "off",
      hanHome: demoHome,
    };

    const router = new ModelRouter({ main: { provider: mock, model: "mock-model" } });
    const session = await HanSession.create({
      workspaceRoot: demoWs,
      config: demoConfig,
      routerOverride: router,
    });

    return new HanSession({
      agent: session.agent,
      memory: session.memory,
      log: session.log,
      config: session.config,
      workspaceRoot: session.workspaceRoot,
      tempCleanupDir: tempRoot,
    });
  }

  async close(): Promise<void> {
    if (this.mcp) {
      await this.mcp.close();
    }
    this.memory.close();
    if (this.tempCleanupDir) {
      fs.rmSync(this.tempCleanupDir, { recursive: true, force: true });
    }
  }
}
