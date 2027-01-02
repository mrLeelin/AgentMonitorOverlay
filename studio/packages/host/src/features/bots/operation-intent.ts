import { z } from "zod";
import { projectQuery } from "./project-query.js";
import { editTool, readTool } from "./operation-file.js";
import { previewTool } from "./operation-preview.js";
import { scriptsTool, runTool } from "./operation-script.js";
import { contextRounds, round } from "../botdata/group-dispatch.js";
import { safeEvidence } from "./group-files.js";

// An action chooses a capability, not a command string. The caller supplies the project, owner and checkout.
export const operationStep=z.union([
  readTool, previewTool, scriptsTool, editTool, runTool,
  z.object({tool:z.literal("inspect"),query:projectQuery}).strict(),
  z.object({tool:z.literal("directories"),depth:z.union([z.literal(1),z.literal(2)]).optional()}).strict(),
]);
export const operationIntent=z.object({
  action:z.literal("operate"),step:operationStep,
  job:round.optional(),project:round.optional(),member:round.optional(),
  round:round.optional(),contextRounds:contextRounds.optional(),
  request:z.string().trim().min(1).max(2400).optional(),changesAllowed:z.boolean().optional(),confirmFirst:z.literal(true).optional(),
}).strict().refine(d=>!(d.job && d.changesAllowed) && (!d.contextRounds || !!d.round) &&
  (!d.confirmFirst || d.changesAllowed===true) &&
  (d.step.tool!=="edit" && d.step.tool!=="run" || d.changesAllowed===true));
export type OperationIntent=z.infer<typeof operationIntent>;
export const operationNext=z.union([
  z.object({action:z.literal("finish"),reply:z.string().trim().min(1).max(1600).refine(safeEvidence)}).strict(),
  z.object({action:z.literal("step"),step:operationStep}).strict(),
]);
