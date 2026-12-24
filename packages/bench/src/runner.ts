import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockProvider, ModelRouter } from "@han-agent/ai";
import {
  Agent,
  createExecutor,
  generateSessionId,
  PermissionGate,
  SessionLog,
  sha256Text,
} from "@han-agent/core";
import { createMemoryPlugin } from "@han-agent/memory";
import { BUILTIN_BENCH_TASKS, type BenchTask } from "./tasks.js";

export interface BenchTaskResult {
  id: string;
  title: string;
  passed: boolean;
  detail: string;
  durationMs: number;
  turns: number;
  toolCalls: number;
  cacheHitPct: number;
  costUsd: number;
}

export interface BenchReport {
  model: string;
  mode: "live" | "mock";
  timestamp: string;
  passed: number;
  total: number;
  passAt1Pct: number;
  totalDurationMs: number;
  totalCostUsd: number;
  avgCacheHitPct: number;
  tasks: BenchTaskResult[];
}

export interface RunBenchmarkOptions {
  taskIds?: string[];
  model?: string;
  mock?: boolean;
  routerFactory?: () => ModelRouter;
  onTaskEnd?: (result: BenchTaskResult) => void;
}

function hashWorkspaceFiles(ws: string): Record<string, string> {
  const out: Record<string, string> = {};
  function walk(dir: string): void {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) {
        out[path.relative(ws, full).replaceAll(path.sep, "/")] = sha256Text(fs.readFileSync(full, "utf8"));
      }
    }
  }
  walk(ws);
  return out;
}

async function runOneSession(params: {
  ws: string;
  hanHome: string;
  mode: BenchTask["mode"];
  prompt: string;
  router: ModelRouter;
}): Promise<{ finalText: string; toolCalls: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }> {
  const sessionId = generateSessionId();
  const log = new SessionLog(sessionId, params.hanHome);
  const memory = createMemoryPlugin({ workspaceRoot: params.ws, sessionId, hanHome: params.hanHome });
  const agent = new Agent({
    workspaceRoot: params.ws,
    router: params.router,
    log,
    policy: new PermissionGate({ workspaceRoot: params.ws, mode: params.mode }),
    executor: await createExecutor("off"),
    hooks: [memory],
    hanHome: params.hanHome,
    maxStepsPerTurn: 18,
  });

  try {
    let finalText = "";
    for await (const ev of agent.runTurn(params.prompt)) {
      if (ev.type === "turn_end") finalText = ev.finalText;
    }
    await agent.endSession("bench_complete");
    const st = agent.getState();
    return {
      finalText,
      toolCalls: st.toolCallCount,
      inputTokens: st.totalUsage.inputTokens,
      cacheReadTokens: st.totalUsage.cacheReadTokens,
      cacheWriteTokens: st.totalUsage.cacheWriteTokens,
      costUsd: st.totalUsage.estimatedCostUsd,
    };
  } finally {
    memory.close();
  }
}

export async function runBenchmark(opts: RunBenchmarkOptions): Promise<BenchReport> {
  const selected = opts.taskIds && opts.taskIds.length > 0
    ? BUILTIN_BENCH_TASKS.filter((t) => opts.taskIds!.includes(t.id))
    : BUILTIN_BENCH_TASKS;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-bench-"));
  const results: BenchTaskResult[] = [];
  const overallStart = Date.now();

  try {
    for (const task of selected) {
      const taskDir = path.join(tempRoot, task.id);
      const ws = path.join(taskDir, "ws");
      const hanHome = path.join(taskDir, "home");
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(hanHome, { recursive: true });

      task.setup(ws);
      const initialHashes = hashWorkspaceFiles(ws);
      const start = Date.now();

      if (opts.mock) {
        if (task.applyReference) task.applyReference(ws);
        const router1 = new ModelRouter({
          main: {
            provider: new MockProvider([
              {
                type: "response",
                text: task.referenceFinalText ?? "Applied reference fix.",
                usage: { inputTokens: 400, outputTokens: 60, cacheReadTokens: 1200, cacheWriteTokens: 0 },
              },
            ]),
            model: opts.model ?? "mock-model",
          },
        });
        const s1 = await runOneSession({ ws, hanHome, mode: task.mode, prompt: task.prompt, router: router1 });
        let followUpText: string | undefined;
        let toolCalls = s1.toolCalls;
        let inputTokens = s1.inputTokens;
        let cacheReadTokens = s1.cacheReadTokens;
        let cacheWriteTokens = s1.cacheWriteTokens;
        let costUsd = s1.costUsd;

        if (task.followUpPrompt) {
          const router2 = new ModelRouter({
            main: {
              provider: new MockProvider([
                {
                  type: "response",
                  text: task.referenceFollowUpText ?? "Recalled.",
                  usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 800, cacheWriteTokens: 0 },
                },
              ]),
              model: opts.model ?? "mock-model",
            },
          });
          const s2 = await runOneSession({
            ws,
            hanHome,
            mode: task.followUpMode ?? "read-only",
            prompt: task.followUpPrompt,
            router: router2,
          });
          followUpText = s2.finalText;
          toolCalls += s2.toolCalls;
          inputTokens += s2.inputTokens;
          cacheReadTokens += s2.cacheReadTokens;
          cacheWriteTokens += s2.cacheWriteTokens;
          costUsd += s2.costUsd;
        }

        const grade = task.grade({ ws, finalText: s1.finalText, followUpText, initialHashes });
        const totalIn = inputTokens + cacheReadTokens + cacheWriteTokens;
        const r: BenchTaskResult = {
          id: task.id,
          title: task.title,
          passed: grade.passed,
          detail: grade.detail,
          durationMs: Date.now() - start,
          turns: task.followUpPrompt ? 2 : 1,
          toolCalls,
          cacheHitPct: totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : 0,
          costUsd: Number(costUsd.toFixed(6)),
        };
        results.push(r);
        opts.onTaskEnd?.(r);
        continue;
      }

      if (!opts.routerFactory) {
        throw new Error("runBenchmark requires routerFactory when mock is false");
      }

      const s1 = await runOneSession({
        ws,
        hanHome,
        mode: task.mode,
        prompt: task.prompt,
        router: opts.routerFactory(),
      });
      let followUpText: string | undefined;
      let toolCalls = s1.toolCalls;
      let inputTokens = s1.inputTokens;
      let cacheReadTokens = s1.cacheReadTokens;
      let cacheWriteTokens = s1.cacheWriteTokens;
      let costUsd = s1.costUsd;

      if (task.followUpPrompt) {
        const s2 = await runOneSession({
          ws,
          hanHome,
          mode: task.followUpMode ?? "read-only",
          prompt: task.followUpPrompt,
          router: opts.routerFactory(),
        });
        followUpText = s2.finalText;
        toolCalls += s2.toolCalls;
        inputTokens += s2.inputTokens;
        cacheReadTokens += s2.cacheReadTokens;
        cacheWriteTokens += s2.cacheWriteTokens;
        costUsd += s2.costUsd;
      }

      const grade = task.grade({ ws, finalText: s1.finalText, followUpText, initialHashes });
      const totalIn = inputTokens + cacheReadTokens + cacheWriteTokens;
      const r: BenchTaskResult = {
        id: task.id,
        title: task.title,
        passed: grade.passed,
        detail: grade.detail,
        durationMs: Date.now() - start,
        turns: task.followUpPrompt ? 2 : 1,
        toolCalls,
        cacheHitPct: totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : 0,
        costUsd: Number(costUsd.toFixed(6)),
      };
      results.push(r);
      opts.onTaskEnd?.(r);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  const totalCostUsd = Number(results.reduce((s, r) => s + r.costUsd, 0).toFixed(6));
  const avgCacheHitPct =
    total > 0 ? Number((results.reduce((s, r) => s + r.cacheHitPct, 0) / total).toFixed(1)) : 0;

  return {
    model: opts.model ?? (opts.mock ? "mock-model" : "unknown"),
    mode: opts.mock ? "mock" : "live",
    timestamp: new Date().toISOString(),
    passed,
    total,
    passAt1Pct: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0,
    totalDurationMs: Date.now() - overallStart,
    totalCostUsd,
    avgCacheHitPct,
    tasks: results,
  };
}

export function formatBenchmarkMarkdown(report: BenchReport): string {
  const lines = [
    `# Han-Agent Benchmark (${report.mode}) — ${report.model}`,
    "",
    `- **Pass@1**: ${report.passed}/${report.total} (${report.passAt1Pct}%)`,
    `- **Avg Cache Hit**: ${report.avgCacheHitPct}%`,
    `- **Total Cost**: $${report.totalCostUsd.toFixed(5)}`,
    `- **Duration**: ${(report.totalDurationMs / 1000).toFixed(1)}s`,
    "",
    "| Task | Result | Tools | Cache Hit | Cost | Time | Detail |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :--- |",
  ];
  for (const t of report.tasks) {
    lines.push(
      `| \`${t.id}\` | ${t.passed ? "PASS" : "FAIL"} | ${t.toolCalls} | ${t.cacheHitPct}% | $${t.costUsd.toFixed(5)} | ${(t.durationMs / 1000).toFixed(1)}s | ${t.detail.replaceAll("|", "/").slice(0, 80)} |`
    );
  }
  return lines.join("\n");
}
