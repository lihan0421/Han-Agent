import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getHanHome,
  getSessionsDir,
  SessionLog,
  type SessionEvent,
} from "@han-agent/core";

export interface SearchHit {
  sessionId: string;
  eventId: number;
  ts: string;
  eventType: string;
  workspaceRoot: string;
  snippet: string;
  score: number;
}

export interface SkillStatRow {
  skillName: string;
  scope: "global" | "project";
  useCount: number;
  lastUsedAt: string;
}

/**
 * Escape punctuation/operators for SQLite FTS5 MATCH queries so inputs like
 * "foo-bar:baz", "C++", or unmatched quotes never throw SQLITE_ERROR.
 */
export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'()*:^~+-]/g, " ").trim())
    .flatMap((t) => t.split(/\s+/))
    .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t));

  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

function extractIndexableText(event: SessionEvent): string | null {
  switch (event.type) {
    case "user_msg":
      return event.text;
    case "steer_msg":
      return event.text;
    case "assistant_msg":
      return event.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim() || null;
    case "tool_result":
      return event.content.slice(0, 4000);
    case "compaction":
      return event.summary;
    default:
      return null;
  }
}

/**
 * Zero-native-addon SQLite FTS5 memory store powered by Node's built-in `node:sqlite`.
 * JSONL remains the single source of truth; state.db can always be deleted and rebuilt.
 */
export class MemoryStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private sessionWorkspaceCache = new Map<string, string>();

  constructor(hanHome = getHanHome()) {
    fs.mkdirSync(hanHome, { recursive: true });
    this.dbPath = path.join(hanHome, "state.db");
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events_meta (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_id INTEGER NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(session_id, event_id)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        body,
        content='events_meta',
        content_rowid='rowid',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS events_meta_ai AFTER INSERT ON events_meta BEGIN
        INSERT INTO events_fts(rowid, body) VALUES (new.rowid, new.body);
      END;

      CREATE TRIGGER IF NOT EXISTS events_meta_ad AFTER DELETE ON events_meta BEGIN
        INSERT INTO events_fts(events_fts, rowid, body) VALUES('delete', old.rowid, old.body);
      END;

      CREATE TABLE IF NOT EXISTS skill_stats (
        skill_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NOT NULL,
        PRIMARY KEY(skill_name, scope)
      );

      CREATE TABLE IF NOT EXISTS curator_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  indexEvent(sessionId: string, workspaceRoot: string, event: SessionEvent): void {
    if (event.type === "session_start") {
      this.sessionWorkspaceCache.set(sessionId, event.workspaceRoot);
      return;
    }
    const body = extractIndexableText(event);
    if (!body) return;
    const ws = workspaceRoot || this.sessionWorkspaceCache.get(sessionId) || "";
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO events_meta (session_id, event_id, ts, event_type, workspace_root, body)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(sessionId, event.id, event.ts, event.type, ws, body);
  }

  search(
    rawQuery: string,
    opts?: { workspaceRoot?: string; projectOnly?: boolean; limit?: number }
  ): SearchHit[] {
    const ftsQuery = sanitizeFtsQuery(rawQuery);
    if (!ftsQuery) return [];
    const limit = Math.min(Math.max(opts?.limit ?? 8, 1), 30);

    if (opts?.projectOnly && opts.workspaceRoot) {
      const stmt = this.db.prepare(`
        SELECT m.session_id, m.event_id, m.ts, m.event_type, m.workspace_root,
               snippet(events_fts, 0, '[', ']', '...', 18) AS snip,
               bm25(events_fts) AS score
        FROM events_fts
        JOIN events_meta m ON m.rowid = events_fts.rowid
        WHERE events_fts MATCH ? AND m.workspace_root = ?
        ORDER BY bm25(events_fts)
        LIMIT ?
      `);
      const rows = stmt.all(ftsQuery, opts.workspaceRoot, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        sessionId: String(r.session_id),
        eventId: Number(r.event_id),
        ts: String(r.ts),
        eventType: String(r.event_type),
        workspaceRoot: String(r.workspace_root),
        snippet: String(r.snip ?? ""),
        score: Number(r.score ?? 0),
      }));
    }

    const stmt = this.db.prepare(`
      SELECT m.session_id, m.event_id, m.ts, m.event_type, m.workspace_root,
             snippet(events_fts, 0, '[', ']', '...', 18) AS snip,
             bm25(events_fts) AS score
      FROM events_fts
      JOIN events_meta m ON m.rowid = events_fts.rowid
      WHERE events_fts MATCH ?
      ORDER BY bm25(events_fts)
      LIMIT ?
    `);
    const rows = stmt.all(ftsQuery, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      eventId: Number(r.event_id),
      ts: String(r.ts),
      eventType: String(r.event_type),
      workspaceRoot: String(r.workspace_root),
      snippet: String(r.snip ?? ""),
      score: Number(r.score ?? 0),
    }));
  }

  /**
   * Rebuild FTS5 index completely from all append-only JSONL logs under `<hanHome>/sessions/`.
   */
  rebuildFromJsonl(hanHome = getHanHome()): { sessions: number; eventsIndexed: number } {
    const dir = getSessionsDir(hanHome);
    this.db.exec("DELETE FROM events_meta;");
    this.db.exec("INSERT INTO events_fts(events_fts) VALUES('rebuild');");
    this.sessionWorkspaceCache.clear();

    if (!fs.existsSync(dir)) return { sessions: 0, eventsIndexed: 0 };
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    let eventsIndexed = 0;

    for (const file of files) {
      const sessionId = file.slice(0, -6);
      const events = SessionLog.readFile(path.join(dir, file));
      let ws = "";
      for (const ev of events) {
        if (ev.type === "session_start") {
          ws = ev.workspaceRoot;
          this.sessionWorkspaceCache.set(sessionId, ws);
        } else if (extractIndexableText(ev)) {
          this.indexEvent(sessionId, ws, ev);
          eventsIndexed++;
        }
      }
    }
    return { sessions: files.length, eventsIndexed };
  }

  recordSkillUse(skillName: string, scope: "global" | "project", nowIso = new Date().toISOString()): void {
    const stmt = this.db.prepare(`
      INSERT INTO skill_stats (skill_name, scope, use_count, last_used_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(skill_name, scope) DO UPDATE SET
        use_count = use_count + 1,
        last_used_at = excluded.last_used_at
    `);
    stmt.run(skillName, scope, nowIso);
  }

  getSkillStats(): SkillStatRow[] {
    const rows = this.db
      .prepare("SELECT skill_name, scope, use_count, last_used_at FROM skill_stats")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      skillName: String(r.skill_name),
      scope: (r.scope === "project" ? "project" : "global"),
      useCount: Number(r.use_count ?? 0),
      lastUsedAt: String(r.last_used_at),
    }));
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM curator_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO curator_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }
}
