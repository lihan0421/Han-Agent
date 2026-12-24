import { listSessionIds, type PermissionMode, type SandboxMode } from "@han-agent/core";
import { listArchivedSkills, loadMemoryFiles, scanSkills } from "@han-agent/memory";
import type { HanSession } from "./session.js";

export interface CommandResult {
  handled: boolean;
  output?: string;
  exit?: boolean;
  clear?: boolean;
  switchSessionId?: string;
}

export function formatCostReport(session: HanSession): string {
  const s = session.agent.getState();
  const totalIn = s.totalUsage.inputTokens + s.totalUsage.cacheReadTokens + s.totalUsage.cacheWriteTokens;
  const hitRate = totalIn > 0 ? ((s.totalUsage.cacheReadTokens / totalIn) * 100).toFixed(1) : "0.0";
  return [
    `Session Cost (${session.log.sessionId}):`,
    `  Main  : in=${s.mainUsage.inputTokens} cacheR=${s.mainUsage.cacheReadTokens} cacheW=${s.mainUsage.cacheWriteTokens} out=${s.mainUsage.outputTokens} $${s.mainUsage.estimatedCostUsd.toFixed(5)}`,
    `  Aux   : in=${s.auxUsage.inputTokens} cacheR=${s.auxUsage.cacheReadTokens} cacheW=${s.auxUsage.cacheWriteTokens} out=${s.auxUsage.outputTokens} $${s.auxUsage.estimatedCostUsd.toFixed(5)}`,
    `  Total : $${s.totalUsage.estimatedCostUsd.toFixed(5)} | cache hit rate: ${hitRate}%`,
  ].join("\n");
}

export async function handleSlashCommand(rawLine: string, session: HanSession): Promise<CommandResult> {
  const line = rawLine.trim();
  if (!line.startsWith("/")) return { handled: false };

  const [cmd = "", ...rest] = line.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();

  switch (cmd.toLowerCase()) {
    case "help":
      return {
        handled: true,
        output: [
          "Commands:",
          "  /inspect         Show frozen prompt prefix hash, sections, tools & token usage",
          "  /cost            Show main/aux token breakdown, cache hit rate & USD cost",
          "  /plan            Show active multi-step task plan",
          "  /memory          List loaded USER.md / AGENTS.md / CLAUDE.md / MEMORY.md files",
          "  /skills          List active and archived SKILL.md entries",
          "  /undo            Atomically revert the last edited turn",
          "  /mode <m>        Switch permission mode (read-only | ask-on-write | auto-workspace)",
          "  /sandbox <s>     Show sandbox mode (off | auto | seatbelt | bwrap)",
          "  /resume [id]     List recent sessions or switch to a session ID",
          "  /clear           Clear screen",
          "  /exit | /quit    End session cleanly",
        ].join("\n"),
      };

    case "inspect": {
      const snap = session.agent.inspect();
      const ctxPct = ((snap.contextTokens / snap.contextWindow) * 100).toFixed(1);
      return {
        handled: true,
        output: [
          `Session: ${snap.sessionId}`,
          `Prefix SHA-256: ${snap.prefixHash}`,
          `Models: main=${snap.model} | aux=${snap.auxModel}${snap.hasDedicatedAux ? " (dedicated)" : " (fallback=main)"}`,
          `Context: ${snap.contextTokens} / ${snap.contextWindow} tokens (${ctxPct}%)`,
          `Tools (${snap.toolNames.length}): ${snap.toolNames.join(", ")}`,
          `Frozen sections: ${snap.sections.length > 0 ? snap.sections.map((s) => `${s.label}(${s.chars}c)`).join(", ") : "(none)"}`,
          "",
          "--- System Prefix ---",
          snap.system,
        ].join("\n"),
      };
    }

    case "cost":
      return { handled: true, output: formatCostReport(session) };

    case "plan": {
      const plan = session.agent.getState().activePlan;
      if (plan.length === 0) return { handled: true, output: "No active plan." };
      return {
        handled: true,
        output: plan.map((s) => `- [${s.status}] ${s.title}`).join("\n"),
      };
    }

    case "memory": {
      const files = loadMemoryFiles(session.workspaceRoot, session.config.hanHome);
      if (files.length === 0) return { handled: true, output: "No memory files loaded (USER.md / AGENTS.md / CLAUDE.md / .han/MEMORY.md)." };
      return {
        handled: true,
        output: files
          .map(
            (f) => `- [${f.label}] ${f.path} (${f.readOnly ? "read-only" : "writable"}${f.truncated ? ", truncated" : ""})`
          )
          .join("\n"),
      };
    }

    case "skills": {
      const active = scanSkills(session.workspaceRoot, session.config.hanHome);
      const archived = listArchivedSkills(session.workspaceRoot, session.config.hanHome);
      const lines = ["Active skills:"];
      if (active.length === 0) lines.push("  (none)");
      else for (const s of active) lines.push(`  - ${s.name} [${s.scope}]: ${s.description}`);
      if (archived.length > 0) {
        lines.push("Archived (.archive/):");
        for (const s of archived) lines.push(`  - ${s.name} [${s.scope}]`);
      }
      return { handled: true, output: lines.join("\n") };
    }

    case "undo": {
      const res = session.agent.undoLastTurn();
      return {
        handled: true,
        output:
          res.undone.length === 0
            ? "Nothing to undo."
            : `Reverted turn ${res.turn}:\n${res.undone.map((f) => `- ${f}`).join("\n")}`,
      };
    }

    case "mode": {
      const valid: PermissionMode[] = ["read-only", "ask-on-write", "auto-workspace"];
      if (!arg) {
        return { handled: true, output: `Current mode: ${session.agent.policy.mode}` };
      }
      if (!valid.includes(arg as PermissionMode)) {
        return { handled: true, output: `Invalid mode "${arg}". Use: ${valid.join(" | ")}` };
      }
      session.agent.policy.mode = arg as PermissionMode;
      return { handled: true, output: `Permission mode set to: ${arg}` };
    }

    case "sandbox": {
      const valid: SandboxMode[] = ["off", "auto", "seatbelt", "bwrap"];
      return {
        handled: true,
        output: `Active executor: ${session.agent.executor.name} (configured sandbox=${session.config.sandbox}; restart with --sandbox <${valid.join("|")}> to change)`,
      };
    }

    case "resume": {
      if (!arg) {
        const ids = listSessionIds(session.config.hanHome).slice(0, 10);
        return {
          handled: true,
          output: ids.length === 0 ? "No saved sessions." : `Recent sessions:\n${ids.map((id) => `  - ${id}`).join("\n")}`,
        };
      }
      return { handled: true, switchSessionId: arg, output: `Resuming session ${arg}...` };
    }

    case "clear":
      return { handled: true, clear: true };

    case "exit":
    case "quit":
      return { handled: true, exit: true };

    default:
      return { handled: true, output: `Unknown command "/${cmd}". Type /help for available commands.` };
  }
}
