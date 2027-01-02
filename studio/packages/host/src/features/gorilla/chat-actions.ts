import { botCanSeeProject, GORILLA_CHAT_WRITES, type StudioBot, type Workspace, TASK_COLUMNS, TASK_DESCRIPTION_MAX, type GorillaChatPolicy, type Task, type TaskColumn } from "@amo-studio/protocol";
import { selectedProject, type ChatDecision } from "./chat-decision.js";
import { z } from "zod";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";
import { hash } from "./chat-policy.js";

export const columnLabel: Record<TaskColumn, string> = { todo: "待办", doing: "进行中", review: "待验收", done: "已完成" };
export const TASK_RUN_TEXT_MAX = 4000;
const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(TASK_DESCRIPTION_MAX);
const target = z.object({ taskId: z.string(), title: z.string(), before: z.string(), sourceVersion: z.string().optional() });
export const taskSelectionSchema = z.object({ workspaceId: z.string(), id: z.string(), title: z.string(), version: z.string() });
export const assignmentProposalSchema = z.object({ task: taskSelectionSchema, botId: z.string(), botName: title, botVersion: z.string(), generation: z.string() });
export type TaskSelection = z.infer<typeof taskSelectionSchema>;
export type AssignmentProposal = z.infer<typeof assignmentProposalSchema>;

export function taskSelection(task: Task): TaskSelection {
  return { id: task.id, workspaceId: task.workspaceId, title: task.title,
    version: hash(JSON.stringify([task.id, task.workspaceId, task.title, task.updatedAt, task.column, task.description, task.archivedAt])) };
}

function botVersion(bot: StudioBot) {
  return hash(JSON.stringify([bot.id, bot.name, bot.profileId, bot.model, bot.effort, bot.permission, bot.assignmentPolicy,
    bot.executionMode, bot.preferences?.manualAssignmentOnly, bot.preferences?.workProjectIds]));
}

export function canSuggest(bot: StudioBot, project: Workspace) {
  return bot.enabled && !bot.preferences?.manualAssignmentOnly && botCanSeeProject(bot, project);
}
const base = { workspaceId: z.string(), state: z.enum(["pending", "approved", "rejected", "revoked"]) };
export const operationSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("markdown-write"), title: z.string(), root: z.string(), version: z.string().nullable(), writtenVersion: z.string().optional(), body: z.string().min(1).max(24000) }),
  z.object({ ...base, kind: z.literal("bot-consult"), title: z.string(), root: z.string(), question: z.string(),
    peers: z.array(z.object({ id: z.string(), name: z.string(), profileId: z.string() })).min(1).max(3),
    document: z.object({ path: z.string(), version: z.string() }).optional(), attempted: z.boolean().optional() }),
  z.object({ ...base, kind: z.literal("topic-create"), title, description: text.optional() }),
  z.object({ ...base, kind: z.literal("task-create"), title, description: text.optional(), createdTaskId: z.string().optional() }),
  target.extend({ ...base, kind: z.literal("task-edit"), field: z.enum(["title", "description"]), value: text }),
  target.extend({ ...base, kind: z.literal("task-move"), column: z.enum(TASK_COLUMNS) }),
  target.extend({ ...base, kind: z.literal("note-add"), note: z.string().trim().min(1).max(1000) }),
  target.extend({ ...base, kind: z.literal("task-assign"), botId: z.string(), botName: title, botVersion: z.string().optional(),
    execution: z.object({ profileId: z.string(), permission: z.string(), networkAccess: z.boolean() }).nullish() }),
  target.extend({ ...base, kind: z.literal("task-delete"), sessions: z.number(), items: z.number() }),
  z.object({ ...base, kind: z.literal("file-send"), title: z.string(), file: z.object({ path: z.string(), oid: z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/u), size: z.number().int().nonnegative() }) }),
  z.object({ ...base, kind: z.literal("group-send"), title, groupId: z.string(), selector: z.string().optional(), groupName: z.string().optional(), message: z.string().min(1).max(1800), attemptedAt: z.number().optional() }),
  z.object({ ...base, kind: z.literal("task-run"), title, text: z.string().trim().min(1).max(TASK_RUN_TEXT_MAX), botId: z.string(), botName: z.string(), profileId: z.string(), permission: z.string().nullish(), startedTaskId: z.string().optional(),
    // Only the Host can bind a successful first execution to its original recipient.
    origin: z.object({ taskId: z.string(), sessionId: z.string(), scope: z.string(), permission: z.string() }).optional(),
    continuation: z.object({ source: z.string(), version: z.string(), target: z.string() }).optional() }),
]);
export type ChatOperation = z.infer<typeof operationSchema>;

type Intent = Extract<ChatDecision, { kind: "task-create" | "topic-create" | "task-edit" | "task-move" | "note-add" | "task-assign" | "task-delete" }>;

export function operationPreview(operation: ChatOperation): string {
  switch (operation.kind) {
    case "markdown-write": return (operation.version === null ? "新建文档" : "替换全文") + "：\n" + operation.body;
    case "bot-consult": return "只读咨询：" + operation.question + (operation.document ? "\n附带本地文档全文：" + operation.document.path : "");
    case "topic-create": case "task-create": return operation.description ? `说明：${operation.description}` : "使用此标题创建。";
    case "task-edit": return `${operation.field === "title" ? "标题" : "说明"}：${operation.before || "（空）"} → ${operation.value}`;
    case "task-move": return `${columnLabel[operation.before as TaskColumn] ?? operation.before} → ${columnLabel[operation.column]}`;
    case "note-add": return operation.note;
    case "task-assign": {
      const { execution } = operation;
      if (!execution) return `把执行任务交给 ${operation.botName}。`;
      return `把任务交给 ${operation.botName}，交接完成且满足启动条件后会自动开工。\n渠道：${execution.profileId} · 执行权限：${execution.permission} · 派工联网授权：${execution.networkAccess ? "已开启" : "未开启"}`;
    }
    case "task-delete": return `永久删除已归档任务及其 ${operation.sessions} 个会话、${operation.items} 条记录。`;
    case "file-send": return `仓库文件 ${operation.file.path}（${operation.file.size} 字节）`;
    case "group-send": return operation.message;
    case "task-run": return operation.continuation
      ? `继续原任务「${operation.title}」 · ${operation.origin?.taskId}\n原负责人 ${operation.botName} · 本地权限 ${operation.origin?.permission}\n将把本轮原话发送到原执行会话，可能执行工具或修改项目。仅批准这一次。\n${operation.text}`
      : `Bot：${operation.botName}（本地权限：${operation.permission ?? "默认"}）\n任务内容：${operation.text}`;
  }
}

/** A follow-up can use the exact task returned by a previous successful call in this conversation. */
export function taskReference(action: ChatOperation | undefined) {
  if (!action || action.state !== "approved" || action.kind === "task-delete") return;
  const id = action.kind === "task-create" ? action.createdTaskId : action.kind === "task-run" ? action.startedTaskId : "taskId" in action ? action.taskId : undefined;
  const title = action.kind === "task-edit" && action.field === "title" ? action.value : action.title;
  if (id) return { id, title, workspaceId: action.workspaceId };
}

export class GorillaChatActions {
  constructor(private readonly host: PlatformHost<"botLeads" | "bots" | "data" | "tasks" | "topics">) {}

  prepare(policy: GorillaChatPolicy, intent: Intent, sources: readonly string[], reference?: {
    previous?: ReturnType<typeof taskReference>; tasks?: TaskSelection[]; proposal?: AssignmentProposal; suggesting?: boolean;
  }): ChatOperation | { refusal: string } {
    const selection = selectedProject(policy, this.host.store.listWorkspaces(), intent.project);
    if (selection.refusal !== undefined) return { refusal: selection.refusal };
    const { project: workspace, scope: grant } = selection;
    if (!grant?.write[intent.kind]) {
      return { refusal: `当前权限不允许在「${workspace.name}」${GORILLA_CHAT_WRITES[intent.kind].name}。` };
    }

    const literal = (value: string | undefined) => value === undefined || sources.some((original) => original.includes(value));
    const base = { workspaceId: workspace.id, state: "pending" as const };
    if (intent.kind === "topic-create" || intent.kind === "task-create") {
      if (!literal(intent.title) && (!intent.evidence || !literal(intent.evidence))) return { refusal: "没有找到新建事项对应的原文，未创建。" };
      if (!literal(intent.description)) return { refusal: "没有找到要写入说明的原文，未创建。" };
      return { ...base, kind: intent.kind, title: intent.title, description: intent.description };
    }
    const proposal = intent.kind === "task-assign" && !reference?.suggesting ? reference?.proposal : undefined;
    if (proposal && intent.task) return { refusal: "所选提议和任务编号来自不同回执，请核对。" };
    const selected = proposal?.task ?? (intent.task ? reference?.tasks?.[intent.task - 1] : undefined);
    const choices = reference?.tasks?.filter(({ title, id }) => title === intent.title || id === intent.title);
    const found = selected ?? (choices?.length === 1 ? choices[0] : undefined);
    if ((intent.task || reference?.tasks || proposal) && (!found || (intent.title && intent.title !== found.id && intent.title !== found.title))) {
      return { refusal: "任务与所选回执不一致，请核对原来的查询结果。" };
    }
    const previous = reference?.previous;
    const referenced = found ?? (previous && (previous.title === intent.title || previous.id === intent.title) ? previous : undefined);
    if (referenced && referenced.workspaceId !== workspace.id) return { refusal: "引用的任务与所选项目不一致。" };
    if (!referenced && (!intent.title || !literal(intent.title))) return { refusal: "请写明要操作的完整名称，或引用对应的任务回执。" };
    const matches = this.host.store.listTasks().filter((task) => task.workspaceId === workspace.id && !!task.archivedAt === (intent.kind === "task-delete") && !task.remote && !task.botId &&
      (referenced ? task.id === referenced.id && task.title === referenced.title : task.title === intent.title || task.id === intent.title));
    if (matches.length !== 1) return { refusal: matches.length ? `「${workspace.name}」中有多个同名任务。请用任务 ID 指定。` : `在「${workspace.name}」找不到这个任务，请检查任务名称。` };
    const task = matches[0]!;
    if (found && taskSelection(task).version !== found.version) return { refusal: "这项任务自上次查看后已有变化，请重新查询。" };
    const target = { ...base, taskId: task.id, title: task.title, sourceVersion: found?.version };
    switch (intent.kind) {
      case "task-assign": {
        if (!proposal && (!intent.bot || (!reference?.suggesting && !literal(intent.bot)))) return { refusal: "请写明要接手的 Bot 完整名称。" };
        if (proposal && intent.bot && proposal.botId !== intent.bot && proposal.botName !== intent.bot) return { refusal: "接手人与之前的提议不同，请核对。" };
        const bots = this.host.bots.list().filter((bot) => bot.enabled && botCanSeeProject(bot, workspace) && (proposal ? bot.id === proposal.botId : bot.id === intent.bot || bot.name === intent.bot));
        if (bots.length !== 1) return { refusal: "找不到唯一可用的 Bot，请检查 Bot 名称或使用 ID。" };
        const bot = bots[0]!;
        const generation = String(this.host.botLeads.holders.view(task.id).generation);
        if (((proposal || reference?.suggesting) && !canSuggest(bot, workspace)) ||
            (proposal && (proposal.botVersion !== botVersion(bot) || proposal.generation !== generation))) {
          return { refusal: "接手人、权限或任务交接状态已发生变化，请重新核对。" };
        }
        const execution = this.host.botLeads.holders.gorillaAssignment(task, bot.id);
        if (execution && grant.write["task-run"] !== "confirm") return { refusal: "这次指派会自动开工，请先在该项目授权「启动本地执行任务」，再重新发起指派。" };
        return { ...target, kind: intent.kind, botId: bot.id, botName: bot.name, botVersion: botVersion(bot), execution, before: generation, sourceVersion: taskSelection(task).version };
      }
      case "task-delete": {
        const preview = this.host.data.preview("task", task.id);
        return { ...target, kind: intent.kind, before: task.archivedAt!, sessions: preview.sessions, items: preview.items };
      }
      case "note-add": return literal(intent.note) ? { ...target, kind: intent.kind, note: intent.note, before: "" } : { refusal: "请写明要添加的备注内容。" };
      case "task-edit": return literal(intent.value) ? { ...target, kind: intent.kind, field: intent.field, value: intent.value, before: task[intent.field] ?? "" } : { refusal: "请写明新标题或新说明。" };
      case "task-move": return { ...target, kind: intent.kind, column: intent.column, before: task.column };
    }
  }

  private currentTask(operation: Extract<ChatOperation, { taskId: string }>): Task {
    const task = this.host.store.getTask(operation.taskId);
    if (!task || (operation.sourceVersion && taskSelection(task).version !== operation.sourceVersion) || task.workspaceId !== operation.workspaceId || task.remote || task.botId || !!task.archivedAt !== (operation.kind === "task-delete") || task.title !== operation.title ||
      (operation.kind === "task-edit" && (task[operation.field] ?? "") !== operation.before) || (operation.kind === "task-move" && task.column !== operation.before)) {
      throw new HostError("conflict", "任务已变更或不在授权项目内，请重新发起请求。");
    }
    return task;
  }

  apply(operation: ChatOperation, key: string, source: string): string {
    if (operation.kind === "bot-consult") return "咨询中断，未能取得完整结果，请重新发起。";
    if (operation.kind === "markdown-write") throw new HostError("conflict", "请通过主人私聊处理文档。");
    if (operation.kind === "group-send") return "群消息发送请求已确认。";
    if (operation.kind === "task-run") return operation.continuation ? "继续原任务的申请已批准。" : "本地执行任务已批准。";
    const project = this.host.store.getWorkspace(operation.workspaceId);
    if (!project || project.builtin || project.archivedAt) throw new HostError("conflict", "授权项目已不可用。");
    const target = `「${project.name}」的「${operation.title}」`;
    switch (operation.kind) {
      case "topic-create": {
        const topic = this.host.topics.createTopic({ title: operation.title, workspaceIds: [project.id] });
        if (operation.description) this.host.topics.updateTopic(topic.id, { description: operation.description });
        return `已创建专题${target}。`;
      }
      case "task-create":
        operation.createdTaskId = this.host.tasks.createTaskRecord({ title: operation.title, description: operation.description, workspaceId: project.id, column: "todo" }).id;
        return `已新建任务${target}。`;
      case "task-edit": {
        const task = this.currentTask(operation);
        if (operation.field === "title" && operation.value.length > 120) throw new HostError("bad_request", "新标题过长。");
        this.host.tasks.updateTask(task.id, { [operation.field]: operation.value });
        return `已更新任务${target}的${operation.field === "title" ? "标题" : "说明"}。`;
      }
      case "task-move": {
        const task = this.currentTask(operation);
        this.host.tasks.updateTask(task.id, { column: operation.column });
        return `已将任务${target}移到「${columnLabel[operation.column]}」。`;
      }
      case "note-add": {
        const task = this.currentTask(operation);
        const note = { id: `gorilla-note-${hash(key)}`, taskId: task.id, kind: "progress" as const, sessionId: null, text: `猩球办公 · ${source}\n${operation.note}`, createdAt: new Date().toISOString() };
        this.host.store.addTaskNote(note);
        this.host.publish({ type: "task.note.added", note });
        return `已给任务${target}添加备注。`;
      }
      case "task-assign": {
        const task = this.currentTask(operation);
        const holder = this.host.botLeads.holders.view(task.id);
        const bot = this.host.bots.bot(operation.botId);
        if (holder.generation !== Number(operation.before) || !bot.enabled || bot.name !== operation.botName || (operation.botVersion && botVersion(bot) !== operation.botVersion)) throw new HostError("conflict", "持卡人或目标 Bot 已变更，请重新发起指派。");
        // finishAction runs this check inside the holder request's transaction, after its async channel validation.
        return `已在 Studio 提交${target}的换持卡人请求，目标是 ${bot.name}。`;
      }
      case "task-delete": {
        const task = this.currentTask(operation);
        const preview = this.host.data.preview("task", task.id);
        if (operation.state !== "pending" || task.archivedAt !== operation.before || preview.sessions !== operation.sessions || preview.items !== operation.items) throw new HostError("conflict", "归档任务或关联记录已变更，请重新确认。");
        this.host.data.purge("task", task.id);
        return `已永久删除${target}。`;
      }
      case "file-send": return `附件来自「${project.name}」当前提交中的 ${operation.file.path}。`;
    }
  }
}
