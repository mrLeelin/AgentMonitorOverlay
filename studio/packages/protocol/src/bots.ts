import type { Id, Session, Task, Timestamp } from "./entities.js";
import type { BotLeadOperationReceipt } from "./bot-leads.js";

export interface BotInput {
  name: string;
  /** A compact square PNG data URL or `mascot:<id>`. Null selects the default avatar. */
  avatar?: string | null;
  purpose: string;
  memory: string;
  profileId: Id;
  model?: string | null;
  effort?: string | null;
  fast?: boolean | null;
  /** A permission id from this profile. Older records and null use the Bot's read-only default. */
  permission?: string | null;
  /** 设置 → 主控派工组 (2026-12-05): referenced routing group id when this Bot acts as a lead; null/absent inherits global default. */
  routingGroupId?: Id | null;
  workspaceId: Id | null;
  enabled: boolean;
  /** Saved assignments for chats created from this Bot. */
  skills?: BotSkillRef[];
  preferences?: BotPreferences;
}

export interface BotPreferences {
  allowGroupAsk: boolean;
  /** Opt in to autonomous questions and handoffs with other opted-in local Bots. */
  allowPeerCollaboration?: boolean;
  /** Older settings default to accepting new Plane work items handed to this Bot. */
  allowPlaneIntake?: boolean;
  /** Maximum concurrently executing Plane jobs. Older settings use DEFAULT_PLANE_BOT_CONCURRENCY. */
  planeConcurrency?: number;
  /** Absent: automatic intake is off. */
  autoIntake?: BotAutoIntake;
  inactiveDays: 5 | 7 | 14;
  notifications: { approval: boolean; completed: boolean; failed: boolean };
}

export const DEFAULT_PLANE_BOT_CONCURRENCY = 2;

/**
 * 自动接单 (2026-12-10, the user agreed): the Host takes Gorilla cards already assigned to the AMO robot and still in 待办 when they
 * match every rule set here, into this Bot's default project. Gorilla's robot API lists only cards assigned to the robot, so
 * "assigned to me" always holds; "created by me" cannot be told, and the requester's name stands in for it. Empty lists match any.
 * A taken card starts at once like 「交给 AMO Bot…」 (the user chose no extra approval); only the final delivery waits for the person.
 */
export interface BotAutoIntake {
  enabled: boolean;
  /** Gorilla project ids. Empty: every project the robot can see. */
  projectIds: string[];
  /** A card matches when its title contains any of these. */
  keywords: string[];
  /** A card matches when its requester's (提单人, the reviewer of the delivery) display name is one of these, ignoring case. */
  requesters: string[];
}

export const BOT_AUTO_INTAKE_LIMITS = { projects: 50, keywords: 20, requesters: 20, length: 40 } as const;

export const DEFAULT_BOT_PREFERENCES: BotPreferences = {
  allowGroupAsk: true, allowPeerCollaboration: false, allowPlaneIntake: true, planeConcurrency: DEFAULT_PLANE_BOT_CONCURRENCY, inactiveDays: 5, notifications: { approval: false, completed: false, failed: false },
};

export interface BotFiles { folder: string; notes: string[] }

export const BOT_SKILL_LIMIT = 40;
export type BotSkillSource = "global" | "project" | "plugin";

export interface BotSkillRef {
  id: string;
  name: string;
  source: BotSkillSource;
  label: string;
}

export interface BotSkillChoice extends BotSkillRef {
  description: string;
  path: string;
  unavailable?: string;
}

export interface BotSkillCatalog {
  skills: BotSkillChoice[];
  note?: string;
}

/** Orca v1.4.274's mascots, stored as `mascot:<id>` like Orca does; ids are never renamed. */
export const BOT_MASCOT_IDS = ["A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1", "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1"] as const;
export type BotMascotId = typeof BOT_MASCOT_IDS[number];
/** Orca retired S2 from its picker; a Bot that already wears it keeps it. */
export const PICKABLE_BOT_MASCOT_IDS: readonly BotMascotId[] = BOT_MASCOT_IDS.filter((id) => id !== "S2");
export const botMascotAvatar = (id: BotMascotId): string => `mascot:${id}`;
export function botMascotId(avatar: string | null | undefined): BotMascotId | null {
  const id = avatar?.startsWith("mascot:") ? avatar.slice(7) : null;
  return BOT_MASCOT_IDS.find((known) => known === id) ?? null;
}

const localBotRuntimes = ["codex", "claude", "dsh", "deepseek", "antigravity", "pi"] as const;
export type BotRuntime = typeof localBotRuntimes[number];

export const supportsBotRuntime = (runtime: string): runtime is BotRuntime => localBotRuntimes.some((candidate) => candidate === runtime);
export const supportsLeadRuntime = supportsBotRuntime;
/** Runtimes that expose read-only permissions for ordinary Bot chats. */
export const supportsReadOnlyBotRuntime = (runtime: string): boolean => ["codex", "claude", "dsh", "deepseek"].includes(runtime);
export const readOnlyBotPermission = (runtime: string): "plan" | "read-only" => runtime === "claude" ? "plan" : "read-only";
export const supportsIsolatedReply = (runtime: string | undefined): boolean => runtime === "codex" || runtime === "claude";
export const supportsBotMemory = supportsIsolatedReply;
export const defaultBotPermission = (runtime: string): string =>
  runtime === "antigravity" ? "ask" : runtime === "pi" ? "full-access" : readOnlyBotPermission(runtime);

export interface StudioBot extends BotInput {
  id: Id;
  taskId: Id | null;
  homeSessionId: Id | null;
}

export type BotDraftContent = Pick<BotInput, "name" | "purpose" | "memory" | "avatar">;

export interface BotSidebarData {
  previews: Record<Id, string>;
  workers: { botId: Id; taskId: Id }[];
  /** Recent session snippets, when a single Bot is selected. */
  chatPreviews?: Record<Id, string>;
}

export type BotDestination = "home" | "new" | { sessionId: Id };
export interface BotRecipient { botId: Id; destination: BotDestination }

export type BotPeerKind = "question" | "handoff";
export type BotPeerReplyStage = "accepted" | "progress" | "completed";
export interface BotPeerRequest {
  kind: BotPeerKind;
  senderBotId: Id;
  senderName: string;
  /** Correlates messages that were delivered as part of a single peer conversation. */
  rootRequestId: Id;
}

/** Display and routing metadata stored with the inbox item, independent of model-visible prose. */
export type BotLetter =
  | { kind: "mention"; botId: Id; destination: BotDestination; text: string; others?: BotRecipient[] }
  | { kind: "request" | "reply"; heading: string; text: string; peerRequestId?: Id; peerStage?: BotPeerReplyStage };

export interface BotRequest {
  id: Id;
  botId: Id;
  botName: string;
  sourceSessionId: Id | null;
  destination: BotDestination;
  sessionId: Id | null;
  peer?: BotPeerRequest;
  peerStage?: BotPeerReplyStage;
  taskId?: Id;
  /** First acceptance of the request. taskId/sessionId above continue to identify the Bot conversation. */
  acceptance?: BotLeadOperationReceipt;
  text: string;
  createdAt: Timestamp;
  settledAt?: Timestamp;
  status: "queued" | "running" | "waiting" | "completed" | "stopped" | "failed";
  result?: string;
  /** Only requests dispatched by the source agent return a message to that agent. */
  reportToSource?: boolean;
  reported?: boolean;
}

export interface BotRouteInput {
  id: Id;
  sourceSessionId?: Id;
  destination?: BotDestination;
  text: string;
}

export interface BotGroup {
  id: Id;
  name: string;
  memberIds: Id[];
}

export interface BotGroupPost {
  id: Id;
  text: string;
  targetIds: Id[];
  createdAt: Timestamp;
  /** Absent for messages sent by the person, including older group history. */
  author?: { botId: Id; botName: string };
  /** Original user post when this message was sent by a group member. */
  rootPostId?: Id;
  kind?: BotPeerKind | "mention";
  mentionFromPostId?: Id;
  replies: BotRequest[];
  dispatchComplete?: boolean;
}

export interface BotWebhook {
  id: Id;
  botId: Id;
  url: string;
  allowResult: boolean;
}

export interface BotWebhookEvent {
  hookId: Id;
  eventId: Id;
  botId: Id;
  text: string;
  status: BotRequest["status"];
  result?: string;
}

/**
 * 协作流程 (2026-12-10, the user: "除了手机和外部接入，其他都可以实现"): a fixed sequence of Bot stages that the Host
 * advances, so "测试发现缺陷 → 退回开发 → 修完复验" does not depend on each model deciding whom to contact.
 */
export const BOT_FLOW_STAGE_LIMIT = 8;
export const BOT_FLOW_RETRY_LIMIT = 10;
export const DEFAULT_BOT_FLOW_RETRIES = 3;

export interface BotFlowStage {
  id: Id;
  name: string;
  botId: Id;
  /** What this stage must do and what counts as passing. */
  instructions: string;
  /** An earlier stage that reworks a failed check. Absent or null: the stage right before this one. */
  onFail?: Id | null;
}

export interface BotFlowInput {
  name: string;
  /** Project the stage chats work in. Null: each Bot's own default project. */
  workspaceId: Id | null;
  stages: BotFlowStage[];
  /** How many times one stage may be sent back before the run waits for the person (1..BOT_FLOW_RETRY_LIMIT). */
  maxRetries: number;
}

export interface BotFlow extends BotFlowInput {
  id: Id;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type BotFlowOutcome = "passed" | "failed";
/** start: first stage; next: previous stage passed; rework: a later check failed; recheck: rerun after its rework; retry/nudge: asked again. */
export type BotFlowStepReason = "start" | "next" | "rework" | "recheck" | "retry" | "nudge";

export interface BotFlowStep {
  stageId: Id;
  stageName: string;
  botId: Id;
  botName: string;
  requestId: Id;
  sessionId: Id | null;
  reason: BotFlowStepReason;
  startedAt: Timestamp;
  endedAt?: Timestamp;
  outcome?: BotFlowOutcome;
  report?: string;
  /** Who settled the stage: the stage Bot through bot_flow_report, or the person from the run card. */
  resolvedBy?: "bot" | "person";
  /** Rework reason or the person's note sent with this step; a retry of the step sends it again. */
  context?: string;
}

export type BotFlowRunStatus = "running" | "waiting" | "completed" | "stopped";

export interface BotFlowRun {
  id: Id;
  flowId: Id;
  flowName: string;
  title: string;
  text: string;
  workspaceId: Id | null;
  sourceSessionId: Id | null;
  /** Stages as they were when the run started; editing the flow later does not change a running one. */
  stages: BotFlowStage[];
  maxRetries: number;
  status: BotFlowRunStatus;
  stageIndex: number;
  /** Times each stage was sent back for rework, for display. */
  returns: Record<Id, number>;
  /** Consecutive returns per "failingStage>reworkStage" pair, checked against maxRetries; cleared when the failing stage passes. */
  attempts?: Record<string, number>;
  steps: BotFlowStep[];
  /** Why the run waits for the person. */
  waitingReason?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  endedAt?: Timestamp;
}

export interface BotFlowStart {
  /** Client-chosen id that makes retries idempotent. */
  id: Id;
  text: string;
  title?: string;
}

/**
 * 主动发现待办 (2026-12-10): what a Bot found worth the person's attention, usually on a 巡视, filed with bot_suggest and
 * shown on its home page. Adopting prefills `action` into a new chat with the Bot; the person still sends it.
 */
export const BOT_SUGGESTION_OPEN_LIMIT = 20;
export const BOT_SUGGESTION_LINK_LIMIT = 5;

export interface BotSuggestionInput {
  title: string;
  /** Why it matters: what the Bot saw. */
  reason: string;
  /** What to do, written as the message the person would send the Bot. */
  action: string;
  /** URLs or project paths the suggestion is about. */
  links?: string[];
}

export interface BotSuggestion extends BotSuggestionInput {
  id: Id;
  botId: Id;
  /** The Bot chat that filed it. */
  sessionId: Id | null;
  status: "open" | "adopted" | "dismissed";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * Bot 事项 (2026-12-10, after Orca 1.4.274's items): what a Bot keeps track of for the person, a deliverable or a decision,
 * with what done means, where it stands and what it waits on. Not a task: tasks are the work, items are what the person
 * cares about. `working` shows as 进行中, `waiting` as 等外部 (always with waitNote), `needs_you` as 等你决定.
 */
export const BOT_ITEM_OPEN_LIMIT = 50;
export const BOT_ITEM_LINK_LIMIT = 10;
export const BOT_ITEM_COMMENT_LIMIT = 50;
export const BOT_ITEM_OPTION_LIMIT = 6;
export const BOT_ITEM_STATUSES = ["planned", "working", "waiting", "needs_you", "done", "canceled"] as const;
export type BotItemStatus = typeof BOT_ITEM_STATUSES[number];
export const BOT_ITEM_STATUS_LABEL: Record<BotItemStatus, string> = {
  planned: "计划中", working: "进行中", waiting: "等外部", needs_you: "等你决定", done: "完成", canceled: "已取消",
};
export const botItemClosed = (status: BotItemStatus) => status === "done" || status === "canceled";

export interface BotItemAsk {
  question: string;
  /** Answers to pick from; the person can still write their own. */
  options: string[];
}

export interface BotItemComment {
  by: "bot" | "person";
  text: string;
  at: Timestamp;
}

export interface BotItem {
  id: Id;
  botId: Id;
  /** Counts up per Bot from 1; what the Bot names the item by. */
  number: number;
  title: string;
  description?: string;
  /** What has to be true for the item to be done. */
  doneMeans?: string;
  status: BotItemStatus;
  /** What it waits on, one line; only while waiting. */
  waitNote?: string;
  /** Why it was canceled. */
  reason?: string;
  canceledBy?: "bot" | "person";
  /** The question for the person; only while needs_you. */
  ask?: BotItemAsk;
  links: string[];
  comments: BotItemComment[];
  /** The Bot chat that keeps it; the person's answers go there (the home chat when it is gone). */
  sessionId: Id | null;
  /** Bumped on every change, so two writers do not overwrite each other unseen. */
  version: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** When it was done or canceled; it stays listed two weeks from then. */
  closedAt?: Timestamp;
}

export interface BotRoutes {
  "GET /api/bot-flows": { req: void; res: BotFlow[] };
  "POST /api/bot-flows": { req: BotFlowInput; res: BotFlow };
  "PUT /api/bot-flows/:id": { req: BotFlowInput; res: BotFlow };
  "DELETE /api/bot-flows/:id": { req: void; res: { ok: true } };
  "POST /api/bot-flows/:id/runs": { req: BotFlowStart; res: BotFlowRun };
  "GET /api/bot-flow-runs": { req: void; res: BotFlowRun[] };
  "POST /api/bot-flow-runs/:id/stop": { req: void; res: BotFlowRun };
  "POST /api/bot-flow-runs/:id/resolve": { req: { action: "retry" | "pass"; note?: string }; res: BotFlowRun };
  "GET /api/bots/:id/suggestions": { req: void; res: BotSuggestion[] };
  "POST /api/bots/:id/suggestions/:suggestionId/:action": { req: void; res: BotSuggestion };
  "GET /api/bots/:id/items": { req: void; res: BotItem[] };
  /** The person answers an item waiting on them: recorded on the item and sent to its chat, which resumes the work. */
  "POST /api/bots/:id/items/:itemId/answer": { req: { text: string; expectedVersion?: number }; res: BotItem };
  "POST /api/bots/:id/items/:itemId/comment": { req: { text: string; expectedVersion?: number }; res: BotItem };
  /** The person closes (done / canceled, a reason optional) or reopens (planned / working) an item. */
  "POST /api/bots/:id/items/:itemId/status": { req: { status: BotItemStatus; reason?: string; expectedVersion?: number }; res: BotItem };
  "GET /api/bot-skills/shared": { req: void; res: BotSkillRef[] };
  "PUT /api/bot-skills/shared": { req: { skills: BotSkillRef[] }; res: BotSkillRef[] };
  "POST /api/bot-skills/catalog": { req: { profileId?: Id; workspaceId?: Id | null }; res: BotSkillCatalog };
  "POST /api/bot-mentions": { req: { id: Id; sourceSessionId: Id; text: string; recipients: BotRecipient[] }; res: { ok: true } };
  "POST /api/bots/:id/mentions": { req: BotRouteInput & { sourceSessionId: Id }; res: { ok: true } };
  "GET /api/bots": { req: void; res: StudioBot[] };
  "GET /api/bots/sidebar": { req: void; res: BotSidebarData };
  "POST /api/bots/import-link": { req: { url: string }; res: BotDraftContent };
  "POST /api/bots": { req: BotInput; res: StudioBot };
  "PUT /api/bots/:id": {
    req: (BotInput & { expectedFiles?: Pick<BotInput, "purpose" | "memory"> })
      | { changes: Partial<BotInput>; expectedFiles: Partial<Pick<BotInput, "purpose" | "memory">> };
    res: StudioBot;
  };
  "PATCH /api/bots/:id": { req: Partial<Pick<BotInput, "name" | "enabled">>; res: StudioBot };
  "DELETE /api/bots/:id": { req: void; res: { ok: true } };
  "GET /api/bots/:id/chats": { req: void; res: Session[] };
  "GET /api/bots/:id/files": { req: void; res: BotFiles };
  "GET /api/bots/:id/notes/:name": { req: void; res: { text: string } };
  "PUT /api/bots/:id/notes/:name": { req: { text: string; expected: string | null }; res: BotFiles };
  "POST /api/bots/:id/home": { req: { reset?: boolean }; res: Session };
  "POST /api/bots/:id/chat": { req: Pick<BotRouteInput, "id" | "text"> & { attachments?: Id[] }; res: Session };
  "POST /api/bots/:id/requests": { req: BotRouteInput; res: BotRequest };
  "GET /api/bot-requests": { req: void; res: BotRequest[] };
  "GET /api/bot-groups": { req: void; res: BotGroup[] };
  "POST /api/bot-groups": { req: Omit<BotGroup, "id">; res: BotGroup };
  "PUT /api/bot-groups/:id": { req: Omit<BotGroup, "id">; res: BotGroup };
  "PATCH /api/bot-groups/:id": { req: Partial<Omit<BotGroup, "id">>; res: BotGroup };
  "DELETE /api/bot-groups/:id": { req: void; res: { ok: true } };
  "GET /api/bot-groups/:id/posts": { req: void; res: BotGroupPost[] };
  "POST /api/bot-groups/:id/posts": { req: Pick<BotGroupPost, "id" | "text" | "targetIds">; res: BotGroupPost };
  "POST /api/bot-groups/:id/posts/:postId/replies/:botId/stop": { req: void; res: { ok: true } };
  "GET /api/bots/:id/webhooks": { req: void; res: BotWebhook[] };
  "POST /api/bots/:id/webhooks": { req: { allowResult?: boolean }; res: BotWebhook & { token: string } };
  "DELETE /api/bots/:id/webhooks/:hookId": { req: void; res: { ok: true } };
  "POST /api/bot-requests/:id/worker": { req: void | { operationId: Id }; res: { task: Task; session: Session | null; receipt?: Extract<BotLeadOperationReceipt, { action: "worker" }> } };
}
