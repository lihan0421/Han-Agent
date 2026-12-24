import crypto from "node:crypto";
import { canonicalJson } from "./prompt.js";

export type LoopGuardResult =
  | { action: "allow" }
  | { action: "warn"; pattern: string; message: string }
  | { action: "halt"; pattern: string; message: string };

/**
 * Detects repetitive stalls:
 *  - Identical call repeated >= 3 times consecutively
 *  - Period-2 cycle (A, B, A, B) repeated 2 times
 *  - Period-3 cycle (A, B, C, A, B, C) repeated 2 times
 * First trigger emits a corrective "warn" message; second trigger emits "halt".
 */
export class LoopGuard {
  private readonly history: Array<{ fingerprint: string; name: string }> = [];
  private warned = false;
  private readonly maxIdentical: number;
  private readonly maxWindow: number;

  constructor(opts?: { maxIdentical?: number; maxWindow?: number }) {
    this.maxIdentical = opts?.maxIdentical ?? 3;
    this.maxWindow = opts?.maxWindow ?? 24;
  }

  private fingerprint(name: string, input: Record<string, unknown>): string {
    return crypto
      .createHash("sha256")
      .update(`${name}:${canonicalJson(input)}`)
      .digest("hex")
      .slice(0, 16);
  }

  reset(): void {
    this.history.length = 0;
    this.warned = false;
  }

  record(name: string, input: Record<string, unknown>): LoopGuardResult {
    const fp = this.fingerprint(name, input);
    this.history.push({ fingerprint: fp, name });
    if (this.history.length > this.maxWindow) {
      this.history.shift();
    }

    const pattern = this.detectPattern();
    if (!pattern) return { action: "allow" };

    if (!this.warned) {
      this.warned = true;
      return {
        action: "warn",
        pattern,
        message: `[LOOP GUARD WARNING] Detected ${pattern}. Stop repeating the exact same call(s). Change strategy, inspect full context, or explain the blocker to the user.`,
      };
    }

    return {
      action: "halt",
      pattern,
      message: `[LOOP GUARD HALT] Repeated ${pattern} persisted after warning. Halting automatic tool loop and handing control back to the user.`,
    };
  }

  private detectPattern(): string | null {
    const len = this.history.length;

    // Rule 1: Identical consecutive calls.
    if (len >= this.maxIdentical) {
      const target = this.history[len - 1]!.fingerprint;
      let identical = true;
      for (let i = 2; i <= this.maxIdentical; i++) {
        if (this.history[len - i]!.fingerprint !== target) {
          identical = false;
          break;
        }
      }
      if (identical) {
        return `identical call loop (${this.history[len - 1]!.name} x${this.maxIdentical})`;
      }
    }

    // Rule 2: Periodic cycle (period 2: A,B,A,B; period 3: A,B,C,A,B,C).
    for (const period of [2, 3]) {
      if (len >= period * 2) {
        let cycleMatch = true;
        const distinct = new Set<string>();
        for (let i = 0; i < period; i++) {
          const a = this.history[len - 1 - i]!.fingerprint;
          const b = this.history[len - 1 - i - period]!.fingerprint;
          distinct.add(a);
          if (a !== b) {
            cycleMatch = false;
            break;
          }
        }
        if (cycleMatch && distinct.size >= 2) {
          const names = this.history
            .slice(len - period)
            .map((h) => h.name)
            .join(" -> ");
          return `cycle oscillation (${names} repeated)`;
        }
      }
    }

    return null;
  }
}
