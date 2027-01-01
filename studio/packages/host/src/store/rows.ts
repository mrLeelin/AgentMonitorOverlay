import type { SQLInputValue } from "node:sqlite";
import { TASK_HOLDER_SOURCES, type Id, type PendingHandoff, type Session, type SessionGoal, type SessionItem, type SessionOptions, type SessionWake, type Task, type TaskColumn, type TaskHolderBot, type TaskModelOverride, type TaskRemote, type Topic, type Workspace } from "@amo-studio/protocol";

import { holderSwitchView, type HolderSwitchPending } from "./holder-switch.js";

// Rows of the store's tables as entities (stage 16 split out of store.ts).

export type Row = Record<string, SQLInputValue>;

export const str = (v: SQLInputValue | undefined): string => v as string;
export const ATTACHMENT_ID = /att-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
export const strOrNull = (v: SQLInputValue | undefined): string | null => (v === null || v === undefined ? null : (v as string));

export function toWorkspace(r: Row): Workspace {
  return {
    id: str(r.id),
    name: str(r.name),
    path: str(r.path),
    ...(r.builtin === "common" ? { builtin: "common" as const } : {}),
    createdAt: str(r.created_at),
    ...(typeof r.archived_at === "string" ? { archivedAt: r.archived_at } : {}),
    ...(typeof r.description === "string" && r.description ? { description: r.description } : {}),
    ...allowedBots(r.allowed_bots),
  };
}

function allowedBots(value: unknown): { allowedBotIds?: string[] } {
  if (typeof value !== "string") return {};
  try {
    const ids = JSON.parse(value) as unknown;
    return Array.isArray(ids) && ids.length ? { allowedBotIds: ids.filter((id): id is string => typeof id === "string") } : {};
  } catch {
    return {};
  }
}

/** Never expose a pending instruction, Bot prompt, tool overrides or permissions on a model badge. */
export function plannedModel(profileId: Id, options?: SessionOptions): NonNullable<Task["plannedModel"]> {
  return { profileId, options: {
    ...(typeof options?.model === "string" ? { model: options.model } : {}),
    ...(typeof options?.effort === "string" ? { effort: options.effort } : {}),
    ...(typeof options?.fast === "boolean" ? { fast: options.fast } : {}),
  } };
}

export function toTask(r: Row): Task {
  const held = holder(r);
  // Multi-path json_extract keeps booleans (including explicit false), and never returns a Bot's prompt.
  const [profile, model, effort, fast] = held.holderBot && !r.remote && !r.archived_at && typeof r.holder_options === "string" ? JSON.parse(r.holder_options) : [];
  return {
    id: str(r.id),
    ...(typeof r.bot_participation === "string" ? { botParticipation: JSON.parse(r.bot_participation) as Task["botParticipation"] } : {}),
    ...(r.commissioned_work === "1" || r.commissioned_work === "chat" || r.commissioned_work === "ordinary" ? { commissionedWork: true as const } : {}),
    ...(r.personal_review === "personal:strict" ? { personalReview: true as const } :
      r.commissioned_work === "chat" || r.commissioned_work === "ordinary" ? { commissionedReviewDisabled: true as const } : {}),
    ...(typeof r.capability_bots === "string" ? { capabilityBots: JSON.parse(r.capability_bots) as Task["capabilityBots"] } : {}),
    ...(typeof r.bot_id === "string" ? { botId: r.bot_id } : {}),
    ...(typeof r.executor_bot === "string" ? { executorBot: JSON.parse(r.executor_bot) as NonNullable<Task["executorBot"]> } : {}),
    ...held,
    ...(typeof r.assignment_mode === "string" ? { assignmentMode: r.assignment_mode as Task["assignmentMode"] } : {}),
    ...(r.dispatch_permission === "read-only" || r.dispatch_permission === "workspace-write" || r.dispatch_permission === "full-access"
      ? { dispatchPermission: r.dispatch_permission === "read-only" ? "read-only" as const : "workspace-write" as const } : {}),
    ...(typeof r.task_brief === "string" ? JSON.parse(r.task_brief) as Pick<Task, "originBrief" | "requiredChecks"> : {}),
    ...(typeof profile === "string" && profile ? { plannedModel: plannedModel(profile, { model, effort, fast }) } : {}),
    ...holderSwitch(r),
    ...(held.holderBot && r.holder_deleted_at ? { holderRemoved: true as const } : {}),
    title: str(r.title),
    // NULL only for tasks of the old cross-workspace area until the Host resolves them at start-up.
    workspaceId: strOrNull(r.workspace_id) ?? "",
    topicId: strOrNull(r.topic_id),
    managerTaskId: strOrNull(r.manager_task_id),
    column: str(r.column_name) as TaskColumn,
    reviewEnteredAt: strOrNull(r.review_entered_at),
    ...(typeof r.description === "string" && r.description ? { description: r.description } : {}),
    ...(typeof r.first_message === "string" && r.first_message ? { firstMessage: r.first_message } : {}),
    ...(r.first_message_attachments ? { firstMessageAttachments: JSON.parse(str(r.first_message_attachments)) as Id[] } : {}),
    ...(Number(r.lead) === 1 ? { lead: true } : {}),
    ...(Number(r.lead) === 1 && r.lead_mode === "local" ? { leadMode: "local" as const } : {}),
    ...(Number(r.relay_auto) === 1 ? { relayAuto: true } : {}),
    ...parseRemote(r.remote),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    archivedAt: strOrNull(r.archived_at),
    ...(Number(r.completion_archived) === 1 ? { completionArchived: true } : {}),
  };
}

/** Bot 持卡 step 2: a holder change not done yet. A damaged record reads as none. */
function holderSwitch(r: Row): Pick<Task, "holderSwitch"> {
  if (typeof r.holder_switch_pending !== "string") return {};
  try { return { holderSwitch: holderSwitchView(JSON.parse(r.holder_switch_pending) as HolderSwitchPending) }; } catch { return {}; }
}

/**
 * Bot 持卡 step 1 (2026-12-11): who holds the card. A lead card is held only by its current term and ignores any
 * executor record (a lead never runs one); other cards read the executor record, older ones as source "person",
 * generation 1. Term sources map to holder sources: tickets and automations are intake, a lead's split is lead, and
 * every source started by the person (manual, user-message, bot-request, legacy-binding) is person.
 */
function holder(r: Row): Pick<Task, "holderBot" | "holderSource" | "holderReason" | "modelOverride" | "holderGeneration"> {
  if (Number(r.lead) === 1) {
    if (typeof r.lead_term_bot_id !== "string") return {};
    const kind = r.lead_term_source;
    return {
      holderBot: { id: r.lead_term_bot_id, name: str(r.lead_term_name), profileId: str(r.lead_term_profile_id), avatar: strOrNull(r.lead_term_avatar) },
      holderSource: kind === "plane" || kind === "automation" ? "intake" : kind === "task-plan" ? "lead" : "person",
      holderGeneration: Number(r.lead_term_generation),
    };
  }
  if (typeof r.executor_bot !== "string") return typeof r.route_decline_reason === "string" ? { holderReason: r.route_decline_reason } : {};
  const source = TASK_HOLDER_SOURCES.find((item) => item === r.executor_source) ?? "person";
  let modelOverride: TaskModelOverride | undefined;
  try {
    modelOverride = typeof r.executor_model_override === "string" ? JSON.parse(r.executor_model_override) as TaskModelOverride : undefined;
  } catch {
    // a damaged override reads as none
  }
  return {
    holderBot: JSON.parse(r.executor_bot) as TaskHolderBot,
    holderSource: source,
    ...(typeof r.executor_reason === "string" && r.executor_reason ? { holderReason: r.executor_reason } : {}),
    ...(modelOverride && typeof modelOverride === "object" ? { modelOverride } : {}),
    holderGeneration: typeof r.executor_generation === "number" || typeof r.executor_generation === "bigint" ? Number(r.executor_generation) : 1,
  };
}

/** 远程 step 2: only a copy of a paired device's task carries the field; a damaged value reads as none. */
function parseRemote(v: unknown): { remote?: TaskRemote } {
  if (typeof v !== "string" || !v) return {};
  try {
    const r = JSON.parse(v) as TaskRemote;
    return r && typeof r === "object" && typeof r.device === "string" ? { remote: r } : {};
  } catch {
    return {};
  }
}

export function toTopic(r: Row): Topic {
  let workspaceIds: Id[] = [];
  try {
    const parsed = JSON.parse(str(r.workspace_ids)) as unknown;
    if (Array.isArray(parsed)) workspaceIds = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    // a damaged list reads as empty
  }
  return {
    id: str(r.id),
    title: str(r.title),
    workspaceIds,
    ...(typeof r.description === "string" && r.description ? { description: r.description } : {}),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    archivedAt: strOrNull(r.archived_at),
  };
}

export function toSession(r: Row): Session {
  return {
    id: str(r.id),
    taskId: strOrNull(r.task_id),
    topicId: strOrNull(r.topic_id),
    parentId: strOrNull(r.parent_id),
    kind: str(r.kind) as Session["kind"],
    ...(r.started_by ? { startedBy: str(r.started_by) } : {}),
    ...(r.report_to ? { reportTo: str(r.report_to) } : {}),
    runtime: str(r.runtime) as Session["runtime"],
    profileId: str(r.profile_id),
    workspaceId: str(r.workspace_id),
    ...(r.cwd ? { cwd: str(r.cwd) } : {}),
    title: str(r.title),
    status: str(r.status) as Session["status"],
    ...(r.bot_conversation === 1 ? { botConversation: true } : {}),
    ...(Number(r.holder_retired) === 1 ? { holderRetired: true as const } : {}),
    ...(r.lead_term_id ? { botLeadTerm: { termId: str(r.lead_term_id), generation: Number(r.lead_generation), botId: str(r.lead_bot_id), name: str(r.lead_name) } } : {}),
    writer: str(r.writer) as Session["writer"],
    runtimeRef: strOrNull(r.runtime_ref),
    options: parseOptions(r.options),
    ...parseWake(r.wake),
    ...parseGoal(r.goal),
    ...parsePendingHandoff(r.pending_handoff),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    archivedAt: strOrNull(r.archived_at),
    endedAt: strOrNull(r.ended_at),
    ...(r.collaboration_notice_at ? { collaborationNoticeAt: String(r.collaboration_notice_at) } : {}),
    ...(r.reply_reported ? { previousAttentionAt: strOrNull(r.previous_attention_at) } : {}),
  };
}

/** Missing snapshots belong to older sessions; an explicit null records a native clear. */
function parseGoal(v: unknown): { goal?: SessionGoal | null } {
  if (typeof v !== "string" || !v) return {};
  try {
    const goal = JSON.parse(v) as SessionGoal | null;
    if (goal === null) return { goal: null };
    if (!goal || typeof goal !== "object" || typeof goal.threadId !== "string" || typeof goal.objective !== "string") return {};
    if (!["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"].includes(goal.status)) return {};
    if (![goal.tokensUsed, goal.timeUsedSeconds, goal.createdAt, goal.updatedAt].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return {};
    if (goal.tokenBudget !== null && !(typeof goal.tokenBudget === "number" && Number.isFinite(goal.tokenBudget) && goal.tokenBudget > 0)) return {};
    return { goal };
  } catch {
    return {};
  }
}

/** Only a session something will wake carries the field. */
function parseWake(v: unknown): { wake?: SessionWake } {
  if (typeof v !== "string" || !v) return {};
  try {
    const o = JSON.parse(v) as SessionWake;
    return o.loop || o.limit ? { wake: o } : {};
  } catch {
    return {};
  }
}

function parsePendingHandoff(v: unknown): { pendingHandoff?: PendingHandoff } {
  if (typeof v !== "string" || !v) return {};
  try {
    const o = JSON.parse(v) as PendingHandoff;
    if (!o || typeof o !== "object" || typeof o.fromRuntime !== "string" || typeof o.fromProfileId !== "string" || typeof o.fromLabel !== "string") return {};
    return { pendingHandoff: o };
  } catch {
    return {};
  }
}

function parseOptions(v: unknown): SessionOptions {
  if (typeof v !== "string" || !v) return {};
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    const out: SessionOptions = {};
    for (const k of ["model", "effort", "permission"] as const) if (typeof o[k] === "string" && o[k]) out[k] = o[k] as string;
    if (o.executionMode === "read-only" || o.executionMode === "limited" || o.executionMode === "standard" || o.executionMode === "full") out.executionMode = o.executionMode;
    if (o.standardPermissionPinned === true) out.standardPermissionPinned = true;
    if (o.executionMode !== undefined && !out.executionMode) out.executionMode = "read-only";
    if (o.executionPin === "read-only" || o.executionPin === "limited" || o.executionPin === "standard") out.executionPin = o.executionPin;
    else if (o.executionPin !== undefined) out.executionPin = "read-only";
    if (o.followsTask === true) out.followsTask = true;
    if (typeof o.fast === "boolean") out.fast = o.fast;
    // MCP 设置 (2026-11-04): the session's own choices by server name.
    if (o.mcp && typeof o.mcp === "object" && !Array.isArray(o.mcp)) {
      const mcp = Object.fromEntries(Object.entries(o.mcp as Record<string, unknown>).filter(([, x]) => typeof x === "boolean")) as Record<string, boolean>;
      if (Object.keys(mcp).length) out.mcp = mcp;
    }
    return out;
  } catch {
    return {};
  }
}

export function toItem(r: Row): SessionItem {
  return { ...(JSON.parse(str(r.body)) as object), seq: Number(r.seq) } as SessionItem;
}
