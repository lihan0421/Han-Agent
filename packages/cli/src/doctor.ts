import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BwrapExecutor, SeatbeltExecutor } from "@han-agent/core";
import type { HanConfig } from "./config.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function commandVersion(bin: string, args: string[]): string | null {
  try {
    return execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n")[0] ?? null;
  } catch {
    return null;
  }
}

export async function runDoctor(config: HanConfig): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const checks: DoctorCheck[] = [];

  // 1. Node version >= 22.13
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  checks.push({
    name: "Node.js",
    ok: nodeOk,
    detail: nodeOk
      ? `v${process.versions.node} (>= 22.13.0)`
      : `v${process.versions.node} — upgrade to Node >= 22.13.0`,
  });

  // 2. node:sqlite + FTS5
  let sqliteOk = false;
  let sqliteDetail = "";
  try {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(body); INSERT INTO t VALUES ('han ok');");
    const rows = db.prepare("SELECT body FROM t WHERE t MATCH ?").all("han");
    db.close();
    sqliteOk = rows.length === 1;
    sqliteDetail = "Built-in node:sqlite + FTS5 operational (zero native addons)";
  } catch (err) {
    sqliteDetail = `Failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  checks.push({ name: "SQLite FTS5", ok: sqliteOk, detail: sqliteDetail });

  // 3. HAN_HOME writability
  let homeOk = false;
  try {
    fs.mkdirSync(config.hanHome, { recursive: true });
    const probe = path.join(config.hanHome, ".doctor-probe");
    fs.writeFileSync(probe, "ok", "utf8");
    fs.rmSync(probe, { force: true });
    homeOk = true;
  } catch {
    homeOk = false;
  }
  checks.push({
    name: "HAN_HOME",
    ok: homeOk,
    detail: homeOk ? `${config.hanHome} (writable)` : `${config.hanHome} (not writable)`,
  });

  // 4. git & ripgrep
  const gitVer = commandVersion("git", ["--version"]);
  checks.push({ name: "git", ok: Boolean(gitVer), detail: gitVer ?? "not found (optional)" });

  const rgVer = commandVersion("rg", ["--version"]);
  checks.push({
    name: "ripgrep (rg)",
    ok: Boolean(rgVer),
    detail: rgVer ?? "not found (will use Node fallback search)",
  });

  // 5. OS sandbox availability
  const sb = new SeatbeltExecutor();
  const bw = new BwrapExecutor();
  const sbOk = await sb.isAvailable();
  const bwOk = await bw.isAvailable();
  checks.push({
    name: "OS Sandbox",
    ok: true,
    detail: sbOk
      ? "macOS Seatbelt (/usr/bin/sandbox-exec) available"
      : bwOk
        ? "Linux bubblewrap (bwrap) available"
        : "local executor only (no OS sandbox detected)",
  });

  // 6. Provider configuration (informational — does not fail doctor if running offline/demo)
  const hasKey = Boolean(config.apiKey) || config.provider === "mock" || Boolean(config.baseURL);
  checks.push({
    name: "Provider",
    ok: true,
    detail: hasKey
      ? `${config.provider} / ${config.model}${config.auxModel ? ` (aux: ${config.auxModel})` : ""}`
      : `${config.provider} / ${config.model} (no API key set — export ANTHROPIC_API_KEY / OPENAI_API_KEY or run --demo)`,
  });

  const criticalOk = nodeOk && sqliteOk && homeOk;
  return { ok: criticalOk, checks };
}
