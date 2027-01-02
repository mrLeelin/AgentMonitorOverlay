import { z } from "zod";
import type { CheckLine, TaskPatchPart } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

type Criterion = { criterion: string; detail: string; status: string };
type Line = Omit<CheckLine, "supplement">;
export type ScreenItem = { criterion:string; images:number[]; observed:boolean; detail:string; width?:number; height?:number };
export type FailureStep = { kind: "failed" | "completed" | "reset"; step: string };
declare module "./sdk.js" {
  interface PluginOperations {
    "automation.delivery": PluginOperation<{ criteria: Criterion[]; verification: string }, Line[]>;
    "automation.screen": PluginOperation<{ items: ScreenItem[]; snapshots: { size?: string }[] }, Line[]>;
    "automation.failures": PluginOperation<{ steps: FailureStep[] }, { first: number; last: number; count: number } | null>;
    "automation.parallel": PluginOperation<{ parts: { file: number; status: TaskPatchPart["status"]; own: boolean }[] }, number[]>;
    "automation.daily": PluginOperation<{ resolved: (string | null)[]; today: string }, number[]>;
    "automation.patrol": PluginOperation<{
      items: string[]; itemCount: number; inactive: string[]; review: string[]; reviewCount: number;
      jobs: string[]; open: string[]; handled: string[];
    }, { beforeGit: string[]; afterGit: string[]; guidance: string }>;
  }
}

const index = z.number().int().nonnegative();
const lines = z.array(z.strictObject({ title: z.string(), detail: z.string(), state: z.enum(["通过", "有问题", "未验证"]) }));
const checks = { permission: "automation.checks", kind: "request" } as const;
export const automationOperations = {
  "automation.delivery": { ...checks, reply: lines },
  "automation.screen": { ...checks, reply: lines },
  "automation.failures": { ...checks, reply: z.strictObject({ first: index, last: index, count: z.number().int().min(2) }).nullable() },
  "automation.parallel": { ...checks, reply: z.array(index) },
  "automation.daily": { ...checks, reply: z.array(index) },
  "automation.patrol": { permission: "automation.patrol", kind: "request", reply: z.strictObject({
    beforeGit: z.array(z.string().max(20000)).max(2), afterGit: z.array(z.string().max(20000)).max(4), guidance: z.string().max(600),
  }) },
} as const;

export const automationPlugin = {
  id: "automation", name: "机器人自动化", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "巡视项目、提出建议、检查任务并生成每日摘要。停用后暂停自动化，保留规则和历史记录。",
  permissions: ["automation.checks", "automation.patrol"],
  operations: ["automation.delivery", "automation.screen", "automation.failures", "automation.parallel", "automation.daily", "automation.patrol"],
  tools: [], events: [],
} as const satisfies PluginRegistration;
