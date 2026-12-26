import { z } from "zod";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

// Use offsets for local extraction and indices for Bot additions. Only the Host can supply persisted text.
const match = z.strictObject({
  index: z.number().int().nonnegative(), start: z.number().int().nonnegative(), length: z.number().int().positive().max(3000),
  kind: z.enum(["decision", "lesson", "progress"]),
});
declare module "./sdk.js" {
  interface PluginOperations {
    "memory.local": PluginOperation<{ person: boolean; text: string }[], z.infer<typeof match>[]>;
    "memory.instructions": PluginOperation<{ scope: "topic" | "bot" }, string>;
    "memory.additions": PluginOperation<{ memory: string; entries: string[] }, number[]>;
  }
}

export const memoryOperations = {
  "memory.local": { permission: "memory.organize", kind: "request", reply: z.array(match).max(30) },
  "memory.instructions": { permission: "memory.organize", kind: "request", reply: z.string().min(1).max(3000) },
  "memory.additions": { permission: "memory.organize", kind: "request", reply: z.array(z.number().int().nonnegative()).max(20) },
} as const;

export const memoryPlugin = {
  id: "memory", name: "智能记忆", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "整理专题中的决定、经验和进展，从直接聊天中提炼机器人长期记忆。停用后保留已有记忆、待整理内容和计划，仍可手动编辑。",
  permissions: ["memory.organize"], operations: ["memory.local", "memory.instructions", "memory.additions"],
  tools: [], events: [],
} as const satisfies PluginRegistration;
