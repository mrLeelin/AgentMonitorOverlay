import { defaultBotPermission, readOnlyBotPermission, supportsReadOnlyBotRuntime, type BotInput, type BotSkillRef, type Id, type Session, type SessionOptions, type TaskHolderBot, type TaskHolderSource, type TaskModelOverride } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { workOrder } from "../../store/work-order.js";
import { TASK_EXECUTOR_PREFIX } from "../../store/kv-keys.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { HostError } from "../../core/shared.js";
import { botPermissionOptions, dispatchPermissionId } from "../../runtime/permissions.js";
import { replaceWorktreeInstructions, sessionWorktreeInstructions, PLAIN_SPARSE_RULE, SPARSE_PEER_RULE, SPARSE_RULE } from "../checkout/registry.js";
import { projectNoteText, readBotFiles } from "./files.js";
import { lessonConflicts } from "./lessons.js";
import { cardMemory, selectProjectNote } from "./memory-card.js";
import { botCanSeeProject, executionPermissionId, narrowerExecutionMode, sessionExecutionMode, type ExecutionMode } from "@amo-studio/protocol";
import { effectiveTaskExecution, executionGrant, isTaskEffectivelyReadOnly, projectExecutionRule, type WriteMode } from "../../store/execution-policy.js";

export { cardMemory, selectAdditionalMemory, selectProjectNote } from "./memory-card.js";
export const BOTS_ENABLED_KEY = "bots.enabled";
export const CONFIRM_BOT_HOME_RESET_KEY = "bots.confirmHomeReset";
export const BOT_CONTEXT_GUIDANCE = "收到 AMO Studio 的 [AMO_BOT_CONTEXT] 时，以其中的身份、职责、长期记忆和已分配技能替换旧资料。当前任务和授权仍以本会话的约定为准。";

export function withBotContextGuidance(prompt?: string): string {
  return prompt?.includes(BOT_CONTEXT_GUIDANCE) ? prompt : [prompt, BOT_CONTEXT_GUIDANCE].filter(Boolean).join("\n\n");
}

export const botsEnabled = (store: Store): boolean => store.getKv(BOTS_ENABLED_KEY)?.value !== "0";

/**
 * 持卡记录 of a non-lead card (Bot 持卡 step 1, 2026-12-11). source, generation and the rest were added without a
 * migration: records saved before them read as source "person", generation 1 (here and in store.ts TASK_SELECT).
 */
export interface TaskExecutor {
  bot: TaskHolderBot;
  runtime?: Session["runtime"];
  assignment?: { workspaceId: Id; mode: NonNullable<BotInput["assignmentPolicy"]>["mode"]; permission: string };
  source: TaskHolderSource;
  reason?: string;
  generation: number;
  modelOverride?: TaskModelOverride;
  profileId: Id;
  options: SessionOptions;
  prompt: string;
  skills: BotSkillRef[];
}

export function taskExecutor(store: Store, taskId: Id | null): TaskExecutor | undefined {
  const saved = taskId && store.getKv(TASK_EXECUTOR_PREFIX + taskId);
  if (!saved) return undefined;
  const executor = JSON.parse(saved.value) as Partial<TaskExecutor> & Omit<TaskExecutor, "source" | "generation">;
  return { ...executor, source: executor.source ?? "person", generation: executor.generation ?? 1 };
}

export function saveTaskExecutor(store: Store, taskId: Id, executor: TaskExecutor): void {
  store.setKv(TASK_EXECUTOR_PREFIX + taskId, JSON.stringify(executor));
}

/**
 * The person changed a held card's model, effort or Fast in a session (Bot 持卡 step 2, decision 2, 2026-12-11): same channel,
 * so the Bot keeps the card. Later sessions use the new choice; modelOverride keeps the Bot's own model for 人工改 and
 * goes away when both model and effort are back to their original settings. Returns whether the record changed.
 */
export function recordModelOverride(store: Store, taskId: Id, options: SessionOptions, previous?: SessionOptions): boolean {
  const executor = taskExecutor(store, taskId);
  if (!executor) return false;
  const baseline = previous ?? executor.options;
  const fastChanged = options.fast !== baseline.fast && options.fast !== executor.options.fast;
  if (fastChanged) {
    if (options.fast === undefined) delete executor.options.fast;
    else executor.options.fast = options.fast;
  }
  // A Fast-only edit can repeat model and effort filled from the profile. Don't pin them or mark a manual model edit.
  const model = options.model ?? null;
  const effort = options.effort;
  if ((options.model === baseline.model && effort === baseline.effort) ||
      (executor.options.model === options.model && executor.options.effort === effort)) {
    if (fastChanged) saveTaskExecutor(store, taskId, executor);
    return fastChanged;
  }
  // The first session may have inherited channel defaults. Legacy overrides only kept the original model.
  const original = executor.modelOverride?.from;
  const from = original
    ? { ...original, effort: original.effort === undefined ? executor.options.effort ?? null : original.effort }
    : { profileId: executor.profileId, model: baseline.model ?? null, effort: baseline.effort ?? null };
  const { model: _model, effort: _effort, ...rest } = executor.options;
  const next: TaskExecutor = { ...executor, options: { ...rest, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } };
  if (from.model === model && from.effort === (effort ?? null)) delete next.modelOverride;
  else next.modelOverride = { from, to: { profileId: executor.profileId, model, effort: effort ?? null }, at: new Date().toISOString() };
  saveTaskExecutor(store, taskId, next);
  return true;
}

export function enabledExecutorBot(store: Store, botId: Id): BotInput {
  assertBotsEnabled(store);
  const row = store.db.prepare("SELECT data FROM studio_bots WHERE id = ?").get(botId) as { data: string } | undefined;
  const bot = row && JSON.parse(row.data) as BotInput & { deletedAt?: string };
  if (!bot || bot.deletedAt) throw new HostError("not_found", "找不到选中的机器人，请重新选择。");
  if (!bot.enabled) throw new HostError("read_only", "选中的机器人已停用。");
  return bot;
}

/** New assignments take their ceiling from the Bot. A roster can exclude work, never raise this ceiling. */
export function botWorkOptions(store: Store, bot: BotInput, workspaceId: Id, runtime: Session["runtime"], requested?: string) {
  const policy = bot.assignmentPolicy;
  const listed = policy?.workspaceIds.includes(workspaceId);
  const rule = projectExecutionRule(store, workspaceId);
  let executionMode: ExecutionMode | undefined;
  if (bot.executionMode) {
    executionMode = policy?.mode === "project" && !listed || policy?.mode === "read-only" ? "read-only" : bot.executionMode;
  } else if (policy?.mode === "project") {
    executionMode = listed && rule ? rule.mode : "read-only";
  } else if (policy?.mode === "read-only") {
    executionMode = "read-only";
  } else if (rule) {
    // A managed card may have an independent dispatch grant even when chat defaults to read-only.
    const prior = sessionExecutionMode({ permission: policy ? bot.permission ?? undefined : requested ?? bot.permission ?? undefined });
    const limit = policy?.mode === "workspace-write" || policy?.mode === "follow" && !listed ? "limited" : "standard";
    executionMode = narrowerExecutionMode(rule.mode, narrowerExecutionMode(prior ?? "read-only", limit));
  } else if (policy) {
    // Preserve legacy dispatch on projects without a configured execution policy.
    return { permission: !bot.permission || bot.permission === "read-only" ? "read-only"
      : policy.mode === "follow" && listed ? bot.permission : "workspace-write" };
  } else return { permission: requested ?? bot.permission ?? defaultBotPermission(runtime) };
  const permission = executionMode && executionPermissionId(executionMode, runtime);
  if (!permission) throw new HostError("read_only", "当前渠道无法落实机器人的执行权限，请换用兼容渠道。");
  return { permission, executionMode };
}

function assertBotWorkspace(store: Store, bot: BotInput, botId: Id, workspaceId: Id) {
  const workspace = store.getWorkspace(workspaceId);
  if (!workspace || workspace.archivedAt || (workspace.builtin !== "common" && !botCanSeeProject({ id: botId, preferences: bot.preferences }, workspace)) ||
      workspace.builtin === "common" && (bot.assignmentPolicy?.mode === "project" || bot.preferences?.workProjectIds)) {
    throw new HostError("read_only", "该项目已不在机器人的工作范围内。");
  }
}

export function assignedExecutor(store: Store, executor: TaskExecutor, workspaceId: Id, scope?: string): TaskExecutor {
  const bot = enabledExecutorBot(store, executor.bot.id);
  const policy = bot.assignmentPolicy;
  if (bot.profileId !== executor.profileId) throw new HostError("conflict", "机器人渠道已变化，请重新派工。");
  assertBotWorkspace(store, bot, executor.bot.id, workspaceId);
  if (scope === "read-only") return executor;
  const access = botWorkOptions(store, bot, workspaceId, executor.runtime ?? "codex", executor.options.permission);
  const options = { ...executor.options, ...access };
  if (bot.executionMode) return { ...executor, assignment: { workspaceId, mode: "project" as const, permission: access.permission }, options };
  if (!policy) return { ...executor, options };
  return { ...executor, assignment: { workspaceId, mode: policy.mode, permission: access.permission }, options };
}

/** Never convert a duty to write into permission for an unlisted or read-only Bot. */
export function assertProjectAssignment(executor: TaskExecutor, mode: WriteMode) {
  const ceiling = executor.options.executionMode;
  if (executor.assignment?.mode !== "project" || executor.assignment.permission === "read-only" || !ceiling || ceiling === "read-only" ||
      (mode === "full" && ceiling !== "full") || (mode === "standard" && ceiling === "limited")) {
    throw new HostError("read_only", "机器人的执行权限或接单范围不允许这项工作。");
  }
}

export function assignmentPermission(store: Store, taskId: Id | null) {
  const executor = taskExecutor(store, taskId);
  if (!taskId || !executor?.assignment) return;
  const task = store.getTask(taskId);
  const { workspaceId, permission } = executor.assignment;
  if (!task || task.lead || task.workspaceId !== workspaceId || taskExecutionPermission(store, taskId) === "read-only") return "read-only";
  if (sessionExecutionMode(executor.options) === "read-only") return executor.options.permission;
  const live = assignedExecutor(store, executor, workspaceId);
  const current = enabledExecutorBot(store, executor.bot.id);
  if ((!current.assignmentPolicy && !current.executionMode) || current.profileId !== executor.profileId || live.assignment?.permission !== permission ||
      live.assignment.mode !== executor.assignment.mode || live.options.executionMode !== executor.options.executionMode)
    throw new HostError("conflict", "机器人接单权限已变化，请在当前项目重新指派后继续。");
  if (isTaskEffectivelyReadOnly(store, taskId)) return readOnlyBotPermission(executor.runtime ?? "codex");
  const grant = executionGrant(store, taskId);
  const order = workOrder(store, taskId);
  if (!grant && executor.runtime === "codex" && !order && executor.assignment.mode === "project" && taskExecutionPermission(store, taskId) === "workspace-write") {
    throw new HostError("conflict", "本卡执行授权已失效，不能沿用机器人的项目权限。请在电脑端重新核对持卡人。");
  }
  if (grant?.overrideBotDefault && grant.source === "person" && grant.mode === "full" &&
      grant.profileId === executor.profileId && grant.runtime && grant.runtime === (executor.runtime ?? "codex") && current.executionMode === "standard" &&
      live.options.executionMode === "standard" && live.assignment.mode === "project" && !order &&
      effectiveTaskExecution(store, taskId).mode === "full") {
    return executionPermissionId("full", grant.runtime);
  }
  if (grant) assertProjectAssignment(live, grant.mode);
  if (order && executor.runtime === "codex") return "workspace-write";
  const limit = effectiveTaskExecution(store, taskId).mode;
  if (limit === "read-only") return "read-only";
  if (limit && limit !== "full" && permission === "full-auto") return "workspace-write";
  return permission;
}

/** The card owns its grant. An untrusted caller cannot choose a new one by changing session options. */
export function cardPermission(store: Store, taskId: Id | null, runtime: string): string | undefined {
  const assigned = assignmentPermission(store, taskId);
  const grant = executionGrant(store, taskId);
  if (!grant) return assigned;
  const bound = grant.runtime ?? "codex";
  if (runtime !== bound) throw new HostError("conflict", "当前开发卡的权限绑定原渠道，请先核对执行者。");
  if (assigned && taskExecutor(store, taskId)?.assignment?.mode !== "project") return assigned;
  return executionPermissionId(grant.mode, bound);
}

export function botPermission(value: unknown, runtime: Session["runtime"], claudeBaseUrl?: string): string {
  if (value == null) return defaultBotPermission(runtime);
  const choices = botPermissionOptions(runtime, claudeBaseUrl);
  const option = choices.find((item) => item.id === value);
  if (!option || option.unavailable) throw new HostError("bad_request", option?.unavailable ?? "请选择该 Bot 模型渠道支持的权限。");
  return option.id;
}

export function assertBotsEnabled(store: Store): void {
  if (!botsEnabled(store)) throw new HostError("read_only", "Bots 已关闭，可在「设置 → 工具与自动化 → Bots」开启。");
}

export function assertBotTaskEnabled(store: Store, taskId: Id | null): void {
  if (!taskId) return;
  const executor = taskExecutor(store, taskId);
  const task = executor && store.getTask(taskId);
  if (executor && task && !task.lead) {
    if (task.holderRemoved) throw new HostError("read_only", "原负责人已删除，请先在任务卡更换负责机器人。");
    const bot = enabledExecutorBot(store, executor.bot.id);
    assertBotWorkspace(store, bot, executor.bot.id, task.workspaceId);
    // Historical cards without a snapshot cannot adopt a newly enabled assignment policy.
    if (!executor.assignment && bot.assignmentPolicy && taskExecutionPermission(store, taskId) !== "read-only" &&
        sessionExecutionMode(executor.options) !== "read-only")
      throw new HostError("conflict", "机器人接单范围已变化，请重新指派后再开工。");
    return;
  }
  const row = store.db.prepare("SELECT json_extract(data, '$.enabled') AS enabled FROM studio_bots WHERE task_id = ?").get(taskId) as { enabled: number } | undefined;
  if (!row) return;
  assertBotsEnabled(store);
  if (!row.enabled) throw new HostError("read_only", "这个 Bot 已停用。");
}

export function isBotTask(store: Store, taskId: Id | null): boolean {
  return !!taskId && !!store.db.prepare("SELECT id FROM studio_bots WHERE task_id = ?").get(taskId);
}

/** Whether any live session of this task is still waiting for a Bot request to report back (2026-12-16). */
export function hasPendingBotReply(store: Store, taskId: Id): boolean {
  return !!store.db.prepare(`SELECT 1 FROM studio_bot_requests r
    JOIN sessions s ON s.id = r.source_session_id
    WHERE s.task_id = ? AND s.archived_at IS NULL
      AND json_extract(r.data, '$.reportToSource') = 1
      AND json_extract(r.data, '$.reported') IS NULL
    LIMIT 1`).get(taskId);
}

/** New chats inherit the owner's grant. A read-only review can narrow that grant for its own session. */
export function newChatOptions(store: Store, taskId: Id | null, profileId: Id, runtime: string, options: SessionOptions = {}): SessionOptions {
  if (!taskId) return options;
  const fallback = defaultBotPermission(runtime);
  const task = store.getTask(taskId);
  if (task?.lead || (task?.managerTaskId && options.permission === readOnlyBotPermission(runtime))) return { ...options, permission: readOnlyBotPermission(runtime) };
  const grant = taskExecutionPermission(store, taskId);
  if (grant) return { ...options, permission: cardPermission(store, taskId, runtime) ?? dispatchPermissionId(runtime, grant) };
  const executor = taskExecutor(store, taskId);
  // A task can be narrowed after the holder was bound. Never restore its wider default at session startup.
  if (executor && isTaskEffectivelyReadOnly(store, taskId)) {
    if (!supportsReadOnlyBotRuntime(runtime)) throw new HostError("read_only", "当前渠道无法落实任务的只读限制。");
    return { ...options, permission: readOnlyBotPermission(runtime), executionMode: "read-only" };
  }
  if (executor) return { ...options, permission: executor.options.permission ?? fallback };
  const bot = store.db.prepare("SELECT json_extract(data, '$.profileId') AS profileId, json_extract(data, '$.permission') AS permission FROM studio_bots WHERE task_id = ?").get(taskId) as { profileId: string; permission: string | null } | undefined;
  if (!bot) return options;
  const permission = bot.profileId === profileId && options.permission !== fallback ? bot.permission ?? fallback : fallback;
  return { ...options, permission };
}

/** Only the current local Codex home follows saved defaults. Never migrate a fork or a managed grant. */
export function codexHomeChange(store: Store, session: Session) {
  const { taskId, id, profileId } = session;
  if (!taskId || session.runtime !== "codex" || session.kind !== "main" || session.parentId || session.botLeadTerm || session.archivedAt || session.writer !== "workbench") return;
  const bot = store.db.prepare("SELECT json_extract(data, '$.profileId') AS profileId, json_extract(data, '$.workspaceId') AS workspaceId, json_extract(data, '$.permission') AS permission FROM studio_bots WHERE home_session_id = ? AND task_id = ?").get(id, taskId) as Pick<BotInput, "profileId" | "workspaceId" | "permission"> | undefined;
  if (!bot || bot.profileId !== profileId) return;
  const task = store.getTask(taskId);
  if (!task || task.lead || task.managerTaskId || taskExecutionPermission(store, taskId) || taskExecutor(store, taskId)) return;
  const workspace = bot.workspaceId ? store.getWorkspace(bot.workspaceId) : store.listWorkspaces().find(w => w.builtin === "common");
  if (!workspace || workspace.archivedAt) throw new HostError("conflict", "Bot 的默认项目不可用，请重新选择项目。");
  const permission = botPermission(bot.permission, session.runtime);
  if (workspace.id === session.workspaceId && !session.cwd && permission === session.options.permission) return;
  return { workspaceId: workspace.id, cwd: undefined, options: { ...session.options, permission } };
}

/** Ordinary session option edits cannot override a Bot grant. */
export function updatedChatOptions(store: Store, session: Session, options: SessionOptions): SessionOptions {
  if (!session.taskId) return options;
  const fallback = defaultBotPermission(session.runtime);
  if (store.getTask(session.taskId)?.lead || isManagedPeer(store, session)) return { ...options, permission: readOnlyBotPermission(session.runtime) };
  const grant = taskExecutionPermission(store, session.taskId);
  if (grant) return { ...options, permission: cardPermission(store, session.taskId, session.runtime) ?? dispatchPermissionId(session.runtime, grant) };
  return isBotTask(store, session.taskId) || taskExecutor(store, session.taskId) ? { ...options, permission: session.options.permission ?? fallback } : options;
}

export function isReadOnlyTask(store: Store, taskId: Id | null, runtime: string, options: SessionOptions): boolean {
  if (options.executionMode === "read-only") return true;
  if (!taskId) return false;
  if (isTaskEffectivelyReadOnly(store, taskId)) return true;
  const task = store.getTask(taskId);
  if (task?.lead || (task?.managerTaskId && options.permission === readOnlyBotPermission(runtime))) return true;
  if (taskExecutionPermission(store, taskId) === "read-only") return true;
  if (!supportsReadOnlyBotRuntime(runtime)) return false;
  return (options.permission ?? defaultBotPermission(runtime)) === readOnlyBotPermission(runtime) && !!(isBotTask(store, taskId) || taskExecutor(store, taskId));
}

export function homeModel(store: Store, session: Session): BotInput | undefined {
  if (!session.taskId || session.kind !== "main" || session.parentId || session.botLeadTerm || session.archivedAt || session.writer !== "workbench" || session.runtime === "remote") return;
  const row = store.db.prepare("SELECT data FROM studio_bots WHERE home_session_id = ? AND task_id = ?").get(session.id, session.taskId) as { data: string } | undefined;
  if (!row) return;
  const bot = JSON.parse(row.data) as BotInput & { deletedAt?: string };
  const task = store.getTask(session.taskId);
  if (!bot.deletedAt && bot.enabled && botsEnabled(store) && task && !task.lead && !task.managerTaskId && !taskExecutionPermission(store, task.id) && !taskExecutor(store, task.id)) return bot;
}

export function isBotHome(store: Store, id: Id): boolean {
  return !!store.db.prepare("SELECT id FROM studio_bots WHERE home_session_id = ?").get(id);
}

const conflictWarning = "\n适用规则有冲突时列出原文并请求确认。";

export function botInstructions(bot: { name: string; purpose: string; memory?: string }, query?: string): string {
  const selected = cardMemory(bot.memory ?? "", query);
  return [`你是 ${bot.name}。`, `【职责】\n${bot.purpose.trim() || "尚未设置专门职责。"}`,
    `【记忆】\n${selected || (bot.memory?.trim() ? "本轮未附常驻记忆。" : "目前没有保存的长期记忆。")}${bot.memory && lessonConflicts(bot.memory, bot.memory).length ? conflictWarning : ""}`].join("\n\n");
}

// Older held cards froze a larger memory block. Only shorten the unambiguous generated format at dispatch.
function snapshotInstructions(prompt: string) {
  if (typeof prompt !== "string") return prompt;
  const marker = "\n\n【记忆】\n";
  const index = prompt.indexOf(marker);
  if (index < 0 || index !== prompt.lastIndexOf(marker) || !/^你是 [^\n]+。\n\n【职责】\n/u.test(prompt)) return prompt;
  const start = index + marker.length;
  const warning = prompt.endsWith(conflictWarning) ? conflictWarning : "";
  return prompt.slice(0, start) + cardMemory(prompt.slice(start, prompt.length - warning.length)) + warning;
}

export function runtimeTaskExecutor(store: Store, taskId: Id | null) {
  const executor = taskExecutor(store, taskId);
  return executor && { ...executor, prompt: snapshotInstructions(executor.prompt) };
}

/**
 * Bot 持卡 step 5b (2026-12-11): a held card's instructions carry the holding Bot's 工程笔记 for the card's project (that
 * one only). Read when the session starts and on each turn, so a note written meanwhile reaches it like a memory change.
 */
export function withProjectNote(store: Store, botId: Id, workspaceId: Id, instructions: string): string {
  const note = selectProjectNote(projectNoteText(store, botId, workspaceId) ?? "");
  const persona = snapshotInstructions(instructions);
  return note ? `${persona}

【你在这个工程的笔记】以下经验仅供参考。若同一任务适用的规则相互冲突且无法判断，请列出冲突和来源，按当前任务的决策流程确认后再执行。
${note}` : persona;
}

export function botTaskInstructions(store: Store, taskId: Id | null): string | undefined {
  const executor = taskExecutor(store, taskId);
  const task = executor && store.getTask(taskId!);
  if (executor && !task?.lead) return task ? withProjectNote(store, executor.bot.id, task.workspaceId, executor.prompt) : executor.prompt;
  const row = taskId && store.db.prepare("SELECT id, data FROM studio_bots WHERE task_id = ?").get(taskId) as { id: string; data: string } | undefined;
  if (!row) return;
  const data = JSON.parse(row.data) as BotInput & { deletedAt?: string };
  return data.deletedAt ? undefined : botInstructions(readBotFiles(store, row.id, data));
}

export const botSessionPromptKey = (id: Id): string => `bots.sessionPrompt:${id}`;

export function botSessionPrompt(store: Store, id: Id): string | undefined {
  const saved = store.getKv(botSessionPromptKey(id))?.value;
  const session = store.getSession(id);
  if (!session?.taskId || !session.cwd || session.runtime === "remote") return saved;
  const current = sessionWorktreeInstructions(store, session.taskId, session.cwd, isManagedPeer(store, session));
  return current.startsWith(SPARSE_RULE) || current.startsWith(PLAIN_SPARSE_RULE) || current.startsWith(SPARSE_PEER_RULE) || saved?.includes("工作树约束：项目读写、构建和验证只使用 AMO") ?
    replaceWorktreeInstructions(saved, current) : saved;
}

/** Prepend Bot instructions and session skill prompt for runtimes that carry Bot context in prompt text. */
export function botPromptText(store: Store, sessionId: Id, taskId: Id | null, itemIds: readonly Id[], text: string): string {
  const persona = botTaskInstructions(store, taskId);
  // Old frozen requests carried their own persona. New ones rely on the same live instructions as direct chat.
  const carriesPersona = !!persona && itemIds.some((id) => id.startsWith("bot-request:")) && text.includes(persona);
  const saved = botSessionPrompt(store, sessionId);
  const parts: string[] = [];
  if (persona && !carriesPersona && !(saved && saved.includes(persona))) parts.push(persona);
  if (saved) {
    const trimmed = carriesPersona && saved.startsWith(persona) ? saved.slice(persona.length).trim() : saved;
    if (trimmed) parts.push(trimmed);
  }
  return parts.length ? `${parts.join("\n\n")}\n\n${text}` : text;
}
