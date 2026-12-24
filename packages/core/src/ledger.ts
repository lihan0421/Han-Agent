import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileCheckpoint } from "./events.js";

export interface LedgerEntry {
  mtimeMs: number;
  sha256: string;
  lineCount: number;
  readAtTurn: number;
}

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Atomic file write via temp file in same directory + rename.
 */
export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.han-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export interface StalenessCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Tracks files read by the agent to prevent silently clobbering external edits,
 * records checkpoints before every write, and supports atomic undo of the last edited turn.
 */
export class FileLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly checkpoints: FileCheckpoint[] = [];

  private normalize(filePath: string): string {
    return path.resolve(filePath);
  }

  recordRead(filePath: string, content: string, turn: number): LedgerEntry {
    const abs = this.normalize(filePath);
    const stat = fs.statSync(abs);
    const entry: LedgerEntry = {
      mtimeMs: stat.mtimeMs,
      sha256: sha256Text(content),
      lineCount: content.split("\n").length,
      readAtTurn: turn,
    };
    this.entries.set(abs, entry);
    return entry;
  }

  checkBeforeWrite(filePath: string, opts?: { allowCreate?: boolean }): StalenessCheckResult {
    const abs = this.normalize(filePath);
    const exists = fs.existsSync(abs);
    if (!exists) {
      if (opts?.allowCreate !== false) return { ok: true };
      return { ok: false, reason: `File does not exist: ${abs}` };
    }

    const entry = this.entries.get(abs);
    if (!entry) {
      return {
        ok: false,
        reason: `Staleness guard: "${filePath}" already exists on disk but has not been read in this session. Call read_file first before editing.`,
      };
    }

    const currentContent = fs.readFileSync(abs, "utf8");
    const currentHash = sha256Text(currentContent);
    if (currentHash !== entry.sha256) {
      return {
        ok: false,
        reason: `Staleness guard: "${filePath}" was modified externally since it was last read (turn ${entry.readAtTurn}). Call read_file again to inspect the latest version before overwriting.`,
      };
    }

    return { ok: true };
  }

  captureCheckpoint(filePath: string, turn: number): FileCheckpoint {
    const abs = this.normalize(filePath);
    const existed = fs.existsSync(abs);
    const previousContent = existed ? fs.readFileSync(abs, "utf8") : "";
    const checkpoint: FileCheckpoint = {
      path: abs,
      existed,
      previousContent,
      previousSha256: existed ? sha256Text(previousContent) : null,
      turn,
    };
    this.checkpoints.push(checkpoint);
    return checkpoint;
  }

  recordWrite(filePath: string, newContent: string, turn: number): void {
    const abs = this.normalize(filePath);
    const stat = fs.statSync(abs);
    this.entries.set(abs, {
      mtimeMs: stat.mtimeMs,
      sha256: sha256Text(newContent),
      lineCount: newContent.split("\n").length,
      readAtTurn: turn,
    });
  }

  loadCheckpoints(checkpoints: FileCheckpoint[]): void {
    this.checkpoints.length = 0;
    this.checkpoints.push(...checkpoints);
  }

  /**
   * Revert all edits from the most recent turn that produced a checkpoint.
   */
  undoLastTurn(): { undone: string[]; turn: number | null } {
    const last = this.checkpoints[this.checkpoints.length - 1];
    if (!last) return { undone: [], turn: null };

    const targetTurn = last.turn;
    const toRevert: FileCheckpoint[] = [];
    while (this.checkpoints.length > 0 && this.checkpoints[this.checkpoints.length - 1]!.turn === targetTurn) {
      toRevert.push(this.checkpoints.pop()!);
    }

    const undoneSet = new Set<string>();
    // Revert in reverse chronological order (LIFO).
    for (const cp of toRevert) {
      if (cp.existed) {
        atomicWriteFile(cp.path, cp.previousContent);
        const stat = fs.statSync(cp.path);
        this.entries.set(cp.path, {
          mtimeMs: stat.mtimeMs,
          sha256: cp.previousSha256 ?? sha256Text(cp.previousContent),
          lineCount: cp.previousContent.split("\n").length,
          readAtTurn: targetTurn,
        });
      } else {
        if (fs.existsSync(cp.path)) {
          fs.rmSync(cp.path, { force: true });
        }
        this.entries.delete(cp.path);
      }
      undoneSet.add(cp.path);
    }

    return { undone: [...undoneSet], turn: targetTurn };
  }
}
