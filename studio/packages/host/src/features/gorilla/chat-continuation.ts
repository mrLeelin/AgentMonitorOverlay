import { botCanSeeProject, executionModeRank, quoteBotReference, sessionExecutionMode, type GorillaChatPolicy, type StudioBot } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";
import { effectiveTaskExecution, relayExecutionStamp, taskWritableScope } from "../../store/execution-policy.js";
import { workOrder } from "../../store/work-order.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";
import { botWorkOptions } from "../botdata/data.js";
import type { ChatOperation } from "./chat-actions.js";
import { hash } from "./chat-policy.js";

export type Run = Extract<ChatOperation, { kind: "task-run" }>;
export const targetChanged = () => new HostError("conflict", "原任务、执行会话或授权已变化，不能续办。请在 Studio 核对原任务。");
export const continuationId = (id: string) => "gorilla-continue:" + hash(id);

// Only a successful original task-run can supply this binding. Never pick a session by name, activity or recency.
export function runBinding(host: PlatformHost<"tasks">, bot: StudioBot, taskId: string, sessionId: string, messageId?: string) {
  const { store } = host, task = store.getTask(taskId), session = store.getSession(sessionId);
  if (!task || !session || !bot.enabled || task.archivedAt || task.remote || task.lead || task.botId || task.managerTaskId ||
      task.holderBot?.id !== bot.id || task.holderSwitch || task.holderGeneration === undefined ||
      (task.column !== "doing" && task.column !== "review") || isOrderOwnedTask(store, taskId) || workOrder(store, taskId) ||
      session.taskId !== task.id || session.workspaceId !== task.workspaceId || session.archivedAt || session.holderRetired ||
      session.kind !== "main" || session.parentId || session.startedBy || session.writer !== "workbench" || !session.runtimeRef ||
      session.runtime === "remote" || session.profileId !== bot.profileId || session.pendingHandoff || session.botLeadTerm ||
      session.goal?.status === "active" || host.tasks.latestDelivery(task.id)) throw targetChanged();
  const project = store.getWorkspace(task.workspaceId);
  if (!project || project.archivedAt || project.builtin || !botCanSeeProject(bot, project) ||
      (session.cwd && session.cwd !== project.path) || !taskWritableScope(store, task)) throw targetChanged();
  if (task.topicId) host.requireLiveTopic(task.topicId);
  host.assertPlatformAvailable(task.id, session.id);
  const effective = effectiveTaskExecution(store, task.id, session);
  const mode = sessionExecutionMode(session.options);
  const ceiling = sessionExecutionMode(botWorkOptions(store, bot, project.id, session.runtime));
  if (!mode || !ceiling || effective.needsReconfirm || executionModeRank(mode) > executionModeRank(ceiling) ||
      (effective.mode && executionModeRank(mode) > executionModeRank(effective.mode))) throw targetChanged();
  const scope = hash(JSON.stringify([task.id, task.workspaceId, task.topicId, task.holderGeneration, relayExecutionStamp(store, task.id),
    project.path, project.allowedBotIds, session.id, session.runtime, session.runtimeRef, session.cwd, session.profileId, session.options,
    bot.id, bot.name, bot.purpose, bot.profileId, bot.model, bot.effort, bot.permission, bot.assignmentPolicy, bot.executionMode, bot.preferences?.workProjectIds]));
  const origin = { taskId, sessionId, scope, permission: session.options.permission ?? mode };
  // Exclude only our own durable inbox row. Newer instructions invalidate an outstanding preview.
  const last = store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='user' AND id<>? ORDER BY seq DESC LIMIT 1")
    .get(session.id, messageId ?? "")?.id;
  const target = hash(JSON.stringify([scope, task.title, task.description, task.column, last]));
  return { origin, target, title: task.title };
}

export function continuationText(policy: GorillaChatPolicy, text: string) {
  return ["【猩球办公 · 继续原任务】主人只批准了下面这次补充。沿用原任务和现有权限，不要向外发送会话记录。",
    policy.rules && "主人设置的禁止事项\n" + quoteBotReference(policy.rules),
    "本轮申请人原话\n" + quoteBotReference(text)].filter(Boolean).join("\n\n");
}
