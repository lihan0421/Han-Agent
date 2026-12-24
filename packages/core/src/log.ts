import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { foldEvents, type NewSessionEvent, type SessionEvent, type SessionState } from "./events.js";

export function getHanHome(): string {
  return process.env.HAN_HOME ? path.resolve(process.env.HAN_HOME) : path.join(os.homedir(), ".han");
}

export function generateSessionId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${stamp}-${rand}`;
}

export function getSessionsDir(hanHome = getHanHome()): string {
  return path.join(hanHome, "sessions");
}

export function getSessionFilePath(sessionId: string, hanHome = getHanHome()): string {
  return path.join(getSessionsDir(hanHome), `${sessionId}.jsonl`);
}

export function listSessionIds(hanHome = getHanHome()): string[] {
  const dir = getSessionsDir(hanHome);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.slice(0, -6))
    .sort()
    .reverse();
}

export type EventListener = (event: SessionEvent) => void;

/**
 * Append-only JSONL event log — the single source of truth for session state,
 * resume, replay, undo checkpoints, and FTS5 index rebuilding.
 */
export class SessionLog {
  readonly sessionId: string;
  readonly filePath: string;
  private events: SessionEvent[] = [];
  private nextId = 1;
  private listeners: EventListener[] = [];

  constructor(sessionId: string, hanHome = getHanHome()) {
    this.sessionId = sessionId;
    this.filePath = getSessionFilePath(sessionId, hanHome);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (fs.existsSync(this.filePath)) {
      this.events = SessionLog.readFile(this.filePath);
      const maxId = this.events.reduce((acc, e) => Math.max(acc, e.id), 0);
      this.nextId = maxId + 1;
    }
  }

  static readFile(filePath: string): SessionEvent[] {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const out: SessionEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as SessionEvent);
      } catch {
        // Ignore truncated trailing line from a hard crash.
      }
    }
    return out;
  }

  onAppend(listener: EventListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  append<T extends NewSessionEvent>(partial: T): SessionEvent {
    const event = {
      ...partial,
      id: this.nextId++,
      ts: new Date().toISOString(),
    } as SessionEvent;
    fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    this.events.push(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Indexing or observer failures must never break the main append-only log.
      }
    }
    return event;
  }

  getEvents(): readonly SessionEvent[] {
    return this.events;
  }

  getState(): SessionState {
    return foldEvents(this.events);
  }
}
