import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { maybeRunScheduledCurator, MemoryStore, saveSkill } from "../dist/index.js";

describe("@han-agent/memory benchmarks & scheduled curator", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-mem-bench-"));
  const hanHome = path.join(tmpRoot, "han-home");
  const ws = path.join(tmpRoot, "ws");
  fs.mkdirSync(hanHome, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("indexes 1,000 events into SQLite FTS5 and searches with p95 < 50ms", () => {
    const store = new MemoryStore(hanHome);
    for (let i = 0; i < 1000; i++) {
      const unique = i === 742 ? " needle_quantum_falcon_99 " : " ";
      store.indexEvent(`s-${i % 10}`, ws, {
        id: i + 1,
        ts: new Date().toISOString(),
        type: "user_msg",
        turn: i + 1,
        text: `Event #${i}:${unique}investigating typescript bundler cache miss and retry backoff logic.`,
      });
    }

    const durations: number[] = [];
    for (let q = 0; q < 20; q++) {
      const start = performance.now();
      const hits = store.search("needle_quantum_falcon_99", { projectOnly: true, workspaceRoot: ws });
      durations.push(performance.now() - start);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.eventId, 743);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    assert.ok(p95 < 50, `Expected FTS5 search p95 < 50ms, got ${p95.toFixed(2)}ms`);
    store.close();
  });

  it("maybeRunScheduledCurator skips within intervalDays and archives stale skills once due", () => {
    const store = new MemoryStore(hanHome);
    saveSkill({
      name: "old-deploy",
      description: "Legacy deploy guide",
      body: "Old steps",
      scope: "project",
      workspaceRoot: ws,
      hanHome,
    });
    store.recordSkillUse("old-deploy", "project", "2020-01-01T00:00:00.000Z");

    const now = Date.parse("2026-12-24T00:00:00.000Z");
    const first = maybeRunScheduledCurator({ store, workspaceRoot: ws, hanHome, intervalDays: 7, nowMs: now });
    assert.ok(first && first.archived.length === 1);

    // Calling again 1 day later must skip.
    const skipped = maybeRunScheduledCurator({
      store,
      workspaceRoot: ws,
      hanHome,
      intervalDays: 7,
      nowMs: now + 24 * 3600 * 1000,
    });
    assert.equal(skipped, null);
    store.close();
  });
});
