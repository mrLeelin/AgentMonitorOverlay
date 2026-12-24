import { z } from "zod";
import type { GorillaBoardProject, PlaneWorkItemDetail } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

type DisplayComment = Pick<PlaneWorkItemDetail["comments"][number], "id" | "author" | "text" | "at">;
type ProjectRow = { id: string | null; name: string | null } | null;
interface WorkItemFields {
  description?: string | null;
  reviewNote?: string | null;
  creator?: string | null;
  comments: Array<{ id?: string; author?: string; text?: string; at?: number; createdAt?: string | number }>;
  readAt: number;
}

export type GorillaChatOperation = "pair" | "identity" | "profile" | "poll" | "ack" | "extend" | "people" | "dm" | "history" | "members" | "send";
const chatPlans = z.enum(["read", "poll", "create", "update"]);

declare module "./sdk.js" {
  interface PluginOperations {
    "gorilla.projects": PluginOperation<ProjectRow[] | { projects: ProjectRow[] } | null, GorillaBoardProject[] | null>;
    "gorilla.workItem": PluginOperation<WorkItemFields, { description: string; creator: string; comments: DisplayComment[] }>;
    "gorilla.desktopFiles": PluginOperation<{ fileIds: string[] }, number[]>;
    "gorilla.chatPlan": PluginOperation<{ operation: GorillaChatOperation }, z.infer<typeof chatPlans>>;
  }
}

const project = z.strictObject({ id: z.string(), name: z.string() });
const comment = z.strictObject({ id: z.string(), author: z.string(), text: z.string(), at: z.number().finite() });
export const gorillaOperations = {
  "gorilla.projects": { permission: "gorilla.board", kind: "request", reply: z.array(project).nullable() },
  "gorilla.workItem": {
    permission: "gorilla.board", kind: "request",
    reply: z.strictObject({ description: z.string(), creator: z.string(), comments: z.array(comment) }),
  },
  "gorilla.desktopFiles": { permission: "gorilla.board", kind: "request", reply: z.array(z.number().int().nonnegative()) },
  "gorilla.chatPlan": { permission: "gorilla.board", kind: "request", reply: chatPlans },
} as const;

export const gorillaPlugin = {
  id: "gorilla", name: "猩球办公连接器", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "整理猩球办公项目、原单和评论，并为机器人聊天选择请求协议。身份认证与读写权限由 Studio 检查。",
  permissions: ["gorilla.board"],
  operations: ["gorilla.projects", "gorilla.workItem", "gorilla.desktopFiles", "gorilla.chatPlan"],
  tools: [], events: [],
} as const satisfies PluginRegistration;
