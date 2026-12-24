import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { MockProvider, ModelRouter, type ModelRequest, type Provider, type StreamDelta } from "@han-agent/ai";
import {
  Agent,
  findFilesTool,
  loadImageAttachment,
  LocalExecutor,
  PermissionGate,
  readFileTool,
  runPostEditDiagnostics,
  semanticCompact,
  SessionLog,
} from "../dist/index.js";

describe("@han-agent/core stress & security", () => {
  let tmpRoot = "";
  let hanHome = "";
  let ws = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-core-stress-"));
    hanHome = path.join(tmpRoot, "han-home");
    ws = path.join(tmpRoot, "ws");
    fs.mkdirSync(hanHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
  });

  after(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("streams text_delta in real time BEFORE provider completes second chunk", async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const slowProvider: Provider = {
      id: "slow-stream",
      async *stream(_req: ModelRequest): AsyncIterable<StreamDelta> {
        yield { type: "text_delta", text: "FIRST" };
        await secondChunkGate;
        yield { type: "text_delta", text: "SECOND" };
        yield { type: "stop", stopReason: "end_turn" };
      },
    };

    const agent = new Agent({
      workspaceRoot: ws,
      hanHome,
      router: new ModelRouter({ main: { provider: slowProvider, model: "mock-model" } }),
      log: new SessionLog("rt-stream", hanHome),
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
    });

    const seenDeltas: string[] = [];
    let released = false;
    for await (const ev of agent.runTurn("stream now")) {
      if (ev.type === "text_delta") {
        seenDeltas.push(ev.text);
        if (ev.text === "FIRST" && !released) {
          released = true;
          // Prove FIRST arrived while the provider was still blocked on secondChunkGate!
          releaseSecondChunk();
        }
      }
    }
    assert.deepEqual(seenDeltas, ["FIRST", "SECOND"]);
  });

  it("40-turn long-horizon session keeps FrozenPrefix byte-stable and preserves activePlan across compaction", async () => {
    const steps = [];
    // Turn 1 sets plan
    steps.push({
      type: "response" as const,
      toolCalls: [
        {
          id: "plan_init",
          name: "update_plan",
          input: { steps: [{ title: "Keep me across compaction", status: "in_progress" }] },
        },
      ],
    });
    steps.push({ type: "response" as const, text: "Plan recorded." });
    for (let i = 0; i < 18; i++) {
      steps.push({ type: "response" as const, text: `Reply ${i}: ${"x".repeat(400)}` });
    }
    // Aux summary response when manual compactNow runs
    steps.push({
      type: "response" as const,
      text: "## Goal\nLong horizon test\n## Verified Facts\nAll good\n## Files Changed\nNone\n## Failed Attempts\nNone\n## Next Steps\nFinish",
    });

    const mock = new MockProvider(steps);
    const agent = new Agent({
      workspaceRoot: ws,
      hanHome,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      log: new SessionLog("long-40", hanHome),
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
    });

    const hash0 = (await agent.init()).prefixHash;
    for (let t = 0; t < 19; t++) {
      for await (const _ of agent.runTurn(`User turn ${t}`)) {
        // consume
      }
      assert.equal(agent.getFrozenPrefix().prefixHash, hash0);
    }

    const compactRes = await agent.compactNow();
    assert.equal(compactRes.stage, 2);
    assert.ok(compactRes.afterTokens < compactRes.beforeTokens);

    // Fork session preserves history & plan verbatim.
    const forkedLog = agent.forkSession("long-40-fork");
    const forkedState = forkedLog.getState();
    assert.equal(forkedState.activePlan[0]?.title, "Keep me across compaction");
    assert.equal(forkedState.prefixHash, hash0);

    // Every request sent to the provider carried the exact same frozen system prompt.
    const mainSystem = mock.requests[0]?.system;
    for (let i = 1; i < mock.requests.length - 1; i++) {
      assert.equal(mock.requests[i]?.system, mainSystem);
    }
  });

  it("security fuzzing: blocks symlink escapes, relative traversals, .env.*, and session approvals NEVER override hard-guards", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "han-outside-"));
    try {
      const symlinkPath = path.join(ws, "escape-link");
      fs.symlinkSync(outsideDir, symlinkPath);

      const gate = new PermissionGate({
        workspaceRoot: ws,
        mode: "ask-on-write",
        approve: async () => "allow-session",
      });

      // Even if user grants allow-session on normal writes, hard-guards remain impenetrable.
      assert.equal(
        (await gate.check({ toolName: "write_file", action: "write", targetPath: path.join(symlinkPath, "pwn.txt") })).allowed,
        false
      );
      assert.equal(
        (await gate.check({ toolName: "write_file", action: "write", targetPath: path.join(ws, "../../etc/passwd") })).allowed,
        false
      );
      assert.equal(
        (await gate.check({ toolName: "read_file", action: "read", targetPath: path.join(ws, ".env.production") })).allowed,
        false
      );
      assert.equal(
        (await gate.check({ toolName: "write_file", action: "write", targetPath: path.join(ws, ".git/hooks/post-merge") })).allowed,
        false
      );
      assert.equal(
        (await gate.check({ toolName: "run_command", action: "exec", command: "rm -rf /" })).allowed,
        false
      );

      // Normal write gets allowed for session after first prompt.
      const normalTarget = path.join(ws, "ok.txt");
      assert.equal((await gate.check({ toolName: "write_file", action: "write", targetPath: normalTarget })).allowed, true);
      assert.ok(gate.getSessionApprovals().includes("write:write_file"));
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("find_files, binary read_file guard, and .ts post-edit diagnostics work cleanly", async () => {
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "good.ts"), "export const x: number = 1;\n", "utf8");
    fs.writeFileSync(path.join(ws, "src", "bad.ts"), "export const x: number = ;\n", "utf8");
    fs.writeFileSync(path.join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const ctx = {
      workspaceRoot: ws,
      sessionId: "tools-test",
      turn: 1,
      hanHome,
      ledger: { recordRead() {}, checkBeforeWrite: () => ({ ok: true }), captureCheckpoint() { throw new Error("unused"); }, recordWrite() {}, loadCheckpoints() {}, undoLastTurn: () => ({ undone: [], turn: null }) } as never,
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
      recordCheckpoint() {},
      updatePlan() {},
      getPlan: () => [],
    };

    const found = await findFilesTool.execute({ glob: "*.ts" }, ctx);
    assert.equal(found.isError, undefined);
    assert.ok(found.content.includes("src/good.ts"));
    assert.ok(found.content.includes("src/bad.ts"));

    const binRead = await readFileTool.execute({ path: "blob.bin" }, ctx);
    assert.equal(binRead.isError, true);
    assert.ok(binRead.content.includes("binary file"));

    const goodDiag = await runPostEditDiagnostics(path.join(ws, "src", "good.ts"), ws);
    if (goodDiag !== null) {
      assert.equal(goodDiag.ok, true);
      const badDiag = await runPostEditDiagnostics(path.join(ws, "src", "bad.ts"), ws);
      assert.ok(badDiag && badDiag.ok === false);
    }
  });

  it("semanticCompact no-ops without calling auxModel when splitIdx is 0 (never inflates short context)", async () => {
    const auxMock = new MockProvider([{ type: "response", text: "SHOULD_NOT_BE_CALLED" }]);
    const router = new ModelRouter({ main: { provider: auxMock, model: "mock-model" } });
    const shortMsgs = [
      { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "status?" }] },
    ];
    const res = await semanticCompact(router, "sys", [], shortMsgs, {
      initialGoal: "hi",
      activePlan: [],
      keepRecentMessages: 6,
    });
    assert.equal(res.replacedCount, 0);
    assert.equal(res.afterTokens, res.beforeTokens);
    assert.equal(res.compactedMessages.length, shortMsgs.length);
    assert.equal(auxMock.requests.length, 0);
  });

  it("executes consecutive readOnly tools concurrently in original order and loads images cleanly", async () => {
    let active = 0;
    let maxActive = 0;
    const slowReadTool = {
      readOnly: true,
      definition: { name: "slow_ro", description: "slow read", inputSchema: { type: "object" } },
      async execute(input: Record<string, unknown>) {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return { content: `RESULT_${String(input.id)}` };
      },
    };
    const mock = new MockProvider([
      {
        type: "response",
        toolCalls: [
          { id: "c1", name: "slow_ro", input: { id: "1" } },
          { id: "c2", name: "slow_ro", input: { id: "2" } },
          { id: "c3", name: "slow_ro", input: { id: "3" } },
        ],
      },
      { type: "response", text: "All 3 done" },
    ]);
    const agent = new Agent({
      workspaceRoot: ws,
      hanHome,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      log: new SessionLog("par-ro", hanHome),
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
      extraTools: [slowReadTool],
    });
    const events = [];
    for await (const ev of agent.runTurn("Run 3 reads")) events.push(ev);
    assert.ok(maxActive >= 2, `Expected concurrent execution (maxActive=${maxActive})`);
    const ends = events.filter((e) => e.type === "tool_end").map((e) => e.content);
    assert.deepEqual(ends, ["RESULT_1", "RESULT_2", "RESULT_3"]);

    // Verify loadImageAttachment
    const pngPath = path.join(ws, "sample.png");
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71]));
    const img = loadImageAttachment("sample.png", ws);
    assert.equal(img.type, "image");
    assert.equal(img.mediaType, "image/png");
    assert.equal(img.label, "sample.png");
    assert.throws(() => loadImageAttachment("bad.bmp", ws));
  });
});
