import { defaultBotPermission, readOnlyBotPermission, supportsReadOnlyBotRuntime, type BotInput, type BotSkillRef, type Id, type Session, type SessionOptions, type TaskHolderBot, type TaskHolderSource, type TaskModelOverride } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { TASK_EXECUTOR_PREFIX } from "../../store/kv-keys.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { HostError } from "../../core/shared.js";
import { ANTIGRAVITY_PERMISSIONS, claudePermissions, codexPermissions, DEEPSEEK_PERMISSIONS, dispatchPermissionId, DSH_PERMISSIONS, PI_PERMISSIONS } from "../../runtime/choices.js";
import { projectNoteText, readBotFiles } from "./files.js";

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
 * The person changed a held card's model or effort in a session (Bot 持卡 step 2, decision 2, 2026-12-11): same channel,
 * so the Bot keeps the card. Later sessions use the new choice; modelOverride keeps the Bot's own model for 人工改 and
 * goes away when both model and effort are back to their original settings. Returns whether the record changed.
 */
export function recordModelOverride(store: Store, taskId: Id, options: SessionOptions, previous?: SessionOptions): boolean {
  const executor = taskExecutor(store, taskId);
  if (!executor) return false;
  const model = options.model ?? null;
  const effort = options.effort;
  if ((executor.options.model ?? null) === model && executor.options.effort === effort) return false;
  // The first session may have inherited channel defaults. Legacy overrides only kept the original model.
  const baseline = previous ?? executor.options;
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

export function botPermission(value: unknown, runtime: Session["runtime"], claudeBaseUrl?: string): string {
  if (value == null) return defaultBotPermission(runtime);
  const choices = runtime === "claude" ? claudePermissions(claudeBaseUrl) : runtime === "dsh" ? DSH_PERMISSIONS
    : runtime === "antigravity" ? ANTIGRAVITY_PERMISSIONS : runtime === "pi" ? PI_PERMISSIONS
    : runtime === "deepseek" ? DEEPSEEK_PERMISSIONS : codexPermissions(null);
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
  if (executor && !store.getTask(taskId)?.lead) {
    enabledExecutorBot(store, executor.bot.id);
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

/** New chats inherit the owner's grant. A read-only review can narrow that grant for its own session. */
export function newChatOptions(store: Store, taskId: Id | null, profileId: Id, runtime: string, options: SessionOptions = {}): SessionOptions {
  if (!taskId) return options;
  const fallback = defaultBotPermission(runtime);
  if (store.getTask(taskId)?.lead) return { ...options, permission: readOnlyBotPermission(runtime) };
  const grant = taskExecutionPermission(store, taskId);
  if (grant) return { ...options, permission: dispatchPermissionId(runtime, grant) };
  const executor = taskExecutor(store, taskId);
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
  if (store.getTask(session.taskId)?.lead) return { ...options, permission: readOnlyBotPermission(session.runtime) };
  const grant = taskExecutionPermission(store, session.taskId);
  if (grant) return { ...options, permission: dispatchPermissionId(session.runtime, grant) };
  return isBotTask(store, session.taskId) || taskExecutor(store, session.taskId) ? { ...options, permission: session.options.permission ?? fallback } : options;
}

export function isReadOnlyTask(store: Store, taskId: Id | null, runtime: string, options: SessionOptions): boolean {
  if (!taskId) return false;
  if (store.getTask(taskId)?.lead) return true;
  if (taskExecutionPermission(store, taskId) === "read-only") return true;
  if (!supportsReadOnlyBotRuntime(runtime)) return false;
  return (options.permission ?? defaultBotPermission(runtime)) === readOnlyBotPermission(runtime) && !!(isBotTask(store, taskId) || taskExecutor(store, taskId));
}

export function isBotHome(store: Store, id: Id): boolean {
  return !!store.db.prepare("SELECT id FROM studio_bots WHERE home_session_id = ?").get(id);
}

export function botInstructions(bot: { name: string; purpose: string; memory?: string }): string {
  return [`你是 ${bot.name}。`, `【职责】\n${bot.purpose.trim() || "尚未设置专门职责。"}`,
    `【记忆】\n${bot.memory?.trim() || "目前没有保存的长期记忆。"}`].join("\n\n");
}

/**
 * Bot 持卡 step 5b (2026-12-11): a held card's instructions carry the holding Bot's 工程笔记 for the card's project (that
 * one only). Read when the session starts and on each turn, so a note written meanwhile reaches it like a memory change.
 */
export function withProjectNote(store: Store, botId: Id, workspaceId: Id, instructions: string): string {
  const note = projectNoteText(store, botId, workspaceId);
  return note ? `${instructions}

【你在这个工程的笔记】以下是你以前在这个工程验收通过的交付里记下的经验（人可能整理过），供参考：
${note}` : instructions;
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
  return store.getKv(botSessionPromptKey(id))?.value;
}

/** Prepend Bot instructions and session skill prompt for runtimes that carry Bot context in prompt text. */
export function botPromptText(store: Store, sessionId: Id, taskId: Id | null, itemIds: readonly Id[], text: string): string {
  const isRequest = itemIds.some((id) => id.startsWith("bot-request:"));
  const persona = botTaskInstructions(store, taskId);
  const saved = botSessionPrompt(store, sessionId);
  const parts: string[] = [];
  if (persona && !isRequest && !(saved && saved.includes(persona))) parts.push(persona);
  if (saved) {
    const trimmed = isRequest && persona && saved.startsWith(persona) ? saved.slice(persona.length).trim() : saved;
    if (trimmed) parts.push(trimmed);
  }
  return parts.length ? `${parts.join("\n\n")}\n\n${text}` : text;
}
