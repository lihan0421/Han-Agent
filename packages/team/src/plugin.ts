import type { ModelRouter } from "@han-agent/ai";
import type { PermissionMode, SessionHook, Tool } from "@han-agent/core";
import { runSubagent } from "./delegate.js";

export interface TeamPluginOptions {
  router: ModelRouter;
}

/**
 * Team orchestration plugin implementing @han-agent/core's SessionHook:
 *  - `delegate_task`: spawn a single isolated subagent (read-only by default)
 *  - `parallel_research`: fan out up to 4 read-only research subagents concurrently
 */
export function createTeamPlugin(opts: TeamPluginOptions): SessionHook {
  const delegateTaskTool: Tool = {
    definition: {
      name: "delegate_task",
      description:
        "Delegate a self-contained subtask to an isolated child Han subagent. Defaults to read-only mode for safe exploration.",
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Clear task instructions for the subagent." },
          role: { type: "string", description: "Optional role label (e.g. researcher, reviewer, worker)." },
          mode: { type: "string", enum: ["read-only", "auto-workspace"] },
          maxSteps: { type: "integer", description: "Max tool steps (default 10, max 16)." },
        },
        required: ["task"],
      },
    },
    async execute(input, ctx) {
      const task = String(input.task ?? "").trim();
      if (!task) return { content: "Error: missing required parameter 'task'", isError: true };
      const requestedMode = input.mode === "auto-workspace" ? "auto-workspace" : "read-only";
      // Prevent privilege escalation: read-only parent cannot spawn auto-workspace child.
      const mode: PermissionMode = ctx.policy.mode === "read-only" ? "read-only" : requestedMode;
      const maxSteps = Math.min(Math.max(Number(input.maxSteps ?? 10), 1), 16);

      const res = await runSubagent({
        task,
        role: input.role ? String(input.role) : undefined,
        mode,
        maxSteps,
        workspaceRoot: ctx.workspaceRoot,
        router: opts.router,
        executor: ctx.executor,
        hanHome: ctx.hanHome,
        signal: ctx.signal,
      });

      return {
        content: `[subagent=${res.sessionId} | role=${res.role} | mode=${res.mode} | tools=${res.toolCallCount} | cost=$${res.usage.estimatedCostUsd.toFixed(5)}]\n\n${res.finalText}`,
      };
    },
  };

  const parallelResearchTool: Tool = {
    definition: {
      name: "parallel_research",
      description:
        "Run up to 4 independent read-only research subagents in parallel and aggregate their reports.",
      inputSchema: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            description: "List of 1-4 independent read-only investigation questions.",
            items: { type: "string" },
          },
        },
        required: ["tasks"],
      },
    },
    async execute(input, ctx) {
      const rawTasks = Array.isArray(input.tasks)
        ? input.tasks.map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
        : [];
      if (rawTasks.length === 0) {
        return { content: "Error: provide 1-4 non-empty tasks", isError: true };
      }

      const results = await Promise.all(
        rawTasks.map((task, idx) =>
          runSubagent({
            task,
            role: `researcher-${idx + 1}`,
            mode: "read-only",
            maxSteps: 8,
            workspaceRoot: ctx.workspaceRoot,
            router: opts.router,
            executor: ctx.executor,
            hanHome: ctx.hanHome,
            signal: ctx.signal,
          })
        )
      );

      const sections = results.map(
        (r, i) => `### Task ${i + 1}: ${rawTasks[i]}\n${r.finalText}`
      );
      return { content: sections.join("\n\n") };
    },
  };

  return {
    name: "team",
    getTools(): Tool[] {
      return [delegateTaskTool, parallelResearchTool];
    },
  };
}
