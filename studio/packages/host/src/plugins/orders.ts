import { z } from "zod";
import type { BotAutoIntake, IntakeAssignment, IntakeCenterView, IntakeScope, PlaneOriginalReview, TaskResult } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

export type IntakeFacts = { projectId: string; title: string; requester: string | null };
export type IntakeRules = Pick<BotAutoIntake, "projectIds" | "keywords" | "requesters" | "allowCardBranch" | "startBranch">;
export type OrderIntakeInput = {
  scopes: (Pick<IntakeScope, "id"> & { conditions: IntakeRules })[];
  assignments: IntakeAssignment[];
  bots: (Pick<IntakeCenterView["bots"][number], "id" | "canDispatch"> & { blocked: boolean })[];
  card: IntakeFacts & { description?: string | null };
};
const intakeRoute = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("assigned"), botId: z.string(), method: z.enum(["关键词分配", "固定主控"]) }),
  z.strictObject({ kind: z.literal("recommend"), dispatcherBotId: z.string(), candidateBotIds: z.array(z.string()).min(1) }),
  z.strictObject({ kind: z.literal("wait"), reason: z.enum(["指定主控不可用", "调度机器人或候选主控不可用", "等待人工选择主控"]) }),
]);
const intakeReply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("skip") }),
  z.strictObject({ kind: z.literal("bad-branch"), scopeId: z.string(), message: z.string() }),
  z.strictObject({ kind: z.literal("match"), scopeId: z.string(), startBranch: z.string().optional(), route: intakeRoute }),
]);

export type OrderDispatchInput = {
  capacity: number;
  rows: { id: string; queued: boolean; sameAccount: boolean; approved: boolean; failedLead: boolean }[];
};
export type OrderDeliveryInput = Pick<TaskResult, "summary" | "verification" | "acceptanceChecks" | "publicReport"> & {
  limit: number;
  report?: { number: string; title: string };
  pushed?: { branch: string; commit: string };
  bound?: { automatic: boolean; branch: string };
  incompleteReport?: boolean;
  integrated?: { commit?: string; evidence: Pick<NonNullable<PlaneOriginalReview["evidence"]>, "environment" | "tested" | "untested" | "artifacts"> };
};

declare module "./sdk.js" {
  interface PluginOperations {
    "orders.intake": PluginOperation<OrderIntakeInput, z.infer<typeof intakeReply>>;
    "orders.dispatch": PluginOperation<OrderDispatchInput, { ready: string[] }>;
    "orders.delivery": PluginOperation<OrderDeliveryInput, { text: string; html?: string }>;
  }
}

export const ordersOperations = {
  "orders.intake": { permission: "orders.manage", kind: "request", reply: intakeReply },
  "orders.dispatch": { permission: "orders.manage", kind: "request", reply: z.strictObject({ ready: z.array(z.string()) }) },
  "orders.delivery": { permission: "orders.manage", kind: "request", reply: z.strictObject({ text: z.string().min(1), html: z.string().startsWith("<!doctype html>").max(8 * 1024 * 1024).optional() }) },
} as const;

export const ordersPlugin = {
  id: "orders", name: "团队工单", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "按条件接单、分派任务，交付时生成验收摘要和可选的 HTML 报告。",
  requires: ["gorilla"], permissions: ["orders.manage"],
  operations: ["orders.intake", "orders.dispatch", "orders.delivery"], tools: [], events: [],
} as const satisfies PluginRegistration;
