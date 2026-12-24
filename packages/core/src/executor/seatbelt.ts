import fs from "node:fs";
import path from "node:path";
import { sanitizeEnv, spawnWithGuards } from "./local.js";
import type { ExecRequest, ExecResult, Executor } from "./port.js";

const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

function escapeSexp(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function buildSeatbeltProfile(workspaceRoot: string, allowNetwork = false): string {
  const realWorkspace = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : path.resolve(workspaceRoot);
  const rules = [
    "(version 1)",
    "(allow default)",
    // Restrict file writes to workspace, /tmp, /private/tmp, /var/folders, and /dev/null.
    "(deny file-write*)",
    `(allow file-write* (subpath "${escapeSexp(realWorkspace)}"))`,
    '(allow file-write* (subpath "/tmp"))',
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/private/var/folders"))',
    '(allow file-write* (literal "/dev/null"))',
  ];
  if (!allowNetwork) {
    rules.push("(deny network*)");
  }
  return rules.join("\n");
}

/**
 * macOS Seatbelt OS-level sandbox adapter using `/usr/bin/sandbox-exec`.
 * Zero external dependencies — built into macOS.
 */
export class SeatbeltExecutor implements Executor {
  readonly name = "seatbelt" as const;
  private readonly extraAllowEnv: string[];

  constructor(opts?: { allowEnvVars?: string[] }) {
    this.extraAllowEnv = opts?.allowEnvVars ?? [];
  }

  async isAvailable(): Promise<boolean> {
    return process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC_PATH);
  }

  run(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    const workspaceRoot = req.workspaceRoot ?? req.cwd;
    const profile = buildSeatbeltProfile(workspaceRoot, req.allowNetwork ?? false);
    return spawnWithGuards({
      bin: SANDBOX_EXEC_PATH,
      args: ["-p", profile, "/bin/sh", "-c", req.command],
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      env: sanitizeEnv(process.env, this.extraAllowEnv),
      executor: this.name,
      signal,
    });
  }
}
