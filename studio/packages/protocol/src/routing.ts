import type { Id } from "./entities.js";

/**
 * 设置 → 模型与会话 → 主控派工组 (2026-12-05):
 * 公用行为池（所有组共享） + 派工分组（每组由若干可排序的模型列组成，每列领走互不重叠的行为，
 * 并指定 1 列作为主力兜底）。Bots、新建主控与升级主控只引用组 ID/组名，不各自维护配置。
 */
export interface RoutingBehavior {
  id: Id;
  /** Short identifier exposed to the lead model as the `route` enum value. */
  key: string;
  name: string;
  /** Boundary description shown to the lead model when choosing a route. */
  description: string;
}

export interface RoutingLane {
  id: Id;
  profileId: Id;
  /** Concrete model id on this profile, or null for the profile's default model. */
  model: string | null;
  /** Optional reasoning effort override; omitted/null inherits from 子会话 / model default. */
  effort?: string | null;
  /** Optional Fast override; omitted/null inherits from 子会话 / model default. */
  fast?: boolean | null;
  /** Exactly one lane per non-empty group acts as the fallback when no behavior matches. */
  isFallback?: boolean;
  /** Behavior ids assigned to this lane (mutually exclusive within one group). */
  behaviorIds: Id[];
}

/**
 * Bot 持卡 step 4 (2026-12-11, plans/bot-card-holder.md): a behavior handed to a Bot instead of a model lane. The lead
 * choosing this route puts the Bot on the card, running its own model; switching to another holder needs a reason.
 * A behavior sits in one place per group (a lane or here), and the fallback stays on a lane: a Bot may be disabled.
 */
export interface RoutingBotRoute {
  behaviorId: Id;
  botId: Id;
}

export interface RoutingGroup {
  id: Id;
  name: string;
  lanes: RoutingLane[];
  /** Behaviors handed to Bots (the 「交给 Bot」 column), in display order. */
  botRoutes?: RoutingBotRoute[];
}

export interface RoutingConfig {
  behaviors: RoutingBehavior[];
  groups: RoutingGroup[];
  defaultGroupId: Id | null;
  /** When true (default), upgrading a task without specifying a group asks which group to use. */
  askOnUpgrade?: boolean;
}

/** Resolve a task's effective group in dispatch order. References may be IDs or names. */
export function selectLeadRoutingGroup(config: RoutingConfig, taskGroupRef: Id | null | undefined, botGroupRef: () => Id | null | undefined): RoutingGroup | null {
  if (!config.groups.length) return null;
  const find = (ref: string | null | undefined) => {
    const trimmed = ref?.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    return config.groups.find((group) => group.id === trimmed) ?? config.groups.find((group) => group.name.toLowerCase() === lower) ?? null;
  };
  return find(taskGroupRef) ?? find(botGroupRef()) ?? find(config.defaultGroupId);
}

export interface RoutingGenerateInput {
  prompt: string;
  mode: "new" | "overwrite";
  groupId?: Id | null;
  /** Channel that generates the configuration. The channel's configured default model is used. */
  profileId?: Id;
}

export interface RoutingGenerateResult {
  name: string;
  lanes: RoutingLane[];
  botRoutes?: RoutingBotRoute[];
  addedBehaviors: RoutingBehavior[];
  summary: string;
  generatedBy: { profileId: Id; model: string | null };
}

export const MAX_ROUTING_BEHAVIORS = 60;
export const MAX_ROUTING_GROUPS = 30;
export const MAX_ROUTING_LANES = 12;
export const ROUTING_NAME_MAX = 60;
export const ROUTING_DESC_MAX = 400;
export const ROUTING_PROMPT_MAX = 8000;

export const DEFAULT_ROUTING_BEHAVIORS: readonly RoutingBehavior[] = [
  { id: "beh-plan", key: "plan", name: "架构与方案拆解", description: "需要权衡设计方案、定义跨模块接口与验收标准时" },
  { id: "beh-debug", key: "debug", name: "疑难 Bug 排查", description: "并发竞态、死锁、复现困难或根因不明的问题定位" },
  { id: "beh-code", key: "code", name: "常规功能开发", description: "需求清晰、改动范围明确的代码实现与测试跑通" },
  { id: "beh-refactor", key: "refactor", name: "跨文件重构", description: "按已确认方案批量调整多个文件并保持兼容" },
  { id: "beh-review", key: "review", name: "代码审查与验收", description: "对照需求核查边界遗漏、并发安全与回归风险" },
  { id: "beh-quick", key: "quick", name: "检索、文档与单测", description: "查代码锚点、补单元测试、注释、文案与文档" },
];
