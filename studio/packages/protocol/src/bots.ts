import type { BotFolder, BotFolderChange } from "./bot-folders.js";
import { isLocalRuntime, supportsIsolatedReply, type LocalRuntime } from "./runtime-capabilities.js";
import type { Id, Session, Task, Timestamp } from "./entities.js";
import type { BotLeadOperationReceipt } from "./bot-leads.js";
import type { BotWorkRoutes } from "./bot-work.js";
import type { GroupWorkRoutes } from "./bot-group-work.js";
import type { ExperienceRoutes } from "./experience.js";
import type { OutcomeRoutes } from "./outcomes.js";
import type { PracticeRoutes } from "./practices.js";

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
  executionMode?: import("./execution-permissions.js").TaskExecutionMode;
  /** Explicit project-scoped policy for new assignments. Absence preserves existing dispatch behavior. */
  assignmentPolicy?: { mode: "follow" | "project" | "workspace-write" | "read-only"; workspaceIds: Id[] } | null;
  /** 设置 → 主控派工组 (2026-12-05): referenced routing group id when this Bot acts as a lead; null/absent inherits global default. */
  routingGroupId?: Id | null;
  workspaceId: Id | null;
  enabled: boolean;
  /** Saved assignments for chats created from this Bot. */
  skills?: BotSkillRef[];
  preferences?: BotPreferences;
}

export function acceptsBotMessages(bot?: BotInput): boolean {
  return !!bot?.enabled && bot.preferences?.receiveMessages !== false;
}

export interface BotPreferences {
  /** Exclude from automatic managed appointments and borrowed capabilities. */
  manualAssignmentOnly?: boolean;
  /** A narrower personal scope for local project lookup. Omission follows each project's eligible roster. */
  workProjectIds?: Id[] | null;
  /** Pause self-initiated patrols and deferred work independently of chat and external messages. */
  autonomousWork?: boolean;
  /** Compatibility with previously granted direct bot_work_start access. Does not select how to handle a draft. */
  directWork?: boolean;
  /** Incoming mentions, group messages and Bot questions. Defaults to true. */
  receiveMessages?: boolean;
  allowGroupAsk: boolean;
  /** Peer questions are enabled by default. Set false to disable them for this Bot (handoffs ended 2026-12-11; work goes on cards). */
  allowPeerCollaboration?: boolean;
  /** Older settings default to accepting new Plane work items handed to this Bot. */
  allowPlaneIntake?: boolean;
  /** Maximum concurrently executing Plane jobs. Older settings use DEFAULT_PLANE_BOT_CONCURRENCY. */
  planeConcurrency?: number;
  /** Old per-Bot settings are imported once when upgrading to Studio intake scopes. */
  autoIntake?: BotAutoIntake;
  inactiveDays: 5 | 7 | 14;
  notifications: { approval: boolean; completed: boolean; failed: boolean };
}

export const DEFAULT_PLANE_BOT_CONCURRENCY = 2;

export type IntakeDelivery = { branch: string; mode: "auto" | "manual" };

/**
 * Studio intake conditions for pending cards assigned to the connected robot. Empty lists match any.
 * The associated IntakeScope fixes the workspace. Selecting a lead never changes the project or starting branch.
 */
export interface BotAutoIntake {
  enabled: boolean;
  startBranch?: string;
  allowCardBranch?: boolean;
  /** Only Studio's intake center can grant delivery to a project branch. */
  delivery?: IntakeDelivery;
  /** Gorilla project ids. Empty: every project the robot can see. */
  projectIds: string[];
  /** A card matches when its title contains any of these. */
  keywords: string[];
  /** A card matches when its requester's (提单人, the reviewer of the delivery) display name is one of these, ignoring case. */
  requesters: string[];
}

export const BOT_AUTO_INTAKE_LIMITS = { projects: 50, keywords: 20, requesters: 20, length: 40 } as const;

export const DEFAULT_BOT_PREFERENCES: BotPreferences = {
  allowGroupAsk: true, allowPeerCollaboration: true, allowPlaneIntake: true, planeConcurrency: DEFAULT_PLANE_BOT_CONCURRENCY, inactiveDays: 5, notifications: { approval: false, completed: false, failed: false },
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

/** Picker order. Saved avatars use stable mascot IDs, never array positions. */
export const BOT_MASCOT_IDS = [
  "M201", "M202", "M203", "M204", "M205", "M206", "M207", "M208",
  "M209", "M210", "M211", "M212", "M213", "M214", "M215", "M216",
  // Original Orca v1.4.274 set and previously shipped artwork.
  "A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1", "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1",
  "V101", "V102", "V103", "V104", "V105", "V106", "V107", "V108", "V109", "V110", "V111", "V112", "V113", "V114", "V115", "V116", "V117", "V118", "V119", "V120", "V121", "V122", "V123", "V124", "V125", "V126", "V127", "V128", "V129", "V130"] as const;
export type BotMascotId = typeof BOT_MASCOT_IDS[number];
/** Orca retired S2 from its picker; a Bot that already wears it keeps it. */
export const PICKABLE_BOT_MASCOT_IDS: readonly BotMascotId[] = BOT_MASCOT_IDS.filter((id) => id !== "S2");
export const botMascotAvatar = (id: BotMascotId): string => `mascot:${id}`;
export function botMascotId(avatar: string | null | undefined): BotMascotId | null {
  const id = avatar?.startsWith("mascot:") ? avatar.slice(7) : null;
  return BOT_MASCOT_IDS.find((known) => known === id) ?? null;
}

export type BotRuntime = LocalRuntime;
export const supportsBotRuntime = isLocalRuntime;
export const supportsLeadRuntime = isLocalRuntime;
export const supportsBotMemory = supportsIsolatedReply;

export interface StudioBot extends BotInput {
  id: Id;
  taskId: Id | null;
  homeSessionId: Id | null;
}

export type BotDraftContent = Pick<BotInput, "name" | "purpose" | "memory" | "avatar">;

export interface BotSuggestionSummary {
  count: number;
  latestTitle: string;
}

export interface BotChatRetention {
  kept: boolean;
  archiveAt?: number;
  deleteAt?: number;
}

export interface BotSidebarData {
  chatRetention?: Record<Id, BotChatRetention>;
  work?: Record<Id, import("./bot-work.js").BotWorkBrief[]>;
  workUpdates?: Record<Id, number>;
  watchedTaskIds?: Id[];
  following?: Record<Id, number>;
  patrols?: Record<Id, Id>;
  previews: Record<Id, string>;
  workers: { botId: Id; taskId: Id }[];
  /** Recent session snippets, when a single Bot is selected. */
  chatPreviews?: Record<Id, string>;
  /** Open suggestions summary per Bot (2026-12-16): powers avatar ring & rail Dock/Drawer previews. */
  suggestions?: Record<Id, BotSuggestionSummary>;
}

export type BotDestination = "home" | "new" | { sessionId: Id };
export interface BotRecipient { botId: Id; destination: BotDestination }
export interface BotMentionResolve {
  id:Id; sourceSessionId?:Id; sourceBotId?:Id;
  text:string; attachments?:Id[]; recipients:BotRecipient[]; delegated:boolean;
  /** Stable editor selection, independent of the delivery id and individual clarification replies. */
  draftId?:Id;
  clarificationId?:Id;
  dismiss?:boolean;
}
export type BotMentionDecision = {action:"message"|"preview"} | {action:"clarify";question:string;clarificationId:Id} | {action:"expired"|"dismissed"};

/** "handoff" only appears on records from before 2026-12-11, when Bots could still hand work to each other in chat. */
export type BotPeerKind = "question" | "handoff";
export type BotPeerReplyStage = "accepted" | "progress" | "completed";
export interface BotPeerRequest {
  kind: BotPeerKind;
  senderBotId: Id;
  senderName: string;
  /** Correlates messages that were delivered as part of a single peer conversation. */
  rootRequestId: Id;
  /** Exact incoming request this question continues. Never inferred from matching names. */
  parentRequestId?: Id;
}

/** Display and routing metadata stored with the inbox item, independent of model-visible prose. */
export type BotLetter =
  | { kind: "mention"; botId: Id; destination: BotDestination; text: string; others?: BotRecipient[]; attachments?:Id[] }
  | { kind: "request" | "reply"; heading: string; text: string; peerRequestId?: Id; peerStage?: BotPeerReplyStage; /** Display only. Never sent as a model input. */ recordOnly?: true };

export interface BotRequest {
  id: Id;
  inReplyTo?: Id;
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

export interface BotReplyInput {
  sessionId: Id; requestId: Id; operationId: Id; text: string; attachments: Id[]; quote: boolean;
  target: { kind: "original" } | { kind: "bot"; botId: Id } | { kind: "task"; taskId: Id; revision: string };
}
export interface BotReplyReceipt { queued: boolean; taskId?: Id; sessionId?: Id; requestId?: Id }

export interface BotRouteInput {
  id: Id;
  sourceSessionId?: Id;
  destination?: BotDestination;
  text: string;
  attachments?: Id[];
}

export interface GroupProject {
  id: Id;
  name: string;
  permission?: import("./execution-permissions.js").ExecutionMode;
  allowedBotIds?: Id[];
}
export interface GroupPolicy {
  mode: "review" | "plan" | "direct";
  workspaceId?: Id;
}
/** A one-message discussion. Keep the selected roster so a changed team can't widen an invitation. */
export interface DirectGroupInvite {
  direct: true;
  postId?: never;
  groupId?: never;
  teams: { id: Id; name: string; botIds: Id[] }[];
  botIds: Id[];
}
export interface GroupScope {
  workspaceId?: Id;
  batch?: { id: Id; index: number; count: number };
  invite?: { postId: Id; groupId?: Id; botIds: Id[]; direct?: never } | DirectGroupInvite;
  revoked?: boolean;
  /** Older posts only. Their referenced material can no longer be revalidated or forwarded. */
  references?: readonly unknown[];
}
export interface BotGroup {
  policy?: GroupPolicy;
  id: Id;
  name: string;
  memberIds: Id[];
  /** Host supplies the first member when omitted. Only empty historical groups have no owner. */
  ownerId?: Id;
}

export type GroupCoordinationMode = "discuss" | "collaborate" | "relay";
export interface GroupCoordinationInput { mode: GroupCoordinationMode; hostId: Id; automatic?: boolean }
export interface GroupPostInput {
  /** Natural project message. Only the host can classify it or bind an approved plan. */
  natural?: { mode: GroupPolicy["mode"]; topicId: Id | null; defaultWorkspaceId?:Id|null;
    /** Older composers promise a confirmation click. Only a direct-mode send with this contract can start work. */
    autoDispatch?: true };
  /** Empty targets let the chair invite specialists. Explicit recipients bound the discussion. */
  organize?: GroupCoordinationMode;
  scope?: Pick<GroupScope,"workspaceId" | "invite" | "batch">;
  id: Id; text: string; targetIds: Id[];
  attachments?: Id[];
  coordination?: GroupCoordinationInput;
}

export interface BotGroupPost {
  acknowledgement?: true;
  scope?: GroupScope;
  coordination?: GroupCoordinationInput & { stage: "input" | "review" | "summary"; rootId: Id; stopped?: boolean; issue?: string;
    organized?: boolean; acting?: boolean; directReply?: boolean;
    /** Explicit selections at send time. Panel members may change as the conversation proceeds. */
    requestedIds?:Id[];
    /** Verified, ordered root ids selected from the same project by the chair, never message text supplied by a client. */
    contextIds?:Id[];
    /** Include the replies from deliberately selected discussion rounds, separately from the person's own constraints. */
    includeContextReplies?:true;
    /** Only the paired device that originated this turn can confirm its proposed work. */
    device?: true;
    resolution?: "directories" | "inspection" | "blocked" | "withdrawn" | "assign" | "approve" | "dispatch" | "progress" | "append" | "recognize" | "revision"; rule?: GroupPolicy["mode"]; priorId?: Id | null;
    progressRootId?:Id; clarification?: true; supplementStartId?:Id;
    /** Relative to the original commission. Zero means no delivery existed at the time of the reply. */
    resultVersion?:number; hasReply?:true; request?:string;
    /** A pending assignment keeps the chair's chosen acceptance checks until the person confirms. */
    contract?:"repair"|"archive-repair";
    /** A confirmed plan may never be reassigned just because the roster or its display order changed. */
    proposedWork?:{botId:Id;stamp:string;kind:"lead"|"execute";title?:string;trial?:true;delegatingChair?:Id};
    defaultWorkspaceId?:Id|null; proposalId?:Id };
  discussion?: { kind:"chat" | "outcome"; version:string; image?:Id };
  images?: import("./entities.js").MessageImage[];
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

/**
 * Bot 持卡 step 5b (2026-12-11): 待确认经验, what waits for the person before it goes into a Bot's files. `general`: the
 * general part of an accepted delivery's lessons, for MEMORY.md. `project`: the project part when the project note
 * could not take it (full, or changed while writing), for that note. `promote`: a line found in two or more of the
 * Bot's project notes, suggested for MEMORY.md.
 */
export const BOT_LESSON_OPEN_LIMIT = 50;
export type BotLessonKind = "general" | "project" | "promote";

export interface BotLessonDecision {
  revision?: string;
  resolution?: "keep" | "replace";
  replaceLine?: number;
  generalText?: string;
}

export interface BotLesson {
  revision?: string;
  existingNotes?: { number: number; line: string; source: string }[];
  unavailable?: string;
  id: Id;
  botId: Id;
  kind: BotLessonKind;
  text: string;
  /** The project note it goes into (project), or the notes the line was found in (promote, two or more). */
  workspaceIds?: Id[];
  /** The delivery it came from (general, project). */
  taskId?: Id;
  taskTitle?: string;
  resultId?: Id;
  /** Why it is waiting instead of written, for a project lesson. */
  reason?: string;
  status: "open" | "adopted" | "dismissed";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** One of a Bot's 工程笔记 (`bots/<id>/projects/<workspaceId>.md`). `name` is null once the project is removed. */
export interface BotProjectNote {
  workspaceId: Id;
  name: string | null;
  length: number;
}

/**
 * 交付统计 (Bot 持卡 step 6, 2026-12-11, plans/bot-card-holder.md 交付统计的口径): one row per project, channel, model,
 * route and card kind of the deliveries a Bot submitted, counting only review events: a direct lead's or the person's
 * 接受 (accepted) or 退回 (returned). Taken from the delivery's own record, so a later holder or model change does not
 * move old results onto someone else.
 */
export interface BotDeliveryStat {
  workspaceId: Id;
  profileId?: Id;
  model?: string | null;
  /** 主控派工组 route of the card ("fallback" for the fallback lane); absent when it was not routed. */
  routeKey?: string;
  /** Deliveries of a lead card the Bot held (its term), apart from its execution cards. */
  lead?: true;
  accepted: number;
  returned: number;
  lastAt: Timestamp;
}

/**
 * Bot 开专题提案 (2026-12-11, plans/bot-card-holder.md「Bot 自己开专题当主控」): a Bot in its own chat proposes a topic
 * it leads, with bot_topic_propose. The Host keeps this record and the person agrees or declines on the card under the
 * reply; agreeing builds the topic from this record, never from chat text. An open proposal expires after
 * BOT_TOPIC_PROPOSAL_TTL_MS.
 */
export const BOT_TOPIC_PROPOSAL_TTL_MS = 7 * 86_400_000;
export const BOT_TOPIC_PROPOSAL_OPEN_LIMIT = 10;
export const BOT_TOPIC_PROPOSAL_GOAL_MAX = 2000;
export const BOT_TOPIC_PROPOSAL_SPLIT_MAX = 8000;

export interface BotTopicProposal {
  id: Id;
  botId: Id;
  /** The Bot's operation id: the same one files and builds once. */
  operationId: string;
  /** The Bot chat and the turn it was filed in; the card shows under that turn's reply. */
  sessionId: Id;
  turnItemId?: Id;
  workspaceId: Id;
  /** The project's name when filed, kept for the card if the project is renamed or removed later. */
  workspaceName: string;
  topicTitle: string;
  goal: string;
  /** true: the lead's cards work in a new shared worktree; false: in the project folder itself. */
  useWorktree: boolean;
  /** Applies to the whole team. Older proposals without an explicit choice remain read-only. */
  readOnly?: boolean;
  split: string;
  status: "open" | "accepted" | "declined" | "expired";
  /** Set once agreed: the lead card and the topic built from this proposal. */
  taskId?: Id;
  topicId?: Id;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

import type { ReleaseDelegationRoutes } from "./release-delegation.js";
export interface BotRemovalPreview {
  revision: string;
  cards: { id: Id; title: string; topic?: string; lead: boolean; column: Task["column"]; busy: boolean }[];
  blocked?: string;
}

export interface BotRoutes extends BotWorkRoutes, GroupWorkRoutes, OutcomeRoutes, PracticeRoutes, ReleaseDelegationRoutes, ExperienceRoutes {
  /** Proposals filed in one Bot chat, newest first; open ones past their time read as expired. */
  "GET /api/sessions/:id/bot-topic-proposals": { req: void; res: BotTopicProposal[] };
  /** accept builds the topic and appoints the Bot as its root lead (same proposal: the same topic); decline sets it aside. */
  "POST /api/bots/:id/topic-proposals/:proposalId/:action": { req: void; res: BotTopicProposal };
  /** Every Bot's 交付统计 rows, for 换持卡人 and the Bot home page. */
  "GET /api/bots/delivery-stats": { req: void; res: { botId: Id; rows: BotDeliveryStat[] }[] };
  "GET /api/bots/:id/lessons": { req: void; res: BotLesson[] };
  /** adopt writes it into MEMORY.md (or the project note), dismiss drops it. */
  "POST /api/bots/:id/lessons/:lessonId/:action": { req: BotLessonDecision; res: BotLesson };
  "GET /api/bots/:id/project-notes": { req: void; res: BotProjectNote[] };
  "GET /api/bots/:id/project-notes/:workspaceId": { req: void; res: { text: string } };
  "PUT /api/bots/:id/project-notes/:workspaceId": { req: { text: string; expected: string | null }; res: BotProjectNote[] };
  "GET /api/bots/:id/suggestions": { req: void; res: BotSuggestion[] };
  "POST /api/bots/:id/suggestions/:suggestionId/:action": { req: void; res: BotSuggestion };
  "GET /api/bots/:id/items": { req: void; res: BotItem[] };
  "POST /api/bots/:id/items": { req: { title: string }; res: BotItem };
  /** The person answers an item waiting on them: recorded on the item and sent to its chat, which resumes the work. */
  "POST /api/bots/:id/items/:itemId/answer": { req: { text: string; expectedVersion?: number }; res: BotItem };
  "POST /api/bots/:id/items/:itemId/comment": { req: { text: string; expectedVersion?: number }; res: BotItem };
  /** The person closes (done / canceled, a reason optional) or reopens (planned / working) an item. */
  "POST /api/bots/:id/items/:itemId/status": { req: { status: BotItemStatus; reason?: string; expectedVersion?: number }; res: BotItem };
  "GET /api/bot-skills/shared": { req: void; res: BotSkillRef[] };
  "PUT /api/bot-skills/shared": { req: { skills: BotSkillRef[] }; res: BotSkillRef[] };
  "POST /api/bot-skills/catalog": { req: { profileId?: Id; workspaceId?: Id | null }; res: BotSkillCatalog };
  "POST /api/bot-mentions/resolve": { req: BotMentionResolve; res: BotMentionDecision };
  "POST /api/bot-mentions": { req: { id: Id; sourceSessionId: Id; text: string; recipients: BotRecipient[]; attachments?:Id[] }; res: { ok: true } };
  "POST /api/bots/:id/mentions": { req: BotRouteInput & { sourceSessionId: Id }; res: { ok: true } };
  "GET /api/bots": { req: void; res: StudioBot[] };
  "GET /api/bots/sidebar": { req: void; res: BotSidebarData };
  "POST /api/bots/import-link": { req: { url: string }; res: BotDraftContent };
  "POST /api/bots": { req: BotInput; res: StudioBot };
  "PUT /api/bots/:id": {
    req: (BotInput & { expectedFiles?: Pick<BotInput, "purpose" | "memory"> })
      | {
        changes: Partial<BotInput>;
        expectedFiles: Partial<Pick<BotInput, "purpose" | "memory">>;
        /** When replacing skills, compare the original assignments and the scope of their catalog in the same save. */
        expectedSkills?: Required<Pick<BotInput, "profileId" | "workspaceId" | "skills">>;
      };
    res: StudioBot;
  };
  "PATCH /api/bots/:id": { req: Partial<Pick<BotInput, "name" | "enabled">>; res: StudioBot };
  "DELETE /api/bots/:id": { req: void; res: { ok: true } };
  "GET /api/bots/:id/removal": { req: void; res: BotRemovalPreview };
  "POST /api/bots/:id/remove-preserving-tasks": { req: { revision: string }; res: { ok: true } };
  "GET /api/bots/:id/chats": { req: void; res: Session[] };
  "PUT /api/bots/:id/chats/:sessionId/keep": { req: { keep: boolean }; res: BotChatRetention };
  "GET /api/bots/:id/files": { req: void; res: BotFiles };
  "GET /api/bots/:id/notes/:name": { req: void; res: { text: string } };
  "PUT /api/bots/:id/notes/:name": { req: { text: string; expected: string | null }; res: BotFiles };
  "POST /api/bots/:id/home": { req: { reset?: boolean; expectedHomeSessionId?: Id }; res: Session };
  "POST /api/bots/:id/chat": { req: Pick<BotRouteInput, "id" | "text"> & { attachments?: Id[] }; res: Session };
  "POST /api/bots/:id/requests": { req: BotRouteInput; res: BotRequest };
  "POST /api/bots/:id/reply": { req: BotReplyInput; res: BotReplyReceipt };
  "GET /api/bot-requests": { req: void; res: BotRequest[] };
  "GET /api/bot-folders": { req: void; res: BotFolder[] };
  "POST /api/bot-folders": { req: BotFolderChange; res: BotFolder[] };
  "GET /api/bot-groups": { req: void; res: (BotGroup & { latestMessageAt?: Timestamp })[] };
  "GET /api/bot-groups/projects/list": { req: void; res: GroupProject[] };
  "POST /api/bot-groups": { req: Omit<BotGroup, "id"> & { ownerId?: Id | null; startWithPlan?: boolean }; res: BotGroup };
  "PUT /api/bot-groups/:id": { req: Omit<BotGroup, "id"> & { ownerId?: Id | null }; res: BotGroup };
  "PATCH /api/bot-groups/:id": { req: Partial<Omit<BotGroup, "id" | "ownerId" | "policy">> & { ownerId?: Id | null; policy?: GroupPolicy | null }; res: BotGroup };
  "DELETE /api/bot-groups/:id": { req: void; res: { ok: true } };
  "GET /api/bot-groups/:id/posts": { req: void; res: BotGroupPost[] };
  "POST /api/bot-groups/:id/posts": { req: GroupPostInput; res: BotGroupPost };
  "POST /api/bot-groups/:id/posts/:postId/revoke": { req: void; res: { ok: true } };
  "POST /api/bot-groups/:id/posts/:postId/stop-coordination": { req: void; res: { ok: true } };
  "POST /api/bot-groups/:id/posts/:postId/replies/:botId/stop": { req: void; res: { ok: true } };
  "POST /api/bot-requests/:id/worker": { req: void | { operationId: Id }; res: { task: Task; session: Session | null; receipt?: Extract<BotLeadOperationReceipt, { action: "worker" }> } };
}
