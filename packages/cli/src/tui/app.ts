import readline from "node:readline";
import type { ApprovalDecision, PermissionRequest, RunEvent } from "@han-agent/core";
import { handleSlashCommand } from "../commands.js";
import { HanSession } from "../session.js";
import { c, colorizeDiff, formatMarkdownBlock, renderHud, renderPlanBar } from "./renderer.js";

/**
 * Interactive zero-dependency ANSI TUI with:
 *  - Real concurrent readline loop for LIVE mid-run steering
 *  - [y] once / [a] allow in session / [n] deny approvals with colored unified diff
 *  - Live /resume and /fork session switching
 *  - Optional end-of-session distillation prompt
 */
export async function runInteractiveTui(initialSession: HanSession): Promise<void> {
  let session = initialSession;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  let running = false;
  let pendingPromptResolve: ((line: string) => void) | null = null;
  let exiting = false;

  const askLine = (promptText: string): Promise<string> => {
    process.stdout.write(promptText);
    return new Promise((resolve) => {
      pendingPromptResolve = resolve;
    });
  };

  const askApproval = async (req: PermissionRequest & { reason: string }): Promise<ApprovalDecision> => {
    console.log(`\n${c.yellow("? Approval required")} [${req.toolName}] ${req.reason}`);
    if (req.diffPreview) {
      console.log(colorizeDiff(req.diffPreview));
    } else if (req.command) {
      console.log(`  $ ${c.bold(req.command)}`);
    }
    const ans = (await askLine(c.bold("Allow? [y] once / [a] session / [N] deny: "))).trim().toLowerCase();
    if (ans === "a" || ans === "always" || ans === "session") return "allow-session";
    if (ans === "y" || ans === "yes") return "allow-once";
    return "deny";
  };

  const attachPolicyPrompt = (s: HanSession) => {
    s.agent.policy.check = async (req) => {
      const decision = s.agent.policy.evaluate(req);
      if (decision.allowed) return { allowed: true, reason: decision.reason };
      if (!decision.requiresApproval) return { allowed: false, reason: decision.reason };
      const resp = await askApproval({ ...req, reason: decision.reason });
      if (resp === "allow-session") {
        const key = req.action === "exec" && req.command
          ? `exec:${req.command.trim().split(/\s+/).slice(0, 2).join(" ")}`
          : `${req.action}:${req.toolName}`;
        s.agent.policy.allowForSession(key);
        return { allowed: true, reason: `Approved for session (${key})` };
      }
      const allowed = resp === "allow-once";
      return { allowed, reason: allowed ? "Approved by user" : `Denied by user: ${decision.reason}` };
    };
  };

  attachPolicyPrompt(session);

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

  const switchSession = async (targetSessionId: string) => {
    await session.agent.endSession("switched");
    await session.close();
    session = await HanSession.create({
      workspaceRoot: session.workspaceRoot,
      config: session.config,
      resumeSessionId: targetSessionId,
    });
    attachPolicyPrompt(session);
    console.log(c.green(`Switched to session: ${session.log.sessionId}`));
    printHud();
  };

  const maybeOfferDistillation = async () => {
    const st = session.agent.getState();
    if (st.successfulToolCount < 5 || session.config.provider === "mock") return;
    try {
      const proposals = await session.distill();
      if (proposals.memories.length === 0 && proposals.skills.length === 0) return;
      console.log(c.bold(`\nSession distillation proposed ${proposals.memories.length} memory & ${proposals.skills.length} skill item(s):`));
      for (const m of proposals.memories) {
        console.log(`  [memory:${m.scope}/${m.section}] ${m.content}`);
      }
      for (const sk of proposals.skills) {
        console.log(`  [skill:${sk.scope}] ${sk.name} — ${sk.description}`);
      }
      const ans = (await askLine(c.bold("Save distilled items for next session? [y/N]: "))).trim();
      if (/^y(es)?$/i.test(ans)) {
        const applied = session.applyProposals(proposals);
        console.log(c.green(`Saved ${applied.savedMemories} memory note(s) and ${applied.savedSkills} skill(s).`));
      }
    } catch {
      // Distillation is strictly best-effort on exit.
    }
  };

  // Soft Ctrl+C: abort active turn without killing session.
  const onSigint = () => {
    if (running) {
      session.agent.abort();
      console.log(`\n${c.yellow("[aborted current turn — session preserved]")}`);
    } else {
      console.log(`\n${c.dim("Type /exit to quit.")}`);
    }
  };
  process.on("SIGINT", onSigint);

  console.log(`${c.bold("Han-Agent")} v0.2.0 | type ${c.cyan("/help")} for commands`);
  if (session.scheduledCuratorArchived.length > 0) {
    console.log(
      c.dim(
        `[curator archived ${session.scheduledCuratorArchived.length} stale skill(s): ${session.scheduledCuratorArchived.map((s) => s.name).join(", ")} — restore with /skills restore <name>]`
      )
    );
  }
  printHud();

  let sawThinking = false;
  const renderEvent = (ev: RunEvent) => {
    switch (ev.type) {
      case "thinking_delta":
        if (!sawThinking) {
          process.stdout.write(c.dim("[thinking] "));
          sawThinking = true;
        }
        process.stdout.write(c.dim(ev.thinking));
        break;
      case "text_delta":
        if (sawThinking) {
          process.stdout.write("\n");
          sawThinking = false;
        }
        process.stdout.write(ev.text);
        break;
      case "tool_start":
        sawThinking = false;
        console.log(`\n${c.cyan("→")} ${c.bold(ev.name)} ${c.dim(JSON.stringify(ev.input).slice(0, 120))}`);
        break;
      case "tool_end": {
        const tag = ev.isError ? c.red("✗") : c.green("✓");
        if (ev.name === "patch_file" && !ev.isError && ev.content.includes("@@")) {
          const lines = ev.content.split("\n");
          console.log(`  ${tag} ${c.dim(lines[0] ?? "")}`);
          const diffStart = lines.findIndex((l) => l.startsWith("--- "));
          if (diffStart !== -1) {
            console.log(colorizeDiff(lines.slice(diffStart, diffStart + 18).join("\n")));
          }
        } else {
          const firstLine = ev.content.split("\n")[0] ?? "";
          console.log(`  ${tag} ${c.dim(firstLine.slice(0, 140))}`);
        }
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
        sawThinking = false;
        console.log("");
        printHud();
        process.stdout.write(c.bold("\nhan> "));
        break;
    }
  };

  process.stdout.write(c.bold("\nhan> "));

  await new Promise<void>((resolveDone) => {
    const finish = async () => {
      if (exiting) return;
      exiting = true;
      process.off("SIGINT", onSigint);
      await maybeOfferDistillation();
      rl.close();
      await session.agent.endSession("user_exit");
      resolveDone();
    };

    rl.on("close", () => {
      if (!exiting) void finish();
    });

    rl.on("line", (rawLine) => {
      if (pendingPromptResolve) {
        const res = pendingPromptResolve;
        pendingPromptResolve = null;
        res(rawLine);
        return;
      }

      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (!running) process.stdout.write(c.bold("han> "));
        return;
      }

      // LIVE mid-run steering when user types during an active agent turn.
      if (running) {
        session.agent.steer(trimmed);
        console.log(c.magenta("[queued as mid-run steering]"));
        return;
      }

      if (trimmed.startsWith("/")) {
        void (async () => {
          const cmdRes = await handleSlashCommand(trimmed, session);
          if (cmdRes.clear) console.clear();
          if (cmdRes.output) console.log(formatMarkdownBlock(cmdRes.output));
          if (cmdRes.switchSessionId) {
            await switchSession(cmdRes.switchSessionId);
          }
          if (cmdRes.exit) {
            await finish();
            return;
          }
          process.stdout.write(c.bold("\nhan> "));
        })();
        return;
      }

      running = true;
      void (async () => {
        try {
          for await (const ev of session.agent.runTurn(trimmed)) {
            renderEvent(ev);
          }
        } catch (err) {
          console.log(`\n${c.red("ERROR:")} ${err instanceof Error ? err.message : String(err)}`);
          process.stdout.write(c.bold("\nhan> "));
        } finally {
          running = false;
        }
      })();
    });
  });
}
