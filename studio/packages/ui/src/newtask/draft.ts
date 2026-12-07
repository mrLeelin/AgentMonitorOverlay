import { useCallback, useEffect, useRef, useState } from "react";
import { readOnlyBotPermission, supportsLeadRuntime, type HostRoutes, type ModelProfile, type NewTaskInput, type Session, type SessionOptions, type SubsessionSetup, type Task } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { defaultProfile, rememberProfile, rememberWorkspace, repick } from "../lib/profiles.js";
import { isHiddenPick, rememberPick, type ModelPick } from "../lib/recents.js";
import { subSessionSetups, withMentionRefs, type MentionPick, type SubSessionSpec } from "../attach/mentions.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { activateDraftGoal, draftGoalInput, readPendingGoalStart, savePendingGoalStart, type DraftGoal } from "./goalStart.js";

// The task being written: one draft, shared by the draft task page and the quick bar (Ctrl N), kept across restarts
// so leaving the page never loses it.

export interface TaskDraft {
  /** The task's own name; empty: taken from the first sentence. */
  title: string;
  text: string;
  /** null: no project (the common folder). */
  projectId: string | null;
  topicId: string | null;
  pick: ModelPick;
  /** Effort and permissions; the model comes from `pick`. */
  options: Omit<SessionOptions, "model">;
  /** Coordinate a task in the selected topic with a local read-only session. */
  localLead?: boolean;
  /** Optional routing group id referenced when localLead is true; null/absent uses global default. */
  routingGroupId?: string | null;
  /** 总主控的共享执行树 (2026-12-02): false keeps the lead and its cards in the project folder; unset means one shared tree. */
  leadWorktree?: false;
  leadBranch?: string;
  /** Explicit Goal mode; the first sentence is the native objective. */
  goal?: DraftGoal;
  /** The Bot selected to start the task's first session. */
  executor?: { id: string; name: string };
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
    const d = readStoredJson(KEY) as Partial<TaskDraft> | null | undefined;
    if (!d || typeof d !== "object") return fresh;
    const pick = d.pick && profiles.some((p) => p.id === d.pick!.profileId && !p.hidden && !p.unavailable) ? d.pick : fresh.pick;
    return {
      title: typeof d.title === "string" ? d.title : "",
      text: typeof d.text === "string" ? d.text : "",
      projectId: typeof d.projectId === "string" ? d.projectId : null,
      topicId: typeof d.topicId === "string" ? d.topicId : null,
      pick,
      options: d.options && typeof d.options === "object" ? d.options : {},
      ...(d.localLead === true && typeof d.topicId === "string" && d.topicId ? {
        localLead: true,
        ...(d.leadWorktree === false ? { leadWorktree: false as const } : {}),
        ...(typeof d.projectId === "string" && typeof d.leadBranch === "string" && d.leadBranch ? { leadBranch: d.leadBranch } : {}),
      } : {}),
      ...(d.goal && typeof d.goal === "object" ? { goal: { tokenBudget: typeof d.goal.tokenBudget === "string" ? d.goal.tokenBudget : "", roundBudget: typeof d.goal.roundBudget === "string" ? d.goal.roundBudget : "" } } : {}),
      ...(typeof d.executor?.id === "string" && typeof d.executor.name === "string" ? { executor: { id: d.executor.id, name: d.executor.name } } : {}),
      ...(d.refs && typeof d.refs === "object" ? { refs: cleanRefs(d.refs) } : {}),
    };
  } catch {
    return fresh;
  }
}

const isSpec = (v: unknown): v is SubSessionSpec => {
  const o = v as Partial<SubSessionSpec> | null;
  return !!o && typeof o === "object" && typeof o.profileId === "string" && typeof o.model === "string" && typeof o.modelName === "string" && (o.modelId === null || typeof o.modelId === "string");
};

/** Stored picks that still make sense (a project, task or session with its id, or a sub-session setup). */
function cleanRefs(refs: object): Record<string, MentionPick> {
  const out: Record<string, MentionPick> = {};
  for (const [name, p] of Object.entries(refs) as Array<[string, Partial<MentionPick> | null]>) {
    // 开子会话 (2026-11-05: offered on the new-task page too): its setup, as the dialog made it.
    if (p && typeof p === "object" && p.kind === "subsession" && "spec" in p && isSpec(p.spec)) {
      out[name] = { kind: "subsession", spec: p.spec };
      continue;
    }
    if (!p || typeof p !== "object" || !("id" in p) || typeof p.id !== "string") continue;
    if (p.kind === "task") out[name] = { kind: "task", id: p.id };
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
      if (!isolated) save(fixed);
      return fixed;
    });
  }, [profiles, draft.pick.profileId, modelHidden, isolated]);
  const update = useCallback((patch: Partial<TaskDraft>) => {
    setDraft((cur) => {
      const next = { ...cur, ...patch };
      if (!next.topicId) delete next.localLead;
      if (!next.localLead || next.projectId !== cur.projectId) delete next.leadBranch;
      if (patch.pick && patch.pick.profileId !== cur.pick.profileId) next.options = {};
      if (!isolated) save(next);
      return next;
    });
  }, [isolated]);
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

export async function submitDraft(link: HostLink, draft: TaskDraft, file: boolean, attachments: readonly string[] = [], resumeFrom?: string, subsessions?: readonly SubsessionSetup[], runtime?: ModelProfile["runtime"], worktree?: WorktreeChoice, create?: CreateTaskFromDraft): Promise<{ task: Task; session: Session | null }> {
  if ((!create || draft.goal) && readPendingGoalStart()) throw new Error("已有一次 Goal 开启尚未完成，请回到新建任务页重试或进入已建会话。");
  if (draft.executor && (file || resumeFrom || draft.goal || create)) throw new Error("执行机器人需要在本机直接开始新的任务会话。");
  const localLead = !!draft.topicId && draft.localLead === true;
  if (localLead) {
    if (!supportsLocalLead(runtime)) throw new Error(LOCAL_LEAD_MODEL_REQUIRED);
    if (resumeFrom || worktree || draft.executor || create) throw new Error("主控任务需要使用所选模型启动新的本地只读会话。");
  }
  const text = draftText(draft);
  if (draft.goal && (file || resumeFrom || attachments.length)) throw new Error(file ? "Goal 需要直接开始，不能放进待办。" : resumeFrom ? "接续已有会话请在会话内开启 Goal。" : "Goal 直接启动暂不带图片，请关闭 Goal 发送图片，再在会话内开启。");
  const goal = draft.goal ? draftGoalInput(text, draft.goal, runtime) : undefined;
  // 子会话设定 named in the first message (2026-11-05): kept by the Host for the task's first session.
  const setups = subsessions ?? (draft.refs ? subSessionSetups(draft.text, new Map(Object.entries(draft.refs))) : []);
  const options: SessionOptions = { ...draft.options, ...(draft.pick.model ? { model: draft.pick.model } : {}) };
  if (localLead) options.permission = readOnlyBotPermission(runtime ?? "");
  const request: NewTaskInput = {
    ...(draft.title.trim() ? { title: draft.title.trim() } : file || goal ? { title: text.split("\n")[0]!.slice(0, 60) } : {}),
    workspaceId: draft.projectId,
    topicId: draft.topicId,
    ...(localLead ? {
      lead: true,
      leadMode: "local" as const,
      ...(draft.routingGroupId ? { routingGroupId: draft.routingGroupId } : {}),
      ...(draft.leadWorktree === false ? { leadWorktree: false } : {}),
      ...(draft.leadBranch ? { leadBranch: draft.leadBranch } : {}),
    } : {}),
    // The native setter may fail after the task exists. Keep the objective visible on that task too.
    ...(goal ? { description: text } : {}),
    ...(worktree ? { worktree } : {}),
    // 放进待办 (2026-11-05): the sentence is kept on the task for its first session; it used to be cut to the title.
    ...(file
      ? { firstMessage: attachments.length ? { text, attachments: [...attachments] } : text }
      : { firstSession: { profileId: draft.pick.profileId, ...(!goal && text ? { text } : {}), ...(Object.keys(options).length ? { options } : {}), ...(attachments.length ? { attachments: [...attachments] } : {}), ...(resumeFrom ? { resumeFrom } : {}), ...(setups.length ? { subsessions: [...setups] } : {}) } }),
  };
  let created: Awaited<ReturnType<CreateTaskFromDraft>>;
  try {
    created = create ? await create(request) : draft.executor
      ? await call(link, "POST /api/tasks/execute-with-bot", {}, { ...request, executorBotId: draft.executor.id })
      : await call(link, "POST /api/tasks", {}, request);
  } catch (err) {
    if (draft.executor && err instanceof HostApiError && err.status === 404 && err.message.startsWith("no route for ")) {
      throw new Error("当前 Studio 后台版本不支持从新建任务启动机器人。草稿已保留，请在会话结束后重启新版 Studio。");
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
  if (!file && !draft.executor) {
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
