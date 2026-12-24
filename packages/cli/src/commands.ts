import { execFileSync } from "node:child_process";
import { listSessionIds, type PermissionMode, type SandboxMode } from "@han-agent/core";
import {
  archiveSkill,
  listArchivedSkills,
  loadMemoryFiles,
  readSkillFull,
  restoreSkill,
  runCuratorPass,
  scanSkills,
} from "@han-agent/memory";
import type { HanSession } from "./session.js";

export interface CommandResult {
  handled: boolean;
  output?: string;
  exit?: boolean;
  clear?: boolean;
  switchSessionId?: string;
  setTheme?: "dark" | "light" | "mono";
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
  const [sub = "", ...subRest] = rest;
  const subArg = subRest.join(" ").trim();

  switch (cmd.toLowerCase()) {
    case "help":
      return {
        handled: true,
        output: [
          "Commands:",
          "  /inspect                  Show frozen prompt prefix hash, sections, tools & token usage",
          "  /cost                     Show main/aux token breakdown, cache hit rate & USD cost",
          "  /plan                     Show active multi-step task plan",
          "  /compact                  Run Stage 1 + Stage 2 context compaction immediately",
          "  /fork                     Fork current JSONL session into a new branch",
          "  /diff                     Show git status and diff summary in workspace",
          "  /memory [show|search <q>|reindex|distill]",
          "  /skills [list|show <n>|archive <n>|restore <n>|curate]",
          "  /undo                     Atomically revert the last edited turn",
          "  /mode <m>                 Switch permission mode (read-only | ask-on-write | auto-workspace)",
          "  /theme <t>                Switch TUI theme (dark | light | mono)",
          "  /sandbox <s>              Show sandbox mode (off | auto | seatbelt | bwrap)",
          "  /resume [id]              List recent sessions or switch to a session ID",
          "  /clear                    Clear screen",
          "  /exit | /quit             End session cleanly",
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

    case "compact": {
      const res = await session.agent.compactNow();
      return {
        handled: true,
        output: `Compacted (stage ${res.stage}): ${res.beforeTokens} → ${res.afterTokens} tokens.`,
      };
    }

    case "fork": {
      const forked = session.agent.forkSession();
      return {
        handled: true,
        switchSessionId: forked.sessionId,
        output: `Forked session into ${forked.sessionId}`,
      };
    }

    case "diff": {
      try {
        const status = execFileSync("git", ["status", "-s"], {
          cwd: session.workspaceRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const stat = execFileSync("git", ["diff", "--stat"], {
          cwd: session.workspaceRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!status && !stat) return { handled: true, output: "Working tree clean." };
        return {
          handled: true,
          output: [status ? `Status:\n${status}` : "", stat ? `Diff stat:\n${stat}` : ""].filter(Boolean).join("\n\n"),
        };
      } catch {
        return { handled: true, output: "Not a git repository (or git unavailable)." };
      }
    }

    case "memory": {
      const action = sub.toLowerCase() || "show";
      if (action === "search") {
        if (!subArg) return { handled: true, output: "Usage: /memory search <query>" };
        const hits = session.memory.store.search(subArg, {
          workspaceRoot: session.workspaceRoot,
          limit: 8,
        });
        if (hits.length === 0) return { handled: true, output: `No memory matches for "${subArg}".` };
        return {
          handled: true,
          output: hits.map((h) => `- [${h.ts.slice(0, 10)} | ${h.sessionId}] ${h.snippet}`).join("\n"),
        };
      }
      if (action === "reindex") {
        const stats = session.memory.store.rebuildFromJsonl(session.config.hanHome);
        return {
          handled: true,
          output: `Rebuilt FTS5 index: ${stats.sessions} session(s), ${stats.eventsIndexed} event(s).`,
        };
      }
      if (action === "distill") {
        const proposals = await session.distill({ minSuccessfulTools: 1 });
        if (proposals.memories.length === 0 && proposals.skills.length === 0) {
          return {
            handled: true,
            output: `No durable memory/skill proposals extracted (blocked=${proposals.blockedCount}).`,
          };
        }
        const applied = session.applyProposals(proposals);
        return {
          handled: true,
          output: `Distilled & saved ${applied.savedMemories} memory note(s), ${applied.savedSkills} skill(s) (blocked=${proposals.blockedCount}). Takes effect next session.`,
        };
      }
      const files = loadMemoryFiles(session.workspaceRoot, session.config.hanHome);
      if (files.length === 0) {
        return { handled: true, output: "No memory files loaded (USER.md / AGENTS.md / CLAUDE.md / .han/MEMORY.md)." };
      }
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
      const action = sub.toLowerCase() || "list";
      if (action === "show") {
        if (!subArg) return { handled: true, output: "Usage: /skills show <name>" };
        const doc = readSkillFull(subArg, session.workspaceRoot, session.config.hanHome);
        if (!doc) return { handled: true, output: `Skill "${subArg}" not found.` };
        return { handled: true, output: `# ${doc.name} [${doc.scope}]\n${doc.body}` };
      }
      if (action === "archive") {
        if (!subArg) return { handled: true, output: "Usage: /skills archive <name>" };
        const p = archiveSkill(subArg, "project", session.workspaceRoot, session.config.hanHome);
        if (p.archived) return { handled: true, output: p.reason };
        const g = archiveSkill(subArg, "global", session.workspaceRoot, session.config.hanHome);
        return { handled: true, output: g.reason };
      }
      if (action === "restore") {
        if (!subArg) return { handled: true, output: "Usage: /skills restore <name>" };
        const p = restoreSkill(subArg, "project", session.workspaceRoot, session.config.hanHome);
        if (p.restored) return { handled: true, output: p.reason };
        const g = restoreSkill(subArg, "global", session.workspaceRoot, session.config.hanHome);
        return { handled: true, output: g.reason };
      }
      if (action === "curate") {
        const res = runCuratorPass({
          store: session.memory.store,
          workspaceRoot: session.workspaceRoot,
          hanHome: session.config.hanHome,
        });
        return {
          handled: true,
          output: `Curator checked ${res.checkedCount} skill(s); archived ${res.archived.length}${res.archived.length ? `: ${res.archived.map((s) => s.name).join(", ")}` : "."}`,
        };
      }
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

    case "theme": {
      const valid = ["dark", "light", "mono"] as const;
      if (!arg) return { handled: true, output: `Current theme: ${session.config.theme ?? "dark"}` };
      if (!valid.includes(arg as (typeof valid)[number])) {
        return { handled: true, output: `Invalid theme "${arg}". Use: ${valid.join(" | ")}` };
      }
      session.config.theme = arg as (typeof valid)[number];
      return { handled: true, setTheme: arg as (typeof valid)[number], output: `Theme set to: ${arg}` };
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
