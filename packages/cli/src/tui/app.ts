import path from "node:path";
import type { ApprovalDecision, PermissionRequest, RunEvent } from "@han-agent/core";
import {
  colorizeDiff,
  formatMarkdownBlock,
  getTheme,
  LineEditor,
  renderHud,
  renderPlanBar,
  scanWorkspaceFiles,
  type CompletionItem,
  type Theme,
  type ThemeName,
} from "@han-agent/tui";
import { handleSlashCommand } from "../commands.js";
import { HanSession } from "../session.js";

const SLASH_COMPLETIONS: CompletionItem[] = [
  { value: "/help", label: "/help", description: "List commands" },
  { value: "/inspect", label: "/inspect", description: "Frozen prompt & hash" },
  { value: "/cost", label: "/cost", description: "Token & cost breakdown" },
  { value: "/plan", label: "/plan", description: "Active task plan" },
  { value: "/compact", label: "/compact", description: "Compact history" },
  { value: "/fork", label: "/fork", description: "Fork JSONL session" },
  { value: "/diff", label: "/diff", description: "Git status & diff stat" },
  { value: "/memory", label: "/memory", description: "show|search|reindex|distill" },
  { value: "/skills", label: "/skills", description: "list|show|archive|restore|curate" },
  { value: "/undo", label: "/undo", description: "Revert last edited turn" },
  { value: "/mode", label: "/mode", description: "read-only|ask-on-write|auto-workspace" },
  { value: "/theme", label: "/theme", description: "dark|light|mono" },
  { value: "/sandbox", label: "/sandbox", description: "Show sandbox executor" },
  { value: "/resume", label: "/resume", description: "List or switch session" },
  { value: "/clear", label: "/clear", description: "Clear screen" },
  { value: "/exit", label: "/exit", description: "Exit cleanly" },
];

/**
 * Interactive zero-dependency TUI powered by `@han-agent/tui`:
 *  - Differential LineEditor with cursor nav, multiline, persistent history & `/` + `@file` Tab fuzzy picker
 *  - Concurrent live mid-run steering while tools execute
 *  - [y] once / [a] allow in session / [n] deny approvals with colored unified diff
 *  - Theme switching (/theme dark|light|mono) & end-of-session distillation
 */
export async function runInteractiveTui(initialSession: HanSession): Promise<void> {
  let session = initialSession;
  let theme: Theme = getTheme(session.config.theme ?? "dark");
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
    console.log(`\n${theme.yellow("? Approval required")} [${req.toolName}] ${req.reason}`);
    if (req.diffPreview) {
      console.log(colorizeDiff(req.diffPreview, theme));
    } else if (req.command) {
      console.log(`  $ ${theme.bold(req.command)}`);
    }
    const ans = (await askLine(theme.bold("Allow? [y] once / [a] session / [N] deny: "))).trim().toLowerCase();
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
        const key =
          req.action === "exec" && req.command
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
      renderHud(
        {
          model: snap.model,
          mode: session.agent.policy.mode,
          executor: session.agent.executor.name,
          contextTokens: snap.contextTokens,
          contextWindow: snap.contextWindow,
          cacheHitPct: hitPct,
          costUsd: state.totalUsage.estimatedCostUsd,
        },
        theme
      )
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
    console.log(theme.green(`Switched to session: ${session.log.sessionId}`));
    printHud();
  };

  const maybeOfferDistillation = async () => {
    const st = session.agent.getState();
    if (st.successfulToolCount < 5 || session.config.provider === "mock") return;
    try {
      const proposals = await session.distill();
      if (proposals.memories.length === 0 && proposals.skills.length === 0) return;
      console.log(
        theme.bold(
          `\nSession distillation proposed ${proposals.memories.length} memory & ${proposals.skills.length} skill item(s):`
        )
      );
      for (const m of proposals.memories) console.log(`  [memory:${m.scope}/${m.section}] ${m.content}`);
      for (const sk of proposals.skills) console.log(`  [skill:${sk.scope}] ${sk.name} — ${sk.description}`);
      const ans = (await askLine(theme.bold("Save distilled items for next session? [y/N]: "))).trim();
      if (/^y(es)?$/i.test(ans)) {
        const applied = session.applyProposals(proposals);
        console.log(theme.green(`Saved ${applied.savedMemories} memory note(s) and ${applied.savedSkills} skill(s).`));
      }
    } catch {
      // Distillation is strictly best-effort on exit.
    }
  };

  let cachedFiles: { ts: number; files: string[] } = { ts: 0, files: [] };
  const getFiles = () => {
    if (Date.now() - cachedFiles.ts > 5000) {
      cachedFiles = { ts: Date.now(), files: scanWorkspaceFiles(session.workspaceRoot, 300) };
    }
    return cachedFiles.files;
  };

  let sawThinking = false;
  const renderEvent = (ev: RunEvent) => {
    switch (ev.type) {
      case "thinking_delta":
        if (!sawThinking) {
          process.stdout.write(theme.dim("[thinking] "));
          sawThinking = true;
        }
        process.stdout.write(theme.dim(ev.thinking));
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
        console.log(`\n${theme.cyan("→")} ${theme.bold(ev.name)} ${theme.dim(JSON.stringify(ev.input).slice(0, 120))}`);
        break;
      case "tool_end": {
        const tag = ev.isError ? theme.red("✗") : theme.green("✓");
        if (ev.name === "patch_file" && !ev.isError && ev.content.includes("@@")) {
          const lines = ev.content.split("\n");
          console.log(`  ${tag} ${theme.dim(lines[0] ?? "")}`);
          const diffStart = lines.findIndex((l) => l.startsWith("--- "));
          if (diffStart !== -1) {
            console.log(colorizeDiff(lines.slice(diffStart, diffStart + 18).join("\n"), theme));
          }
        } else {
          const firstLine = ev.content.split("\n")[0] ?? "";
          console.log(`  ${tag} ${theme.dim(firstLine.slice(0, 140))}`);
        }
        break;
      }
      case "plan_updated":
        console.log(`\n${renderPlanBar(ev.steps, theme)}`);
        break;
      case "steer_applied":
        console.log(`\n${theme.magenta("[steering applied]")} ${ev.text}`);
        break;
      case "compaction":
        console.log(
          `\n${theme.dim(`[compacted stage ${ev.stage}: ${ev.beforeTokens} → ${ev.afterTokens} tokens]`)}`
        );
        break;
      case "loop_guard":
        console.log(`\n${theme.yellow(`[loop-guard ${ev.action}]`)} ${ev.reason}`);
        break;
      case "retry":
        console.log(`\n${theme.dim(`[retry #${ev.attempt} (${ev.code}) in ${ev.delayMs}ms]`)}`);
        break;
      case "warning":
        console.log(`\n${theme.yellow("!")} ${ev.message}`);
        break;
      case "error":
        console.log(`\n${theme.red("ERROR:")} ${ev.message}`);
        break;
      case "turn_end":
        sawThinking = false;
        console.log("");
        printHud();
        break;
    }
  };

  console.log(`${theme.bold("Han-Agent")} v0.3.0 | type ${theme.cyan("/help")} | ${theme.dim("Tab completes /commands & @files")}`);
  if (session.scheduledCuratorArchived.length > 0) {
    console.log(
      theme.dim(
        `[curator archived ${session.scheduledCuratorArchived.length} stale skill(s): ${session.scheduledCuratorArchived.map((s) => s.name).join(", ")} — restore with /skills restore <name>]`
      )
    );
  }
  printHud();

  await new Promise<void>((resolveDone) => {
    const finish = async () => {
      if (exiting) return;
      exiting = true;
      await maybeOfferDistillation();
      editor.close();
      await session.agent.endSession("user_exit");
      resolveDone();
    };

    const editor = new LineEditor({
      prompt: "han> ",
      historyPath: path.join(session.config.hanHome, "history"),
      slashCommands: SLASH_COMPLETIONS,
      getFiles,
      theme,
      onInterrupt: () => {
        if (running) {
          session.agent.abort();
          console.log(`\n${theme.yellow("[aborted current turn — session preserved]")}`);
        } else {
          console.log(`\n${theme.dim("Type /exit to quit.")}`);
        }
      },
      onClose: () => {
        if (!exiting) void finish();
      },
      onLine: (rawLine) => {
        if (pendingPromptResolve) {
          const res = pendingPromptResolve;
          pendingPromptResolve = null;
          res(rawLine);
          return;
        }
        const trimmed = rawLine.trim();
        if (!trimmed) {
          if (!running) editor.redraw();
          return;
        }
        if (running) {
          session.agent.steer(trimmed);
          console.log(theme.magenta("[queued as mid-run steering]"));
          return;
        }
        if (trimmed.startsWith("/")) {
          void (async () => {
            const cmdRes = await handleSlashCommand(trimmed, session);
            if (cmdRes.clear) console.clear();
            if (cmdRes.setTheme) {
              theme = getTheme(cmdRes.setTheme as ThemeName);
              editor.setTheme(theme);
            }
            if (cmdRes.output) console.log(formatMarkdownBlock(cmdRes.output, theme));
            if (cmdRes.switchSessionId) {
              await switchSession(cmdRes.switchSessionId);
            }
            if (cmdRes.exit) {
              await finish();
              return;
            }
            editor.redraw();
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
            console.log(`\n${theme.red("ERROR:")} ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            running = false;
            console.log("");
            editor.redraw();
          }
        })();
      },
    });

    editor.start();
  });
}
