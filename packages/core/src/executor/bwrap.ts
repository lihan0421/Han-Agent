import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sanitizeEnv, spawnWithGuards } from "./local.js";
import type { ExecRequest, ExecResult, Executor } from "./port.js";

function findBwrap(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return execFileSync("which", ["bwrap"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Linux bubblewrap (`bwrap`) sandbox adapter.
 * Mounts root read-only, binds workspace read-write, optionally unshares network.
 */
export class BwrapExecutor implements Executor {
  readonly name = "bwrap" as const;
  private readonly extraAllowEnv: string[];

  constructor(opts?: { allowEnvVars?: string[] }) {
    this.extraAllowEnv = opts?.allowEnvVars ?? [];
  }

  async isAvailable(): Promise<boolean> {
    return findBwrap() !== null;
  }

  run(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    const bwrap = findBwrap() ?? "bwrap";
    const workspaceRoot = fs.existsSync(req.workspaceRoot ?? req.cwd)
      ? fs.realpathSync(req.workspaceRoot ?? req.cwd)
      : path.resolve(req.workspaceRoot ?? req.cwd);

    const args = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--bind",
      workspaceRoot,
      workspaceRoot,
      "--chdir",
      req.cwd,
      "--die-with-parent",
    ];
    if (!req.allowNetwork) {
      args.push("--unshare-net");
    }
    args.push("--", "/bin/sh", "-c", req.command);

    return spawnWithGuards({
      bin: bwrap,
      args,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      env: sanitizeEnv(process.env, this.extraAllowEnv),
      executor: this.name,
      signal,
    });
  }
}
