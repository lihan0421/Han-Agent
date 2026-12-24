import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  colorizeDiff,
  DiffScreen,
  EditorState,
  formatMarkdownBlock,
  fuzzyScore,
  getTheme,
  rankCompletions,
  renderHud,
} from "../dist/index.js";

describe("@han-agent/tui", () => {
  it("DiffScreen emits zero bytes for identical frames and minimal updates for single-row changes", () => {
    const writes: string[] = [];
    const screen = new DiffScreen((chunk) => writes.push(chunk));

    const r1 = screen.render(["line 1", "line 2", "line 3"]);
    assert.equal(r1.updatedRows, 3);

    const r2 = screen.render(["line 1", "line 2", "line 3"]);
    assert.equal(r2.updatedRows, 0);
    assert.equal(r2.bytesEmitted, 0);

    const r3 = screen.render(["line 1", "line 2 UPDATED", "line 3"]);
    assert.equal(r3.updatedRows, 1);
    assert.ok(writes[1]!.includes("line 2 UPDATED"));

    screen.clear();
    assert.equal(screen.lineCount, 0);
  });

  it("EditorState handles cursor navigation, multiline input, history, and Tab fuzzy completion", () => {
    const state = new EditorState({
      history: ["first cmd", "second cmd"],
      slashCommands: [
        { value: "/inspect", label: "/inspect", description: "Show frozen prefix" },
        { value: "/compact", label: "/compact", description: "Compact history" },
      ],
      getFiles: () => ["src/agent.ts", "src/parser.ts", "README.md"],
    });

    // Type "/co" and Tab -> completes to "/compact"
    for (const ch of "/co") state.handleKey({ sequence: ch });
    state.handleKey({ name: "tab" });
    assert.equal(state.buffer, "/compact");

    // Submit -> recorded in history
    const sub = state.handleKey({ name: "return" });
    assert.equal(sub.type, "submit");
    assert.equal(sub.text, "/compact");
    assert.equal(state.buffer, "");

    // Up arrow recalls "/compact", then "second cmd"
    state.handleKey({ name: "up" });
    assert.equal(state.buffer, "/compact");
    state.handleKey({ name: "up" });
    assert.equal(state.buffer, "second cmd");

    // Clear with Ctrl+U, test @file fuzzy completion
    state.handleKey({ ctrl: true, name: "u" });
    for (const ch of "read @prs") state.handleKey({ sequence: ch });
    state.handleKey({ name: "tab" });
    assert.equal(state.buffer, "read @src/parser.ts");

    // Multiline via trailing backslash + Enter
    state.handleKey({ sequence: "\\" });
    state.handleKey({ name: "return" });
    assert.ok(String(state.buffer).endsWith("\n"));
  });

  it("fuzzyScore, themes, Markdown, diff, and HUD format cleanly", () => {
    assert.ok(fuzzyScore("ins", "/inspect") > fuzzyScore("ins", "/skills"));
    const ranked = rankCompletions("ag", [
      { value: "src/agent.ts", label: "src/agent.ts" },
      { value: "README.md", label: "README.md" },
    ]);
    assert.equal(ranked[0]?.value, "src/agent.ts");

    const mono = getTheme("mono", true);
    assert.equal(mono.enabled, false);
    const dark = getTheme("dark", true);
    assert.equal(dark.enabled, true);

    const md = formatMarkdownBlock("## Title\n- **bold** and `code`\n```ts\nconst x = 1;\n```", dark);
    assert.ok(md.includes("Title") && md.includes("•") && md.includes("const x = 1;"));
    assert.ok(colorizeDiff("--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new", dark).includes("\x1b[32m+new"));
    assert.ok(
      renderHud(
        { model: "gpt-6.1-sol", mode: "auto-workspace", executor: "seatbelt", contextTokens: 1000, contextWindow: 10000, cacheHitPct: 83.4, costUsd: 0.012 },
        mono
      ).includes("cache:83%")
    );
  });
});
