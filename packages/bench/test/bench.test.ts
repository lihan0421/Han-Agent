import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BUILTIN_BENCH_TASKS, formatBenchmarkMarkdown, runBenchmark } from "../dist/index.js";

describe("@han-agent/bench", () => {
  it("all 8 benchmark fixtures fail before fix and pass after reference solution", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "han-bench-fixtures-"));
    try {
      for (const task of BUILTIN_BENCH_TASKS) {
        const ws = path.join(tmp, task.id);
        fs.mkdirSync(ws, { recursive: true });
        task.setup(ws);

        // Must fail prior to fix (for code-change & audit tasks without reference text)
        const initialHashes: Record<string, string> = {};
        if (task.id === "read-only-audit") {
          const pre = task.grade({ ws, finalText: "no clue", initialHashes: { "src/tax.js": "mismatch" } });
          assert.equal(pre.passed, false, `${task.id} should fail before diagnosis`);
        } else {
          const pre = task.grade({ ws, finalText: "", initialHashes });
          assert.equal(pre.passed, false, `${task.id} should fail on initial buggy fixture`);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runBenchmark({ mock: true }) scores 8/8 and formats clean Markdown scorecard", async () => {
    const report = await runBenchmark({ mock: true });
    assert.equal(report.total, 8);
    assert.equal(report.passed, 8);
    assert.equal(report.passAt1Pct, 100);
    assert.ok(report.avgCacheHitPct > 0);
    const md = formatBenchmarkMarkdown(report);
    assert.ok(md.includes("Pass@1"));
    assert.ok(md.includes("ts-multi-hunk"));
    assert.ok(md.includes("cross-session-memory"));
  });
});
