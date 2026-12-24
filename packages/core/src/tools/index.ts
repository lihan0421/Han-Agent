import { findFilesTool } from "./find-files.js";
import { applySingleEdit, patchFileTool } from "./patch-file.js";
import { readFileTool } from "./read-file.js";
import { runCommandTool } from "./run-command.js";
import { searchFilesTool } from "./search-files.js";
import type { Tool } from "./types.js";
import { undoEditTool } from "./undo-edit.js";
import { updatePlanTool } from "./update-plan.js";
import { writeFileTool } from "./write-file.js";

export function createBuiltinTools(): Tool[] {
  return [
    readFileTool,
    patchFileTool,
    writeFileTool,
    searchFilesTool,
    findFilesTool,
    runCommandTool,
    undoEditTool,
    updatePlanTool,
  ];
}

export {
  applySingleEdit,
  findFilesTool,
  patchFileTool,
  readFileTool,
  runCommandTool,
  searchFilesTool,
  undoEditTool,
  updatePlanTool,
  writeFileTool,
};
export type { Tool, ToolContext, ToolOutput } from "./types.js";
