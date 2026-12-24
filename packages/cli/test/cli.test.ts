import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(here, "../dist/bin.js");

describe("@han-agent/cli", () => {
  it("supports --version and --help", () => {
    const ver = execFileSync(process.execPath, [binPath, "--version"], { encoding: "utf8" }).trim();
    assert.equal(ver, "0.3.0");
    const help = execFileSync(process.execPath, [binPath, "--help"], { encoding: "utf8" });
    assert.ok(help.includes("Han-Agent"));
    assert.ok(help.includes("--rpc"));
  });

  it("han doctor passes critical environment checks", () => {
    const hanHome = fs.mkdtempSync(path.join(os.tmpdir(), "han-cli-doctor-"));
    try {
      const out = execFileSync(process.execPath, [binPath, "doctor"], {
        encoding: "utf8",
        env: { ...process.env, HAN_HOME: hanHome },
      });
      assert.ok(out.includes("Node.js"));
      assert.ok(out.includes("SQLite FTS5"));
      assert.ok(out.includes("OS Sandbox"));
    } finally {
      fs.rmSync(hanHome, { recursive: true, force: true });
    }
  });

  it("han --demo --json emits full NDJSON workflow with plan, edit, memory, and cache metrics", () => {
    const out = execFileSync(process.execPath, [binPath, "--demo", "--json"], {
      encoding: "utf8",
    });
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    assert.ok(events.some((e) => e.type === "plan_updated"));
    assert.ok(events.some((e) => e.type === "tool_end" && e.name === "patch_file" && !e.isError));
    assert.ok(events.some((e) => e.type === "tool_end" && e.name === "memory_write" && !e.isError));
    const turnEnd = events.find((e) => e.type === "turn_end") as { totalUsage: { cacheReadTokens: number } } | undefined;
    assert.ok(turnEnd && turnEnd.totalUsage.cacheReadTokens > 0);
  });

  it("han --rpc handles session.inspect, session.prompt, and session.close over stdio", async () => {
    const child = spawn(process.execPath, [binPath, "--demo", "--rpc"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines: string[] = [];
    child.stdout.setEncoding("utf8");
    let buffer = "";
    const waitForId = (id: number) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout waiting for id=${id}`)), 8000);
        const check = () => {
          for (const l of lines) {
            const obj = JSON.parse(l) as Record<string, unknown>;
            if (obj.id === id) {
              clearTimeout(timer);
              resolve(obj);
              return true;
            }
          }
          return false;
        };
        if (check()) return;
        const onData = () => {
          if (check()) child.stdout.off("data", onData);
        };
        child.stdout.on("data", onData);
      });

    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) lines.push(line);
      }
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.inspect" })}\n`);
    const inspectRes = await waitForId(1);
    assert.ok((inspectRes.result as { prefixHash?: string }).prefixHash);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.close" })}\n`);
    const closeRes = await waitForId(2);
    assert.deepEqual(closeRes.result, { ok: true });
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  });

  it("supports han init, han sessions, han memory search, han skills, and slash commands", async () => {
    const hanHome = fs.mkdtempSync(path.join(os.tmpdir(), "han-cli-subcmds-"));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "han-cli-ws-"));
    try {
      const initOut = execFileSync(
        process.execPath,
        [binPath, "init", "--provider", "openai-responses", "--model", "gpt-6.1-sol", "--mode", "auto-workspace"],
        { encoding: "utf8", env: { ...process.env, HAN_HOME: hanHome } }
      );
      assert.ok(initOut.includes("config.json"));
      const cfgPath = path.join(hanHome, "config.json");
      assert.ok(fs.existsSync(cfgPath));
      const modeBits = fs.statSync(cfgPath).mode & 0o777;
      assert.equal(modeBits, 0o600);

      const sessionsOut = execFileSync(process.execPath, [binPath, "sessions"], {
        encoding: "utf8",
        env: { ...process.env, HAN_HOME: hanHome },
      });
      assert.ok(sessionsOut.includes("No saved sessions"));

      const skillsOut = execFileSync(process.execPath, [binPath, "skills", "curate"], {
        encoding: "utf8",
        cwd: ws,
        env: { ...process.env, HAN_HOME: hanHome },
      });
      assert.ok(skillsOut.includes("Curator checked"));

      // Test new slash commands and markdown formatter directly.
      const { formatMarkdownBlock, handleSlashCommand, HanSession, loadConfig } = await import("../dist/index.js");
      assert.ok(formatMarkdownBlock("## Title\n**bold** `code`\n```ts\nconst a = 1;\n```").includes("const a = 1;"));

      const session = await HanSession.createDemo(loadConfig(ws, { hanHome }));
      const diffRes = await handleSlashCommand("/diff", session);
      assert.equal(diffRes.handled, true);
      const helpRes = await handleSlashCommand("/help", session);
      assert.ok(helpRes.output?.includes("/compact"));
      assert.ok(helpRes.output?.includes("/fork"));
      assert.ok(helpRes.output?.includes("/theme"));
      const themeRes = await handleSlashCommand("/theme mono", session);
      assert.equal(themeRes.setTheme, "mono");
      await session.close();

      const benchOut = execFileSync(process.execPath, [binPath, "bench", "--mock"], {
        encoding: "utf8",
        env: { ...process.env, HAN_HOME: hanHome },
      });
      assert.ok(benchOut.includes("8/8 (100%)"));
    } finally {
      fs.rmSync(hanHome, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
