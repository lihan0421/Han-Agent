import {
  estimateMessagesTokens,
  getContextWindow,
  ProviderError,
  type ContentBlock,
  type ImageBlock,
  type Message,
  type ModelRouter,
  type ToolUseBlock,
} from "@han-agent/ai";
import { AsyncEventQueue } from "./async-queue.js";
import { microCompact, semanticCompact } from "./compactor.js";
import type { FrozenPrefix, PlanStep, RunEvent, SessionState } from "./events.js";
import type { Executor } from "./executor/port.js";
import type { SessionHook } from "./hooks.js";
import { FileLedger } from "./ledger.js";
import { generateSessionId, getHanHome, SessionLog } from "./log.js";
import { LoopGuard } from "./loop-guard.js";
import type { PermissionGate } from "./policy.js";
import { BASE_SYSTEM_PROMPT, buildFrozenPrefix, formatRuntimeContext } from "./prompt.js";
import { createBuiltinTools, type Tool } from "./tools/index.js";

export interface AgentConfig {
  workspaceRoot: string;
  router: ModelRouter;
  log: SessionLog;
  policy: PermissionGate;
  executor: Executor;
  hooks?: SessionHook[];
  extraTools?: Tool[];
  basePrompt?: string;
  maxStepsPerTurn?: number;
  contextWindow?: number;
  stage1Ratio?: number;
  stage2Ratio?: number;
  hanHome?: string;
  postEditCommand?: string;
}

export interface InspectSnapshot {
  sessionId: string;
  prefixHash: string;
  model: string;
  auxModel: string;
  hasDedicatedAux: boolean;
  system: string;
  toolNames: string[];
  sections: Array<{ label: string; chars: number }>;
  contextTokens: number;
  contextWindow: number;
  activePlan: PlanStep[];
  totalUsage: SessionState["totalUsage"];
  mainUsage: SessionState["mainUsage"];
  auxUsage: SessionState["auxUsage"];
}

export class Agent {
  readonly workspaceRoot: string;
  readonly router: ModelRouter;
  readonly log: SessionLog;
  readonly policy: PermissionGate;
  readonly executor: Executor;
  readonly ledger = new FileLedger();
  readonly loopGuard = new LoopGuard();
  readonly hooks: SessionHook[];
  readonly hanHome: string;
  readonly contextWindow: number;

  private readonly maxStepsPerTurn: number;
  private readonly stage1Ratio: number;
  private readonly stage2Ratio: number;
  private readonly postEditCommand?: string;
  private readonly basePrompt: string;
  private readonly extraTools: Tool[];
  private readonly toolsMap = new Map<string, Tool>();
  private frozenPrefix: FrozenPrefix | null = null;
  private steeringQueue: string[] = [];
  private activeAbort: AbortController | null = null;
  private activePlan: PlanStep[] = [];
  private workingMessages: Message[] = [];
  private initialGoal = "";
  private turnCounter = 0;

  constructor(config: AgentConfig) {
    this.workspaceRoot = config.workspaceRoot;
    this.router = config.router;
    this.log = config.log;
    this.policy = config.policy;
    this.executor = config.executor;
    this.hooks = config.hooks ?? [];
    this.extraTools = config.extraTools ?? [];
    this.basePrompt = config.basePrompt ?? BASE_SYSTEM_PROMPT;
    this.maxStepsPerTurn = config.maxStepsPerTurn ?? 24;
    this.stage1Ratio = config.stage1Ratio ?? 0.65;
    this.stage2Ratio = config.stage2Ratio ?? 0.8;
    this.hanHome = config.hanHome ?? getHanHome();
    this.postEditCommand = config.postEditCommand;
    this.contextWindow = config.contextWindow ?? getContextWindow(this.router.targetFor("main").model);

    // Wire session hook event listeners once.
    for (const hook of this.hooks) {
      if (hook.onEventAppended) {
        this.log.onAppend((ev) => hook.onEventAppended?.(ev));
      }
    }
  }

  /**
   * Initialize the frozen prompt prefix ONCE per session (protects Prompt Cache across all turns).
   * Restores checkpoints, plan, and messages when resuming an existing JSONL log.
   */
  async init(): Promise<FrozenPrefix> {
    if (this.frozenPrefix) return this.frozenPrefix;

    const allTools: Tool[] = [...createBuiltinTools(), ...this.extraTools];
    for (const hook of this.hooks) {
      if (hook.getTools) allTools.push(...hook.getTools());
    }
    for (const t of allTools) {
      this.toolsMap.set(t.definition.name, t);
    }

    const staticSections = [];
    for (const hook of this.hooks) {
      if (hook.getStaticSections) {
        const secs = await hook.getStaticSections();
        staticSections.push(...secs);
      }
    }

    this.frozenPrefix = buildFrozenPrefix(
      [...this.toolsMap.values()].map((t) => t.definition),
      staticSections,
      this.basePrompt
    );

    const existingEvents = this.log.getEvents();
    if (existingEvents.length === 0) {
      this.log.append({
        type: "session_start",
        sessionId: this.log.sessionId,
        workspaceRoot: this.workspaceRoot,
        model: this.router.targetFor("main").model,
        auxModel: this.router.hasDedicatedAux ? this.router.targetFor("aux").model : undefined,
        prefixHash: this.frozenPrefix.prefixHash,
      });
    } else {
      const state = this.log.getState();
      this.workingMessages = structuredClone(state.messages);
      this.activePlan = structuredClone(state.activePlan);
      this.initialGoal = state.initialGoal;
      this.turnCounter = state.turn;
      this.ledger.loadCheckpoints(state.checkpoints);
    }

    return this.frozenPrefix;
  }

  getFrozenPrefix(): FrozenPrefix {
    if (!this.frozenPrefix) {
      throw new Error("Agent.init() must be called before accessing frozenPrefix");
    }
    return this.frozenPrefix;
  }

  /**
   * Turn-boundary steering: enqueue a user correction while tools are running.
   * Applied cleanly before the next model call without aborting the session.
   */
  steer(text: string): void {
    const trimmed = text.trim();
    if (trimmed) this.steeringQueue.push(trimmed);
  }

  abort(): void {
    this.activeAbort?.abort();
  }

  undoLastTurn(): { undone: string[]; turn: number | null } {
    return this.ledger.undoLastTurn();
  }

  /**
   * Manually trigger Stage 1 + Stage 2 context compaction on demand (e.g. via /compact).
   */
  async compactNow(signal?: AbortSignal): Promise<{ beforeTokens: number; afterTokens: number; stage: 1 | 2 }> {
    const prefix = await this.init();
    const beforeTokens = estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools);
    const mc = microCompact(prefix.system, prefix.tools, this.workingMessages);
    if (mc.compressedCount > 0) {
      this.workingMessages = mc.messages;
    }
    if (this.workingMessages.length <= 2) {
      return {
        beforeTokens,
        afterTokens: estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools),
        stage: 1,
      };
    }
    const sc = await semanticCompact(this.router, prefix.system, prefix.tools, this.workingMessages, {
      initialGoal: this.initialGoal,
      activePlan: this.activePlan,
      signal,
    });
    if (sc.replacedCount === 0) {
      return {
        beforeTokens,
        afterTokens: estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools),
        stage: 1,
      };
    }
    this.workingMessages = sc.compactedMessages;
    this.log.append({
      type: "compaction",
      turn: this.turnCounter,
      stage: 2,
      summary: sc.summary,
      replacedCount: sc.replacedCount,
      retainedTailCount: sc.retainedTailCount,
      preservedPlan: structuredClone(this.activePlan),
      usage: sc.usage,
    });
    return { beforeTokens, afterTokens: sc.afterTokens, stage: 2 };
  }

  /**
   * Fork the current append-only JSONL session log into a brand new session ID
   * for safe exploratory branching.
   */
  forkSession(newSessionId = generateSessionId()): SessionLog {
    const forked = new SessionLog(newSessionId, this.hanHome);
    for (const ev of this.log.getEvents()) {
      const { id: _id, ts: _ts, ...rest } = ev;
      forked.append(rest as Parameters<SessionLog["append"]>[0]);
    }
    return forked;
  }

  getState(): SessionState {
    return this.log.getState();
  }

  inspect(): InspectSnapshot {
    const prefix = this.getFrozenPrefix();
    const state = this.log.getState();
    const contextTokens = estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools);
    return {
      sessionId: this.log.sessionId,
      prefixHash: prefix.prefixHash,
      model: this.router.targetFor("main").model,
      auxModel: this.router.targetFor("aux").model,
      hasDedicatedAux: this.router.hasDedicatedAux,
      system: prefix.system,
      toolNames: prefix.tools.map((t) => t.name),
      sections: prefix.sections.map((s) => ({ label: s.label, chars: s.content.length })),
      contextTokens,
      contextWindow: this.contextWindow,
      activePlan: structuredClone(this.activePlan),
      totalUsage: state.totalUsage,
      mainUsage: state.mainUsage,
      auxUsage: state.auxUsage,
    };
  }

  async endSession(reason = "normal"): Promise<void> {
    const state = this.log.getState();
    this.log.append({
      type: "session_end",
      reason,
      totalUsage: state.totalUsage,
    });
    for (const hook of this.hooks) {
      if (hook.onSessionEnd) {
        await hook.onSessionEnd(this.log.getState());
      }
    }
  }

  private drainSteering(turn: number): RunEvent[] {
    const events: RunEvent[] = [];
    while (this.steeringQueue.length > 0) {
      const text = this.steeringQueue.shift()!;
      this.log.append({ type: "steer_msg", turn, text });
      const steerBlock = { type: "text" as const, text: `<user_steering>\n${text}\n</user_steering>` };
      const last = this.workingMessages[this.workingMessages.length - 1];
      if (last && last.role === "user") {
        last.content.push(steerBlock);
      } else {
        this.workingMessages.push({ role: "user", content: [steerBlock] });
      }
      events.push({ type: "steer_applied", text });
    }
    return events;
  }

  private async maybeCompact(
    prefix: FrozenPrefix,
    turn: number,
    signal: AbortSignal,
    forceStage2 = false
  ): Promise<RunEvent[]> {
    const events: RunEvent[] = [];
    let currentTokens = estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools);
    const ratio = currentTokens / this.contextWindow;

    // Stage 1: Free in-memory micro-compaction.
    if (ratio >= this.stage1Ratio || forceStage2) {
      const mc = microCompact(prefix.system, prefix.tools, this.workingMessages);
      if (mc.compressedCount > 0) {
        this.workingMessages = mc.messages;
        currentTokens = mc.afterTokens;
        events.push({
          type: "compaction",
          stage: 1,
          reason: forceStage2 ? "emergency overflow rescue" : "context >= stage1 threshold",
          beforeTokens: mc.beforeTokens,
          afterTokens: mc.afterTokens,
        });
      }
    }

    // Stage 2: Safe-split semantic compaction using auxModel.
    if (forceStage2 || currentTokens / this.contextWindow >= this.stage2Ratio) {
      if (this.workingMessages.length <= 2) return events;
      const sc = await semanticCompact(this.router, prefix.system, prefix.tools, this.workingMessages, {
        initialGoal: this.initialGoal,
        activePlan: this.activePlan,
        keepRecentMessages: forceStage2 ? 2 : undefined,
        signal,
      });
      if (sc.replacedCount === 0) return events;
      this.workingMessages = sc.compactedMessages;
      this.log.append({
        type: "compaction",
        turn,
        stage: 2,
        summary: sc.summary,
        replacedCount: sc.replacedCount,
        retainedTailCount: sc.retainedTailCount,
        preservedPlan: structuredClone(this.activePlan),
        usage: sc.usage,
      });
      events.push({
        type: "compaction",
        stage: 2,
        reason: forceStage2 ? "emergency overflow rescue" : "context >= stage2 threshold",
        beforeTokens: sc.beforeTokens,
        afterTokens: sc.afterTokens,
      });
    }

    return events;
  }

  /**
   * Run a full user turn as an AsyncIterable<RunEvent>.
   * Supports streaming text deltas, tool calls, loop guard, steering,
   * two-stage compaction, and reactive context_overflow rescue.
   */
  async *runTurn(
    userInput: string,
    opts?: { runtimeNote?: string; images?: ImageBlock[]; signal?: AbortSignal }
  ): AsyncIterable<RunEvent> {
    const prefix = await this.init();
    const turn = ++this.turnCounter;
    this.loopGuard.reset();

    const controller = new AbortController();
    this.activeAbort = controller;
    const onExternalAbort = () => controller.abort();
    opts?.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const runtimeContext = formatRuntimeContext({
      cwd: this.workspaceRoot,
      note: opts?.runtimeNote,
    });
    const images = opts?.images ?? [];
    if (!this.initialGoal) this.initialGoal = userInput;
    this.log.append({
      type: "user_msg",
      turn,
      text: userInput,
      runtimeContext,
      ...(images.length > 0
        ? {
            images: images.map((img) => ({
              mediaType: img.mediaType,
              bytes: Math.floor((img.dataBase64.length * 3) / 4),
              label: img.label,
            })),
          }
        : {}),
    });
    const userBlocks: ContentBlock[] = [
      { type: "text", text: `${userInput}\n\n${runtimeContext}` },
      ...images,
    ];
    this.workingMessages.push({
      role: "user",
      content: userBlocks,
    });

    yield { type: "turn_start", turn };

    let finalText = "";
    let overflowRescued = false;

    try {
      for (let step = 0; step < this.maxStepsPerTurn; step++) {
        if (controller.signal.aborted) {
          yield { type: "warning", message: "Turn aborted by user. Session state preserved." };
          break;
        }

        // Apply any mid-run user steering before the next model request.
        for (const ev of this.drainSteering(turn)) yield ev;

        // Proactive two-stage compaction check.
        for (const ev of await this.maybeCompact(prefix, turn, controller.signal, false)) {
          yield ev;
        }

        // Stream model response in REAL TIME using AsyncEventQueue (zero buffering).
        const queue = new AsyncEventQueue<RunEvent>();
        let genResult: Awaited<ReturnType<ModelRouter["generate"]>> | undefined;
        let genError: unknown = null;
        const promptCacheKey = `${this.log.sessionId}:${prefix.prefixHash.slice(0, 12)}`;

        const genPromise = this.router
          .generate(
            "main",
            {
              system: prefix.system,
              tools: prefix.tools,
              messages: this.workingMessages,
              cacheBreakpoints: { system: true, tools: true, recentMessages: 2 },
              promptCacheKey,
            },
            {
              signal: controller.signal,
              onDelta: (delta) => {
                if (delta.type === "text_delta") {
                  queue.push({ type: "text_delta", text: delta.text });
                } else if (delta.type === "thinking_delta") {
                  queue.push({ type: "thinking_delta", thinking: delta.thinking });
                }
              },
              onRetry: (attempt, err, delayMs) => {
                queue.push({ type: "retry", attempt, code: err.code, delayMs });
              },
            }
          )
          .then(
            (res) => {
              genResult = res;
              queue.close();
            },
            (err) => {
              genError = err;
              queue.close();
            }
          );

        for await (const liveEv of queue) {
          yield liveEv;
        }
        await genPromise;

        if (genError !== null || !genResult) {
          const err = genError;
          if (err instanceof ProviderError && err.code === "context_overflow" && !overflowRescued) {
            overflowRescued = true;
            yield { type: "warning", message: "Context overflow from provider — running emergency Stage 2 compaction and retrying." };
            for (const ev of await this.maybeCompact(prefix, turn, controller.signal, true)) {
              yield ev;
            }
            step--; // retry this step
            continue;
          }
          if (err instanceof ProviderError && err.code === "aborted") {
            yield { type: "warning", message: "Request aborted by user. Session state preserved." };
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          yield {
            type: "error",
            message: msg,
            code: err instanceof ProviderError ? err.code : undefined,
          };
          break;
        }

        this.log.append({
          type: "assistant_msg",
          turn,
          model: genResult.model,
          role: "main",
          content: genResult.content,
          stopReason: genResult.stopReason,
          usage: genResult.usage,
        });
        this.workingMessages.push({
          role: "assistant",
          content: structuredClone(genResult.content),
        });

        yield {
          type: "assistant_message",
          content: genResult.content,
          usage: genResult.usage,
          model: genResult.model,
          stopReason: genResult.stopReason,
        };

        const textParts = genResult.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (textParts) finalText = textParts;

        const toolUses = genResult.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
        if (toolUses.length === 0) {
          break;
        }

        // Partition tool calls into contiguous batches:
        //  - 2+ consecutive readOnly tools run concurrently via Promise.all
        //  - Mutating/exec tools run strictly sequentially for deterministic edit order & steering safety
        const toolResults: ContentBlock[] = [];
        let haltedByGuard = false;

        const executeOne = async (tu: ToolUseBlock, guardWarn?: string) => {
          const tool = this.toolsMap.get(tu.name);
          let outContent: string;
          let isError = false;
          let spilledPath: string | undefined;
          let planUpdated = false;

          if (!tool) {
            outContent = `Error: unknown tool "${tu.name}"`;
            isError = true;
          } else {
            try {
              const res = await tool.execute(tu.input, {
                workspaceRoot: this.workspaceRoot,
                sessionId: this.log.sessionId,
                turn,
                hanHome: this.hanHome,
                ledger: this.ledger,
                policy: this.policy,
                executor: this.executor,
                signal: controller.signal,
                postEditCommand: this.postEditCommand,
                recordCheckpoint: (checkpoint) => {
                  this.log.append({ type: "file_checkpoint", turn, checkpoint });
                },
                updatePlan: (steps) => {
                  this.activePlan = structuredClone(steps);
                  this.log.append({ type: "plan_update", turn, steps });
                },
                getPlan: () => structuredClone(this.activePlan),
              });
              outContent = res.content;
              isError = Boolean(res.isError);
              spilledPath = res.spilledPath;
              if (tu.name === "update_plan" && !isError) {
                planUpdated = true;
              }
            } catch (err) {
              outContent = `Tool error (${tu.name}): ${err instanceof Error ? err.message : String(err)}`;
              isError = true;
            }
          }

          if (guardWarn) {
            outContent = `${outContent}\n\n${guardWarn}`;
          }
          return { outContent, isError, spilledPath, planUpdated };
        };

        let i = 0;
        while (i < toolUses.length && !controller.signal.aborted && !haltedByGuard) {
          const firstTool = this.toolsMap.get(toolUses[i]!.name);
          const isReadBatch = Boolean(firstTool?.readOnly);

          // Gather contiguous read-only batch (size >= 1) or single mutating tool.
          const batch: ToolUseBlock[] = [toolUses[i]!];
          i++;
          if (isReadBatch) {
            while (i < toolUses.length) {
              const nextTool = this.toolsMap.get(toolUses[i]!.name);
              if (!nextTool?.readOnly) break;
              batch.push(toolUses[i]!);
              i++;
            }
          }

          // Pre-check LoopGuard and emit tool_start in original order.
          const runnable: Array<{ tu: ToolUseBlock; guardWarn?: string }> = [];
          for (const tu of batch) {
            yield { type: "tool_start", toolUseId: tu.id, name: tu.name, input: tu.input };
            this.log.append({
              type: "tool_call",
              turn,
              toolUseId: tu.id,
              name: tu.name,
              input: tu.input,
            });
            const guard = this.loopGuard.record(tu.name, tu.input);
            if (guard.action === "halt") {
              yield { type: "loop_guard", action: "halt", reason: guard.pattern };
              this.log.append({
                type: "tool_result",
                turn,
                toolUseId: tu.id,
                name: tu.name,
                content: guard.message,
                isError: true,
              });
              toolResults.push({
                type: "tool_result",
                toolUseId: tu.id,
                content: guard.message,
                isError: true,
              });
              yield { type: "tool_end", toolUseId: tu.id, name: tu.name, content: guard.message, isError: true };
              haltedByGuard = true;
              break;
            }
            if (guard.action === "warn") {
              yield { type: "loop_guard", action: "warn", reason: guard.pattern };
              runnable.push({ tu, guardWarn: guard.message });
            } else {
              runnable.push({ tu });
            }
          }

          if (haltedByGuard || runnable.length === 0) break;

          // Execute concurrently when batch has 2+ read-only tools.
          const outcomes =
            runnable.length > 1
              ? await Promise.all(runnable.map((item) => executeOne(item.tu, item.guardWarn)))
              : [await executeOne(runnable[0]!.tu, runnable[0]!.guardWarn)];

          for (let j = 0; j < runnable.length; j++) {
            const tu = runnable[j]!.tu;
            const out = outcomes[j]!;
            if (out.planUpdated) {
              yield { type: "plan_updated", steps: structuredClone(this.activePlan) };
            }
            this.log.append({
              type: "tool_result",
              turn,
              toolUseId: tu.id,
              name: tu.name,
              content: out.outContent,
              isError: out.isError,
              spilledPath: out.spilledPath,
            });
            toolResults.push({
              type: "tool_result",
              toolUseId: tu.id,
              content: out.outContent,
              isError: out.isError || undefined,
            });
            yield {
              type: "tool_end",
              toolUseId: tu.id,
              name: tu.name,
              content: out.outContent,
              isError: out.isError,
              spilledPath: out.spilledPath,
            };
          }
        }

        if (toolResults.length > 0) {
          this.workingMessages.push({ role: "user", content: toolResults });
        }

        if (haltedByGuard) {
          break;
        }
        if (step === this.maxStepsPerTurn - 1) {
          yield {
            type: "warning",
            message: `Reached maxStepsPerTurn (${this.maxStepsPerTurn}). Stopping automatic loop.`,
          };
        }
      }
    } finally {
      opts?.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeAbort === controller) this.activeAbort = null;
    }

    const state = this.log.getState();
    const contextTokens = estimateMessagesTokens(prefix.system, this.workingMessages, prefix.tools);
    yield {
      type: "turn_end",
      turn,
      totalUsage: state.totalUsage,
      contextTokens,
      contextWindow: this.contextWindow,
      finalText,
    };
  }
}
