import type { SessionEvent, SessionState } from "./events.js";
import type { StaticSection } from "./prompt.js";
import type { Tool } from "./tools/types.js";

/**
 * Extension contract implemented by @han-agent/memory (and future v0.2 @han-agent/mcp / @han-agent/team).
 * Keeps @han-agent/core completely lean and SQLite-free.
 */
export interface SessionHook {
  readonly name: string;
  /** Snapshot static prompt sections ONCE at session start (cache-safe). */
  getStaticSections?(): Promise<StaticSection[]> | StaticSection[];
  /** Provide additional tools (sorted into FrozenPrefix once at session start). */
  getTools?(): Tool[];
  /** Called after every event is persisted to JSONL. Errors are swallowed to protect core loop. */
  onEventAppended?(event: SessionEvent): void;
  /** Called when session ends cleanly. */
  onSessionEnd?(state: SessionState): Promise<void> | void;
}
