import { execFile } from "node:child_process";
import fs from "node:fs";
import moduleApi from "node:module";
import path from "node:path";

export interface DiagnosticResult {
  ok: boolean;
  checker: string;
  output?: string;
}

function runExecFile(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ ok: true, output: (stdout || stderr).trim() });
        return;
      }
      resolve({ ok: false, output: (stderr || stdout || err.message).trim() });
    });
  });
}

/**
 * Lightweight post-edit syntax/diagnostic probe (3s timeout).
 * Gives instant feedback so the model fixes typos/syntax errors on the spot.
 */
export async function runPostEditDiagnostics(
  filePath: string,
  workspaceRoot: string,
  opts?: { timeoutMs?: number; customCommand?: string }
): Promise<DiagnosticResult | null> {
  const timeoutMs = opts?.timeoutMs ?? 3_000;
  const ext = path.extname(filePath).toLowerCase();

  if (opts?.customCommand) {
    const cmd = opts.customCommand.replaceAll("{file}", filePath);
    const res = await runExecFile("sh", ["-c", cmd], workspaceRoot, timeoutMs);
    return { ok: res.ok, checker: "custom", output: res.ok ? undefined : res.output };
  }

  if (ext === ".json") {
    try {
      JSON.parse(fs.readFileSync(filePath, "utf8"));
      return { ok: true, checker: "json-parse" };
    } catch (err) {
      return { ok: false, checker: "json-parse", output: String(err) };
    }
  }

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const res = await runExecFile(process.execPath, ["--check", filePath], workspaceRoot, timeoutMs);
    return { ok: res.ok, checker: "node --check", output: res.ok ? undefined : res.output };
  }

  if (ext === ".ts" || ext === ".mts") {
    const stripFn = (moduleApi as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes;
    if (typeof stripFn !== "function") return null;
    const origEmitWarning = process.emitWarning;
    // Suppress Node's one-time ExperimentalWarning for stripTypeScriptTypes during inline checks.
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      const msg = typeof warning === "string" ? warning : warning.message;
      if (msg.includes("stripTypeScriptTypes")) return;
      return (origEmitWarning as (...a: unknown[]) => void).call(process, warning, ...args);
    }) as typeof process.emitWarning;
    try {
      const src = fs.readFileSync(filePath, "utf8");
      stripFn(src);
      return { ok: true, checker: "stripTypeScriptTypes" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, checker: "stripTypeScriptTypes", output: msg };
    } finally {
      process.emitWarning = origEmitWarning;
    }
  }

  if (ext === ".py") {
    const res = await runExecFile("python3", ["-m", "py_compile", filePath], workspaceRoot, timeoutMs);
    return { ok: res.ok, checker: "py_compile", output: res.ok ? undefined : res.output };
  }

  return null;
}
