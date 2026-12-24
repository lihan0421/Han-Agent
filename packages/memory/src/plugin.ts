import {
  getHanHome,
  type SessionHook,
  type StaticSection,
  type Tool,
} from "@han-agent/core";
import { appendMemory, buildMemoryStaticSections } from "./profile.js";
import { archiveSkill, formatSkillsIndex, listArchivedSkills, readSkillFull, restoreSkill, saveSkill, scanSkills } from "./skills.js";
import { MemoryStore } from "./store-sqlite.js";

export interface MemoryPluginOptions {
  workspaceRoot: string;
  sessionId: string;
  hanHome?: string;
  store?: MemoryStore;
}

export interface MemoryPlugin extends SessionHook {
  readonly store: MemoryStore;
  close(): void;
}

export function createMemoryPlugin(opts: MemoryPluginOptions): MemoryPlugin {
  const hanHome = opts.hanHome ?? getHanHome();
  const ownsStore = !opts.store;
  const store = opts.store ?? new MemoryStore(hanHome);

  const memoryWriteTool: Tool = {
    definition: {
      name: "memory_write",
      description:
        "Save a durable preference (scope=user -> ~/.han/USER.md) or project fact (scope=project -> .han/MEMORY.md). Screened for secrets/injection. Deferred to next session to keep prompt cache stable.",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["user", "project"] },
          section: { type: "string", description: "Markdown section heading, e.g. Preferences or Build." },
          content: { type: "string", description: "Concise single fact or rule." },
        },
        required: ["scope", "section", "content"],
      },
    },
    async execute(input) {
      const scope = input.scope === "user" ? "user" : "project";
      const res = appendMemory({
        scope,
        section: String(input.section ?? "Notes"),
        content: String(input.content ?? ""),
        workspaceRoot: opts.workspaceRoot,
        hanHome,
      });
      return { content: res.reason, isError: !res.saved };
    },
  };

  const skillReadTool: Tool = {
    readOnly: true,
    definition: {
      name: "skill_read",
      description: "Load the full unpaginated SKILL.md instructions for a named skill.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill slug from the available skills index." },
        },
        required: ["name"],
      },
    },
    async execute(input) {
      const name = String(input.name ?? "").trim();
      const doc = readSkillFull(name, opts.workspaceRoot, hanHome);
      if (!doc) {
        return { content: `Skill "${name}" not found.`, isError: true };
      }
      try {
        store.recordSkillUse(doc.name, doc.scope);
      } catch {
        // non-fatal
      }
      return {
        content: `[SKILL ${doc.name} | scope=${doc.scope} | path=${doc.filePath}]\n\n${doc.body}`,
      };
    },
  };

  const sessionSearchTool: Tool = {
    readOnly: true,
    definition: {
      name: "session_search",
      description: "Search past conversations and tool outputs using local SQLite FTS5 full-text recall.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords to search." },
          projectOnly: { type: "boolean", description: "Limit results to current workspace." },
          limit: { type: "integer", description: "Maximum results (default 8)." },
        },
        required: ["query"],
      },
    },
    async execute(input) {
      const query = String(input.query ?? "");
      const hits = store.search(query, {
        workspaceRoot: opts.workspaceRoot,
        projectOnly: Boolean(input.projectOnly),
        limit: input.limit ? Number(input.limit) : 8,
      });
      if (hits.length === 0) {
        return { content: `No historical sessions matched "${query}".` };
      }
      const lines = hits.map(
        (h) => `- [${h.ts.slice(0, 10)} | session=${h.sessionId} | ${h.eventType}] ${h.snippet}`
      );
      return { content: `Found ${hits.length} historical match(es):\n${lines.join("\n")}` };
    },
  };

  const skillManageTool: Tool = {
    definition: {
      name: "skill_manage",
      description: "Save, archive (soft-delete to .archive/), restore, or list reusable SKILL.md entries.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["save", "archive", "restore", "list_archived"] },
          name: { type: "string" },
          description: { type: "string" },
          body: { type: "string" },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["action"],
      },
    },
    async execute(input) {
      const action = String(input.action ?? "");
      const scope = input.scope === "global" ? "global" : "project";
      if (action === "list_archived") {
        const list = listArchivedSkills(opts.workspaceRoot, hanHome);
        return {
          content:
            list.length === 0
              ? "No archived skills."
              : list.map((s) => `- ${s.name} [${s.scope}] (${s.archivePath})`).join("\n"),
        };
      }
      if (action === "save") {
        const res = saveSkill({
          name: String(input.name ?? ""),
          description: String(input.description ?? ""),
          body: String(input.body ?? ""),
          scope,
          workspaceRoot: opts.workspaceRoot,
          hanHome,
        });
        return { content: res.reason, isError: !res.saved };
      }
      if (action === "archive") {
        const res = archiveSkill(String(input.name ?? ""), scope, opts.workspaceRoot, hanHome);
        return { content: res.reason, isError: !res.archived };
      }
      if (action === "restore") {
        const res = restoreSkill(String(input.name ?? ""), scope, opts.workspaceRoot, hanHome);
        return { content: res.reason, isError: !res.restored };
      }
      return { content: `Unknown skill_manage action: ${action}`, isError: true };
    },
  };

  return {
    name: "memory",
    store,
    getStaticSections(): StaticSection[] {
      const sections = buildMemoryStaticSections(opts.workspaceRoot, hanHome);
      const skills = scanSkills(opts.workspaceRoot, hanHome);
      const skillIndex = formatSkillsIndex(skills);
      if (skillIndex) {
        sections.push({ label: "skills_index", content: skillIndex });
      }
      return sections;
    },
    getTools(): Tool[] {
      return [memoryWriteTool, skillReadTool, sessionSearchTool, skillManageTool];
    },
    onEventAppended(event) {
      try {
        store.indexEvent(opts.sessionId, opts.workspaceRoot, event);
      } catch {
        // Resilient indexing: SQLite hiccups never crash the JSONL loop.
      }
    },
    close() {
      if (ownsStore) store.close();
    },
  };
}
