import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MockProvider, ModelRouter } from "@han-agent/ai";
import { Agent, LocalExecutor, PermissionGate, SessionLog } from "@han-agent/core";
import { createTeamPlugin, runReviewLoop, runSubagent } from "../dist/index.js";

describe("@han-agent/team", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "han-team-test-"));
  const hanHome = path.join(tmpRoot, "han-home");
  const ws = path.join(tmpRoot, "ws");
  fs.mkdirSync(hanHome, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("runSubagent enforces read-only isolation and blocks writes", async () => {
    const blockedTarget = path.join(ws, "should-not-exist.txt");
    const mock = new MockProvider([
      {
        type: "response",
        toolCalls: [{ id: "w1", name: "write_file", input: { path: "should-not-exist.txt", content: "bad" } }],
      },
      { type: "response", text: "Blocked by read-only mode as expected." },
    ]);
    const res = await runSubagent({
      task: "Try writing a file",
      mode: "read-only",
      workspaceRoot: ws,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      executor: new LocalExecutor(),
      hanHome,
    });
    assert.equal(fs.existsSync(blockedTarget), false);
    assert.ok(res.finalText.includes("read-only"));
  });

  it("createTeamPlugin parallel_research fans out read-only subagents concurrently", async () => {
    const mock = new MockProvider([
      {
        type: "response",
        toolCalls: [
          {
            id: "pr1",
            name: "parallel_research",
            input: { tasks: ["Check module A", "Check module B"] },
          },
        ],
      },
      { type: "response", text: "Report from subagent 1" },
      { type: "response", text: "Report from subagent 2" },
      { type: "response", text: "Aggregated both reports." },
    ]);

    const agent = new Agent({
      workspaceRoot: ws,
      hanHome,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      log: new SessionLog("team-par", hanHome),
      policy: new PermissionGate({ workspaceRoot: ws, mode: "auto-workspace" }),
      executor: new LocalExecutor(),
      hooks: [createTeamPlugin({ router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }) })],
    });
    await agent.init();
    const events = [];
    for await (const ev of agent.runTurn("Research A and B in parallel")) events.push(ev);
    const prEnd = events.find((e) => e.type === "tool_end" && e.name === "parallel_research");
    assert.ok(prEnd && prEnd.type === "tool_end");
    assert.ok(prEnd.content.includes("Task 1"));
    assert.ok(prEnd.content.includes("Task 2"));
  });

  it("runReviewLoop iterates coder -> reviewer and terminates cleanly on APPROVED", async () => {
    const mock = new MockProvider([
      // Round 1 coder
      { type: "response", text: "Initial implementation done." },
      // Round 1 reviewer rejects
      { type: "response", text: "NOT APPROVED: missing edge-case check." },
      // Round 2 coder addresses feedback
      { type: "response", text: "Added edge-case check." },
      // Round 2 reviewer approves
      { type: "response", text: "Looks clean and complete. APPROVED" },
    ]);
    const res = await runReviewLoop({
      task: "Implement feature X",
      workspaceRoot: ws,
      router: new ModelRouter({ main: { provider: mock, model: "mock-model" } }),
      executor: new LocalExecutor(),
      hanHome,
      maxRounds: 3,
    });
    assert.equal(res.approved, true);
    assert.equal(res.rounds.length, 2);
  });
});
