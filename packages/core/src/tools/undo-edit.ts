import type { Tool } from "./types.js";

export const undoEditTool: Tool = {
  definition: {
    name: "undo_edit",
    description: "Atomically revert all file edits made in the most recent edited turn.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },

  async execute(_input, ctx) {
    const res = ctx.ledger.undoLastTurn();
    if (res.undone.length === 0) {
      return { content: "No file checkpoints available to undo." };
    }
    return {
      content: `Reverted ${res.undone.length} file(s) from turn ${res.turn}:\n${res.undone.map((f) => `- ${f}`).join("\n")}`,
    };
  },
};
