import { spawn } from "node:child_process";
import type { ExecRequest, ExecResult, Executor, ExecutorName } from "./port.js";

const SENSITIVE_ENV_RE = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
const DEFAULT_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "PWD",
  "NODE_ENV",
  "CI",
  "EDITOR",
  "COLORTERM",
]);

export function sanitizeEnv(
  source: NodeJS.ProcessEnv = process.env,
  extraAllowlist: string[] = []
): Record<string, string> {
  const allow = new Set([...DEFAULT_ENV_ALLOWLIST, ...extraAllowlist]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (allow.has(k)) {
      out[k] = v;
      continue;
    }
    if (SENSITIVE_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface SpawnCommandOptions {
  bin: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
  executor: ExecutorName;
  maxCaptureBytes?: number;
  signal?: AbortSignal;
}

export function spawnWithGuards(opts: SpawnCommandOptions): Promise<ExecResult> {
  const maxBytes = opts.maxCaptureBytes ?? 2 * 1024 * 1024;
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "Aborted before start",
        timedOut: false,
        aborted: true,
        executor: opts.executor,
      });
      return;
    }

    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let killEscalation: NodeJS.Timeout | undefined;

    const killGroup = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        // already exited
      }
      killEscalation = setTimeout(() => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, 2_000);
      killEscalation.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const done = (exitCode: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr, timedOut, aborted, executor: opts.executor });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < maxBytes) {
        const take = chunk.subarray(0, maxBytes - outBytes);
        stdout += take.toString("utf8");
        outBytes += take.length;
        if (outBytes >= maxBytes) stdout += "\n...[stdout buffer capped at 2MB]";
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        const take = chunk.subarray(0, maxBytes - errBytes);
        stderr += take.toString("utf8");
        errBytes += take.length;
        if (errBytes >= maxBytes) stderr += "\n...[stderr buffer capped at 2MB]";
      }
    });

    child.on("error", (err) => {
      stderr += err.message;
      done(1);
    });

    child.on("close", (code) => {
      done(code);
    });
  });
}

export class LocalExecutor implements Executor {
  readonly name = "local" as const;
  private readonly extraAllowEnv: string[];

  constructor(opts?: { allowEnvVars?: string[] }) {
    this.extraAllowEnv = opts?.allowEnvVars ?? [];
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  run(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    return spawnWithGuards({
      bin: process.env.SHELL || "/bin/sh",
      args: ["-c", req.command],
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      env: sanitizeEnv(process.env, this.extraAllowEnv),
      executor: this.name,
      signal,
    });
  }
}
