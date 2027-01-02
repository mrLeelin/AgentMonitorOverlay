import { useCallback, useEffect, useRef, useState } from "react";
import { modelExecution, readOnlyBotPermission, supportsLeadRuntime, type ExecutionMode, type HostRoutes, type ModelProfile, type NewTaskInput, type Session, type SessionOptions, type Task, type TaskExecutionChoice } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { defaultProfile, rememberProfile, rememberWorkspace, repick } from "../lib/profiles.js";
import { isHiddenPick, rememberPick, type ModelPick } from "../lib/recents.js";
import { withMentionRefs, type MentionPick } from "../attach/mentions.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { draftPermission } from "../lib/choices.js";
import { showToast } from "../lib/toast.js";
import { activateDraftGoal, draftGoalInput, readPendingGoalStart, savePendingGoalStart, type DraftGoal } from "./goalStart.js";

// The task being written: one draft, shared by the draft task page and the quick bar (Ctrl N), kept across restarts
// so leaving the page never loses it.

export interface TaskDraft {
  /** The task's own name; empty: taken from the first sentence. */
  title: string;
  text: string;
  /** null: no project (the common folder). */
  projectId: string | null;
  worktreeSelection?: { workspaceId: string; choice: WorktreeChoice };
  topicId: string | null;
  pick: ModelPick;
  /** Effort and permissions; the model comes from `pick`. */
  options: Omit<SessionOptions, "model">;
  /** Coordinate a task in the selected topic with a local read-only session. */
  localLead?: boolean;
  requireUserReview?: boolean;
  /** Optional routing group id referenced when localLead is true; null/absent uses global default. */
  routingGroupId?: string | null;
  preferredBotGroupId?: string;
  /** True requires an independent checkout. Unset keeps the in-place fallback for projects without a Git commit. */
  leadWorktree?: boolean;
  leadBranch?: string;
  leadCheckoutMode?: NewTaskInput["leadCheckoutMode"];
  /** Explicit Goal mode; the first sentence is the native objective. */
  goal?: DraftGoal;
  /** Optional task-level execution permission choice (2026-12-28). Historical drafts never retain write elevation. */
  executionChoice?: TaskExecutionChoice;
  executionProjectMode?: ExecutionMode;
  executionPolicyRevision?: string;
  executionConfirmed?: boolean;
  capabilityBots?: Task["capabilityBots"];
  /**
   * What the「@名字」in the text point at (2026-10-29: projects, tasks, sessions, as in a session's composer); the first
   * message says so (withMentionRefs). Never the task's own project or topic.
   */
  refs?: Record<string, MentionPick>;
}

const KEY = "amo.taskDraft";

export type WorktreeChoice = NonNullable<HostRoutes["POST /api/tasks"]["req"]["worktree"]>;

export function emptyDraft(profiles: readonly ModelProfile[]): TaskDraft {
  return { title: "", text: "", projectId: null, topicId: null, pick: { profileId: defaultProfile(profiles)?.id ?? "", model: null }, options: {} };
}

function load(profiles: readonly ModelProfile[]): TaskDraft {
  const fresh = emptyDraft(profiles);
  try {
    const d = readStoredJson(KEY) as Partial<TaskDraft> & { executor?: { id: string; name: string } } | null | undefined;
    if (!d || typeof d !== "object") return fresh;
    // An unfinished single-Bot draft becomes one visible capability chip. Keep the person's original model pick.
    const refs = Array.isArray(d.capabilityBots) ? d.capabilityBots : d.executor ? [d.executor] : [];
    const capabilityBots = refs.filter(ref => typeof ref?.id === "string" && typeof ref.name === "string");
    const pick = d.pick && profiles.some((p) => p.id === d.pick!.profileId && !p.hidden && !p.unavailable) ? d.pick : fresh.pick;
    // Older presets and stored drafts included a channel grant. The quick-start bar has no
    // permission picker, so it must not restart with an invisible permission override.
    const { permission, executionMode: _mode, ...stored } = d.options && typeof d.options === "object" ? d.options : {};
    const options = permission === "read-only" || permission === "plan" || permission === "workspace-write" ? { ...stored, permission } : stored;
    // Historical drafts may retain an explicit read-only restriction, but never auto-restore a writable exception.
    const restoredChoice = d.executionChoice === "read-only" ? ("read-only" as const) : undefined;
    const saved = d.worktreeSelection;
    const worktreeSelection = !d.localLead && typeof d.projectId === "string" && saved?.workspaceId === d.projectId &&
      saved.choice && typeof saved.choice === "object" && !Array.isArray(saved.choice) ? {
        workspaceId: d.projectId,
        choice: {
          ...(typeof saved.choice.branch === "string" && saved.choice.branch ? { branch: saved.choice.branch } : {}),
          ...(typeof saved.choice.sparse === "boolean" ? { sparse: saved.choice.sparse } : {}),
        },
      } : undefined;
    return {
      title: typeof d.title === "string" ? d.title : "",
      text: typeof d.text === "string" ? d.text : "",
      projectId: typeof d.projectId === "string" ? d.projectId : null,
      ...(worktreeSelection ? { worktreeSelection } : {}),
      topicId: typeof d.topicId === "string" ? d.topicId : null,
      ...(d.requireUserReview === true ? { requireUserReview: true } : {}),
      pick,
      options,
      ...(d.localLead === true && typeof d.topicId === "string" && d.topicId ? {
        localLead: true,
        ...(typeof d.preferredBotGroupId === "string" && d.preferredBotGroupId ? { preferredBotGroupId:d.preferredBotGroupId } : {}),
        ...(typeof d.routingGroupId === "string" && d.routingGroupId ? { routingGroupId:d.routingGroupId } : {}),
        ...(d.leadWorktree === false || d.leadWorktree === true && typeof d.projectId === "string" ? { leadWorktree: d.leadWorktree } : {}),
        ...(typeof d.projectId === "string" && typeof d.leadBranch === "string" && d.leadBranch ? { leadBranch: d.leadBranch } : {}),
        ...(typeof d.projectId === "string" && d.leadWorktree !== false && (d.leadCheckoutMode === "full" || d.leadCheckoutMode === "sparse") ? { leadCheckoutMode: d.leadCheckoutMode } : {}),
      } : {}),
      ...(d.goal && typeof d.goal === "object" ? { goal: { tokenBudget: typeof d.goal.tokenBudget === "string" ? d.goal.tokenBudget : "", roundBudget: typeof d.goal.roundBudget === "string" ? d.goal.roundBudget : "" } } : {}),
      ...(restoredChoice ? { executionChoice: restoredChoice } : {}),
      ...(capabilityBots.length ? { capabilityBots } : {}),
      ...(d.refs && typeof d.refs === "object" ? { refs: cleanRefs(d.refs) } : {}),
    };
  } catch {
    return fresh;
  }
}

/** Ignore retired sub-session setups in older drafts, leaving the person's text intact. */
function cleanRefs(refs: object): Record<string, MentionPick> {
  const out: Record<string, MentionPick> = {};
  for (const [name, p] of Object.entries(refs) as Array<[string, Partial<MentionPick> | null]>) {
    if (!p || typeof p !== "object" || !("id" in p) || typeof p.id !== "string") continue;
    if (p.kind === "bot" && p.binding && typeof p.binding.key === "string" && Number.isSafeInteger(p.binding.at))
      out[name] = { kind: "bot", id: p.id, binding: p.binding };
    else if (p.kind === "routing") out[name] = { kind: "routing", id: p.id };
    else if (p.kind === "task") out[name] = { kind: "task", id: p.id };
    else if (p.kind === "topic") out[name] = { kind: "topic", id: p.id };
    else if (p.kind === "session") out[name] = { kind: "session", id: p.id, taskId: typeof p.taskId === "string" ? p.taskId : null };
    else if (p.kind === "project" && typeof p.path === "string") out[name] = { kind: "project", id: p.id, path: p.path };
  }
  return out;
}

/** The first message as sent: the text, then what its「@名字」point at. */
export function draftText(draft: Pick<TaskDraft, "text" | "refs">): string {
  const text = draft.text.trim();
  return draft.refs ? withMentionRefs(text, new Map(Object.entries(draft.refs))) : text;
}

const save = (d: TaskDraft): void => writeStoredJson(KEY, d);

/** The shared draft. `update` merges; switching the model drops an effort or permission the new one may not take. */
export function useTaskDraft(profiles: readonly ModelProfile[], initial?: Partial<TaskDraft>) {
  const isolated = initial !== undefined;
  const [draft, setDraft] = useState<TaskDraft>(() => initial ? { ...emptyDraft(profiles), ...initial } : load(profiles));
  const latest = useRef(draft);
  latest.current = draft;
  useEffect(() => {
    if (isolated) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY) setDraft(load(profiles));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [profiles, isolated]);
  // A model hidden in 设置 → 模型 after the draft took it gives way to the default (问题 #14); so does an empty pick
  // once the profiles have loaded.
  const modelHidden = isHiddenPick(draft.pick.profileId, draft.pick.model);
  useEffect(() => {
    const next = repick(profiles, draft.pick.profileId) ?? (modelHidden ? draft.pick.profileId : null);
    if (next === null) return;
    setDraft((cur) => {
      const fixed = { ...cur, pick: { profileId: next, model: null }, options: {} };
      if (cur.executionConfirmed || cur.executionChoice === "full" || cur.options.permission) {
        fixed.executionChoice = "read-only";
        delete fixed.executionConfirmed;
        delete fixed.executionProjectMode;
        delete fixed.executionPolicyRevision;
      }
      if (!isolated) save(fixed);
      return fixed;
    });
  }, [profiles, draft.pick.profileId, modelHidden, isolated]);
  const update = useCallback((patch: Partial<TaskDraft>) => {
    const before = latest.current;
    const carried = patch.pick && draftPermission(before.options.permission, profiles, before.pick.profileId, patch.pick.profileId);
    if (carried === null) {
      showToast({ text: "该渠道不支持你选择的执行权限，已保留原模型。", error: true });
      return;
    }
    setDraft((cur) => {
      const next = { ...cur, ...patch };
      if (!next.topicId) delete next.localLead;
      // The working directory doesn't change the actor. A provider change can only narrow a saved choice.
      if (next.pick.profileId !== cur.pick.profileId && next.executionChoice && next.executionChoice !== "inherit") {
        const runtime = profiles.find(p => p.id === next.pick.profileId)?.runtime;
        if (runtime && modelExecution(next.executionChoice, runtime)?.executionMode === "read-only") {
          next.executionChoice = "read-only";
          delete next.executionConfirmed;
        }
      }
      if (next.localLead || next.worktreeSelection?.workspaceId !== next.projectId) delete next.worktreeSelection;
      if (!next.localLead || next.projectId !== cur.projectId) {
        delete next.leadBranch;
        delete next.leadCheckoutMode;
        if (next.leadWorktree) delete next.leadWorktree;
      }
      if (next.leadWorktree === false) delete next.leadCheckoutMode;
      if (patch.pick && patch.pick.profileId !== cur.pick.profileId) {
        const { permission: _previous, executionMode: _mode, ...modelOptions } = patch.options ?? {};
        next.options = { ...modelOptions, ...(carried ? { permission: carried } : {}) };
      }
      else if (patch.pick && patch.pick.model !== cur.pick.model && !patch.options && cur.options.effort === "persistent" && profiles.find(p => p.id === cur.pick.profileId)?.runtime === "codex") {
        next.options = { ...cur.options };
        delete next.options.effort;
      }
      if (!isolated) save(next);
      return next;
    });
  }, [isolated, profiles]);
  const reset = useCallback(
    (keep: Partial<TaskDraft> = {}) => {
      const next = { ...emptyDraft(profiles), pick: latest.current.pick, ...keep };
      if (!isolated) save(next);
      setDraft(next);
    },
    [profiles, isolated],
  );
  return { draft, update, reset };
}

/**
 * Creates the task: `file` only files it in 待办 (no session, no model call); otherwise its first session starts.
 * Uploaded images go with the first message, or stay with a filed task until its first session starts.
 */
/** `resumeFrom` (接续已有会话, 2026-11-05): the outside Claude session the first session goes on from; the text may be empty then. */
export type CreateTaskFromDraft = (input: NewTaskInput) => Promise<{ task: Task; session: Session | null; existing?: boolean }>;

export const LOCAL_LEAD_MODEL_REQUIRED = "请选择可用的本机模型来启动主控任务。";
export const supportsLocalLead = (runtime?: ModelProfile["runtime"]): boolean => !!runtime && supportsLeadRuntime(runtime);

export async function submitDraft(link: HostLink, draft: TaskDraft & Pick<NewTaskInput, "canvasCenter">, file: boolean, attachments: readonly string[] = [], resumeFrom?: string, runtime?: ModelProfile["runtime"], worktree?: WorktreeChoice, create?: CreateTaskFromDraft): Promise<{ task: Task; session: Session | null }> {
  if ((!create || draft.goal) && readPendingGoalStart()) throw new Error("已有一次 Goal 开启尚未完成，请回到新建任务页重试或进入已建会话。");
  const capabilityBotIds = draft.capabilityBots?.map(bot => bot.id);
  if (capabilityBotIds?.length && (resumeFrom || draft.goal || create)) throw new Error("请在普通新任务中引用机器人能力。");
  const localLead = !!draft.topicId && draft.localLead === true;
  if (draft.worktreeSelection && (!worktree || draft.worktreeSelection.workspaceId !== draft.projectId)) throw new Error("草稿指定了独立工作树，请在新建任务页确认项目和工作目录。");
  if (localLead) {
    if (!supportsLocalLead(runtime)) throw new Error(LOCAL_LEAD_MODEL_REQUIRED);
    if (resumeFrom || worktree || create) throw new Error("主控任务需要使用所选模型启动新的本地只读会话。");
  }
  const text = draftText(draft);
  if (draft.goal && (file || resumeFrom || attachments.length)) throw new Error(file ? "Goal 需要直接开始，不能放进待办。" : resumeFrom ? "接续已有会话请在会话内开启 Goal。" : "Goal 直接启动暂不带图片，请关闭 Goal 发送图片，再在会话内开启。");
  const goal = draft.goal ? draftGoalInput(text, draft.goal, runtime) : undefined;
  const options: SessionOptions = { ...draft.options, ...(draft.pick.model ? { model: draft.pick.model } : {}) };
  if (localLead) options.permission = readOnlyBotPermission(runtime ?? "");
  const request: NewTaskInput = {
    ...(draft.title.trim() ? { title: draft.title.trim() } : file || goal ? { title: text.split("\n")[0]!.slice(0, 60) } : {}),
    workspaceId: draft.projectId,
    topicId: draft.topicId,
    ...(draft.requireUserReview && !create ? { requireUserReview: true } : {}),
    ...(draft.canvasCenter ? { canvasCenter: draft.canvasCenter } : {}),
    ...(localLead ? {
      lead: true,
      leadMode: "local" as const,
      ...(draft.routingGroupId ? { routingGroupId: draft.routingGroupId } : {}),
      ...(draft.preferredBotGroupId ? { preferredBotGroupId: draft.preferredBotGroupId } : {}),
      ...(draft.leadWorktree === undefined ? {} : { leadWorktree: draft.leadWorktree }),
      ...(draft.leadBranch ? { leadBranch: draft.leadBranch } : {}),
      ...(draft.leadWorktree !== false && draft.leadCheckoutMode ? { leadCheckoutMode: draft.leadCheckoutMode } : {}),
    } : {}),
    // The native setter may fail after the task exists. Keep the objective visible on that task too.
    ...(goal ? { description: text } : {}),
    ...(worktree ? { worktree } : {}),
    ...(!localLead && draft.executionChoice && draft.executionChoice !== "inherit" ? {
      executionSetting: {
        mode: draft.executionChoice,
        ...(draft.executionChoice !== "read-only" && draft.executionPolicyRevision ? { revision: draft.executionPolicyRevision, workspaceId: draft.projectId || undefined } : {}),
        ...(draft.executionProjectMode ? { projectMode: draft.executionProjectMode } : {}),
        ...(draft.executionConfirmed ? { confirmElevation: true } : {}),
      },
    } : {}),
    // 放进待办 (2026-11-05): the sentence is kept on the task for its first session; it used to be cut to the title.
    ...(file
      ? { firstMessage: attachments.length ? { text, attachments: [...attachments] } : text }
      : { firstSession: { profileId: draft.pick.profileId, ...(!goal && text ? { text } : {}), ...(Object.keys(options).length ? { options } : {}), ...(attachments.length ? { attachments: [...attachments] } : {}), ...(resumeFrom ? { resumeFrom } : {}) } }),
  };
  let created: Awaited<ReturnType<CreateTaskFromDraft>>;
  try {
    created = create ? await create(request) : capabilityBotIds?.length
      ? await call(link, "POST /api/tasks/with-capabilities", {}, { ...request, capabilityBotIds })
      : await call(link, "POST /api/tasks", {}, request);
  } catch (err) {
    if (capabilityBotIds?.length && err instanceof HostApiError && err.status === 404 && err.message.startsWith("no route for ")) {
      throw new Error("当前 Studio 后台版本不支持引用机器人能力。草稿已保留，请在会话结束后重启新版 Studio。");
    }
    throw err;
  }
  if (created.existing) return created;
  if (goal && created.session) {
    // Persist before activation: an error or a renderer reload must not turn Retry into a duplicate task.
    const pending = { taskId: created.task.id, sessionId: created.session.id, goal };
    savePendingGoalStart(pending);
    await activateDraftGoal(link, pending);
  }
  if (!file) {
    rememberProfile(draft.pick.profileId);
    rememberPick(draft.pick);
  }
  if (draft.projectId) rememberWorkspace(draft.projectId);
  return created;
}

/** An `@名字` (or, in older uses, `#名字`) being typed right before the caret. */
export interface Mention {
  sign: "@" | "#";
  query: string;
  start: number;
  end: number;
}

export function mentionAt(text: string, caret: number): Mention | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)([@#])([^\s@#]*)$/.exec(before);
  if (!m) return null;
  const start = before.length - m[3]!.length - 1;
  return { sign: m[2] as "@" | "#", query: m[3]!, start, end: caret };
}

/** The text with the mention taken out (and the doubled space it leaves). */
export function withoutMention(text: string, mention: Mention): string {
  return (text.slice(0, mention.start) + text.slice(mention.end)).replace(/ {2,}/g, " ");
}
