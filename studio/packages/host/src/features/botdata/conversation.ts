import { z } from "zod";
import { round } from "./group-dispatch.js";

// Numbers refer to the visible list in this turn. No task ids, file paths or recipients are accepted here.
const job=z.number().int().positive();
export const continuation = z.object({action:z.literal("append"),job,changesAllowed:z.boolean(),round:round.optional(),
  request:z.string().trim().min(1).max(3000).optional(),evidence:z.string().trim().min(1).max(6000).optional()}).strict();
export const progress = z.object({action:z.literal("progress"),job,reply:z.string().trim().min(1).max(600).optional()}).strict();
export const recognition = z.object({action:z.literal("recognize"),job,version:z.number().int().positive()}).strict();

export function jsonAnswer(text:string) {
  try { return JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i,"$1")) as unknown; }
  catch { return null; }
}
