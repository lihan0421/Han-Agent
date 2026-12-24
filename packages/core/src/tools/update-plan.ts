import type { PlanStep } from "../events.js";
import type { Tool } from "./types.js";

const VALID_STATUSES = new Set<PlanStep["status"]>([
  "pending",
  "in_progress",
  "done",
  "failed",
  "skipped",
]);

export const updatePlanTool: Tool = {
  definition: {
    name: "update_plan",
    description:
      "Replace the current task checklist to keep long multi-step work on track. Preserved verbatim across context compaction.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done", "failed", "skipped"] },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["steps"],
    },
  },

  async execute(input, ctx) {
    const rawSteps = input.steps;
    if (!Array.isArray(rawSteps)) {
      return { content: "Error: 'steps' must be an array", isError: true };
    }
    const steps: PlanStep[] = rawSteps
      .slice(0, 15)
      .map((item) => {
        const obj = (item ?? {}) as Record<string, unknown>;
        const statusRaw = String(obj.status ?? "pending") as PlanStep["status"];
        return {
          title: String(obj.title ?? "").trim() || "Untitled step",
          status: VALID_STATUSES.has(statusRaw) ? statusRaw : "pending",
        };
      });

    ctx.updatePlan(steps);
    const done = steps.filter((s) => s.status === "done").length;
    return {
      content: `Plan updated (${done}/${steps.length} done):\n${steps.map((s) => `- [${s.status}] ${s.title}`).join("\n")}`,
    };
  },
};
