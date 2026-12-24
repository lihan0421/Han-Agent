import readline from "node:readline";
import type { PermissionRequest, RunEvent } from "@han-agent/core";
import { handleSlashCommand } from "../commands.js";
import type { HanSession } from "../session.js";
import { c, colorizeDiff, renderHud, renderPlanBar } from "./renderer.js";

export async function runInteractiveTui(session: HanSession): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  let running = false;

  const askApproval = async (req: PermissionRequest & { reason: string }): Promise<boolean> => {
    console.log(`\n${c.yellow("? Approval required")} [${req.toolName}] ${req.reason}`);
    if (req.diffPreview) {
      console.log(colorizeDiff(req.diffPreview));
    } else if (req.command) {
      console.log(`  $ ${c.bold(req.command)}`);
    }
    return new Promise((resolve) => {
      rl.question(c.bold("Allow? [y/N]: "), (ans) => {
        resolve(/^y(es)?$/i.test(ans.trim()));
      });
    });
  };

  // Attach interactive approval callback dynamically via policy wrapper if desired.
  const origCheck = session.agent.policy.check.bind(session.agent.policy);
  session.agent.policy.check = async (req) => {
    const decision = session.agent.policy.evaluate(req);
    if (decision.allowed) return { allowed: true, reason: decision.reason };
    if (!decision.requiresApproval) return { allowed: false, reason: decision.reason };
    const approved = await askApproval({ ...req, reason: decision.reason });
    return { allowed: approved, reason: approved ? "Approved by user" : "Denied by user" };
  };
  void origCheck;

  const printHud = () => {
    const state = session.agent.getState();
    const snap = session.agent.inspect();
    const totalIn =
      state.totalUsage.inputTokens + state.totalUsage.cacheReadTokens + state.totalUsage.cacheWriteTokens;
    const hitPct = totalIn > 0 ? (state.totalUsage.cacheReadTokens / totalIn) * 100 : 0;
    console.log(
      renderHud({
        model: snap.model,
        mode: session.agent.policy.mode,
        executor: session.agent.executor.name,
        contextTokens: snap.contextTokens,
        contextWindow: snap.contextWindow,
        cacheHitPct: hitPct,
        costUsd: state.totalUsage.estimatedCostUsd,
      })
    );
  };

  // Soft Ctrl+C: abort active turn without killing session.
  process.on("SIGINT", () => {
    if (running) {
      session.agent.abort();
      console.log(`\n${c.yellow("[aborted current turn — session preserved]")}`);
    } else {
      console.log(`\n${c.dim("Type /exit to quit.")}`);
    }
  });

  console.log(`${c.bold("Han-Agent")} v0.1.0 | type ${c.cyan("/help")} for commands`);
  printHud();

  const renderEvent = (ev: RunEvent) => {
    switch (ev.type) {
      case "text_delta":
        process.stdout.write(ev.text);
        break;
      case "tool_start":
        console.log(`\n${c.cyan("→")} ${c.bold(ev.name)} ${c.dim(JSON.stringify(ev.input).slice(0, 120))}`);
        break;
      case "tool_end": {
        const tag = ev.isError ? c.red("✗") : c.green("✓");
        const firstLine = ev.content.split("\n")[0] ?? "";
        console.log(`  ${tag} ${c.dim(firstLine.slice(0, 140))}`);
        break;
      }
      case "plan_updated":
        console.log(`\n${renderPlanBar(ev.steps)}`);
        break;
      case "steer_applied":
        console.log(`\n${c.magenta("[steering applied]")} ${ev.text}`);
        break;
      case "compaction":
        console.log(
          `\n${c.dim(`[compacted stage ${ev.stage}: ${ev.beforeTokens} → ${ev.afterTokens} tokens]`)}`
        );
        break;
      case "loop_guard":
        console.log(`\n${c.yellow(`[loop-guard ${ev.action}]`)} ${ev.reason}`);
        break;
      case "retry":
        console.log(`\n${c.dim(`[retry #${ev.attempt} (${ev.code}) in ${ev.delayMs}ms]`)}`);
        break;
      case "warning":
        console.log(`\n${c.yellow("!")} ${ev.message}`);
        break;
      case "error":
        console.log(`\n${c.red("ERROR:")} ${ev.message}`);
        break;
      case "turn_end":
        console.log("");
        printHud();
        break;
    }
  };

  while (true) {
    const input = await new Promise<string | null>((resolve) => {
      rl.question(c.bold("\nhan> "), (line) => resolve(line));
      rl.once("close", () => resolve(null));
    });
    if (input === null) break;
    const trimmed = input.trim();
    if (!trimmed) continue;

    if (running) {
      session.agent.steer(trimmed);
      console.log(c.magenta("[queued as mid-run steering]"));
      continue;
    }

    if (trimmed.startsWith("/")) {
      const cmdRes = await handleSlashCommand(trimmed, session);
      if (cmdRes.clear) console.clear();
      if (cmdRes.output) console.log(cmdRes.output);
      if (cmdRes.exit) break;
      continue;
    }

    running = true;
    try {
      for await (const ev of session.agent.runTurn(trimmed)) {
        renderEvent(ev);
      }
    } finally {
      running = false;
    }
  }

  rl.close();
  await session.agent.endSession("user_exit");
}
