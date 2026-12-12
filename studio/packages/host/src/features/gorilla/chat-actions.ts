import { GORILLA_CHAT_WRITES, TASK_COLUMNS, TASK_DESCRIPTION_MAX, type GorillaChatPolicy, type Task, type TaskColumn, type Workspace } from "@amo-studio/protocol";
import { z } from "zod";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { hash } from "./chat-policy.js";

export const columnLabel: Record<TaskColumn, string> = { todo: "待办", doing: "进行中", review: "待验收", done: "已完成" };
export const TASK_RUN_TEXT_MAX = 4000;
const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(TASK_DESCRIPTION_MAX);
const target = z.object({ taskId: z.string(), title: z.string(), before: z.string() });
const base = { workspaceId: z.string(), state: z.enum(["pending", "approved", "rejected", "revoked"]) };
export const operationSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("markdown-write"), title: z.string(), root: z.string(), version: z.string().nullable(), body: z.string().min(1).max(24000) }),
  z.object({ ...base, kind: z.literal("bot-consult"), title: z.string(), root: z.string(), question: z.string(),
    peers: z.array(z.object({ id: z.string(), name: z.string(), profileId: z.string() })).min(1).max(3),
    document: z.object({ path: z.string(), version: z.string() }).optional(), attempted: z.boolean().optional() }),
  z.object({ ...base, kind: z.literal("topic-create"), title, description: text.optional() }),
  z.object({ ...base, kind: z.literal("task-create"), title, description: text.optional() }),
  target.extend({ ...base, kind: z.literal("task-edit"), field: z.enum(["title", "description"]), value: text }),
  target.extend({ ...base, kind: z.literal("task-move"), column: z.enum(TASK_COLUMNS) }),
  target.extend({ ...base, kind: z.literal("note-add"), note: z.string().trim().min(1).max(1000) }),
  target.extend({ ...base, kind: z.literal("task-assign"), botId: z.string(), botName: title,
    execution: z.object({ profileId: z.string(), permission: z.string(), networkAccess: z.boolean() }).nullish() }),
  target.extend({ ...base, kind: z.literal("task-delete"), sessions: z.number(), items: z.number() }),
  z.object({ ...base, kind: z.literal("file-send"), title: z.string(), file: z.object({ path: z.string(), oid: z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/u), size: z.number().int().nonnegative() }) }),
  z.object({ ...base, kind: z.literal("group-send"), title, groupId: z.string(), message: z.string().min(1).max(1800), attemptedAt: z.number().optional() }),
  z.object({ ...base, kind: z.literal("task-run"), title, text: z.string().trim().min(1).max(TASK_RUN_TEXT_MAX), botId: z.string(), botName: z.string(), profileId: z.string(), permission: z.string().nullish(), startedTaskId: z.string().optional() }),
]);
export type ChatOperation = z.infer<typeof operationSchema>;

const intentFields = { project: z.string().trim().min(1).max(120).nullable().optional() };
const intentSchema = z.discriminatedUnion("kind", [
  z.object({ ...intentFields, kind: z.literal("topic-create"), title, description: text.optional() }),
  z.object({ ...intentFields, kind: z.literal("task-create"), title, description: text.optional() }),
  z.object({ ...intentFields, kind: z.literal("task-edit"), title, field: z.enum(["title", "description"]), value: text }),
  z.object({ ...intentFields, kind: z.literal("task-move"), title, column: z.enum(TASK_COLUMNS) }),
  z.object({ ...intentFields, kind: z.literal("note-add"), title, note: z.string().trim().min(1).max(1000) }),
  z.object({ ...intentFields, kind: z.literal("task-assign"), title, bot: title }),
  z.object({ ...intentFields, kind: z.literal("task-delete"), title }),
  z.object({ kind: z.literal("none") }),
]);
type Intent = Exclude<z.infer<typeof intentSchema>, { kind: "none" }>;
const actionPrefix = /^(?:你\s*)?(?:请(?:你)?(?:帮我|帮忙)?|能(?:不能|否)(?:帮我)?|可以(?:帮我)?|帮我|替我|麻烦(?:你)?(?:帮我)?|我想(?:让你)?|在|把|给|将|建|创建|新增|改|更新|添加|追加|移动|完成|指派|删除)/u;
const actionVerb = /(?:创建|新建|建立|新增|建(?:一?个)?(?:专题|任务)|改名|修改|改成|更新|设为|移到|移动|加备注|添加备注|追加备注|标记|改标题|改说明|改状态|完成|指派|交给|持卡人|删除)/u;
// An isolated model can extract parameters from an explicit request. Approval and database writes use only the schema below.
const extractionInstructions = `从一条原始请求中提取一项明确要求执行的操作，返回纯 JSON。解释、提问、条件句、引用内容、多项操作都返回 {"kind":"none"}。不要推断输入没有给出的名称或内容。项目名在句中没有明确提到时 project 用 null。
kind 只能是 topic-create（创建专题，title，description 可选）、task-create（创建任务，title，description 可选）、task-edit（修改任务标题或说明，title 是现有任务名，field 是 title 或 description，value 是新内容）、task-move（改变状态，title，column 只能是 todo/doing/review/done，分别表示待办/进行中/待验收/已完成）、note-add（添加备注，title，note）、task-assign（把任务交给指定本地 Bot，title，bot 为 Bot 名称或 ID）、task-delete（永久删除已归档的任务，title）或 none。除 column/field 的固定枚举外，所有参数均从原文逐字摘取。`;

export function mentionedWorkspaces(workspaces: readonly Workspace[], text: string): Workspace[] {
  const spans = workspaces.flatMap((workspace) => [workspace.name, workspace.id].filter(Boolean).flatMap((name) => {
    const matches: Array<{ id: string; first: number; last: number }> = [];
    for (let first = text.indexOf(name); first >= 0; first = text.indexOf(name, first + name.length)) {
      const last = first + name.length;
      if ((/[\w-]/u.test(name[0]!) && /[\w-]/u.test(text[first - 1] ?? "")) || (/^[\w-]+$/u.test(name) && /[\w-]/u.test(text[last] ?? ""))) continue;
      matches.push({ id: workspace.id, first, last });
    }
    return matches;
  }));
  return workspaces.filter((workspace) => spans.some((span) => span.id === workspace.id && !spans.some((outer) =>
    outer.first <= span.first && outer.last >= span.last && (outer.first < span.first || outer.last > span.last),
  )));
}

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
    case "task-run": return `Bot：${operation.botName}（本地权限：${operation.permission ?? "默认"}）\n任务内容：${operation.text}`;
  }
}

export class GorillaChatActions {
  constructor(private readonly host: FeatureHost<"botLeads" | "bots" | "data" | "tasks" | "topics">) {}

  async prepare(policy: GorillaChatPolicy, question: string, propose: (instructions: string, text: string) => Promise<string>): Promise<ChatOperation | { refusal: string } | undefined> {
    if (!actionPrefix.test(question) || !actionVerb.test(question) ||
      /^(?:请问|请解释|请介绍|请告诉我(?:怎么|如何)|请演示|请(?:你)?(?:先)?(?:不要|别|勿|不用))|(?:不要真的|不要执行|暂时别改|只是举例)/u.test(question)) return undefined;
    const possible = policy.projects.some((project) => Object.keys(project.write).length);
    if (!possible) return { refusal: "当前权限不允许修改项目。可以在 AmoStudio 的「机器人聊天 → 编辑权限」为指定项目开启所需操作。" };
    const explicit = /^(?:在(?:项目)?[「『]([^」』]+)[」』](?:里|中)?[，、：:\s]*)?给任务[「『]([^」』\r\n]+)[」』]加备注[：:]\s*([\s\S]{1,1000})$/u.exec(question);
    let raw: unknown;
    if (explicit) raw = { kind: "note-add", project: explicit[1], title: explicit[2], note: explicit[3] };
    else {
      try {
        const result = (await propose(extractionInstructions, question)).trim();
        raw = JSON.parse(/^```(?:json)?\s*([\s\S]+)\s*```$/iu.exec(result)?.[1] ?? result);
      }
      catch { return { refusal: "我没有解析出要修改的目标。请在同一条消息写明项目、操作和具体内容。" }; }
    }
    const parsed = intentSchema.safeParse(raw);
    if (!parsed.success || parsed.data.kind === "none") return undefined;
    return this.resolve(policy, parsed.data, question);
  }

  private resolve(policy: GorillaChatPolicy, intent: Intent, question: string): ChatOperation | { refusal: string } {
    const live = this.host.store.listWorkspaces().filter((project) => !project.builtin && !project.archivedAt);
    const allowed = live.filter(({ id }) => policy.projects.some((grant) => grant.workspaceId === id && (grant.read.length || Object.keys(grant.write).length)));
    const mentioned = mentionedWorkspaces(live, question);
    const explicitName = /(?:在(?:项目)?|项目)[「『]([^」』]+)[」』]/u.exec(question)?.[1] ?? intent.project;
    const named = explicitName ? mentioned.filter((project) => project.name === explicitName || project.id === explicitName) : mentioned;
    const choices = explicitName || mentioned.length ? named : allowed;
    if (choices.length !== 1) return { refusal: `请明确指定要操作的项目${allowed.length ? `（${allowed.map((project) => project.name).join("、")}）` : ""}。` };
    const workspace = choices[0]!;
    const grant = policy.projects.find((project) => project.workspaceId === workspace.id);
    if (!grant?.write[intent.kind]) {
      return { refusal: `当前权限不允许在「${workspace.name}」${GORILLA_CHAT_WRITES[intent.kind].name}。` };
    }

    const literal = (value: string | undefined) => value === undefined || question.includes(value);
    if (!literal(intent.title)) return { refusal: "请写明要操作的完整名称。" };
    const base = { workspaceId: workspace.id, state: "pending" as const };
    if (intent.kind === "topic-create" || intent.kind === "task-create") {
      if (!literal(intent.description)) return { refusal: "请在同一条消息中写明标题和说明。" };
      return { ...base, kind: intent.kind, title: intent.title, description: intent.description };
    }
    const matches = this.host.store.listTasks().filter((task) => task.workspaceId === workspace.id && !!task.archivedAt === (intent.kind === "task-delete") && !task.remote && !task.botId && (task.title === intent.title || task.id === intent.title));
    if (matches.length !== 1) return { refusal: matches.length ? `「${workspace.name}」中有多个同名任务。请用任务 ID 指定。` : `在「${workspace.name}」找不到这个任务，请检查任务名称。` };
    const task = matches[0]!;
    const target = { ...base, taskId: task.id, title: task.title };
    switch (intent.kind) {
      case "task-assign": {
        if (!literal(intent.bot) || !/指派|交给|持卡人/u.test(question)) return { refusal: "请写明要接手的 Bot 完整名称。" };
        const bots = this.host.bots.list().filter(({ id, name, enabled }) => enabled && (id === intent.bot || name === intent.bot));
        if (bots.length !== 1) return { refusal: "找不到唯一可用的 Bot，请检查 Bot 名称或使用 ID。" };
        const bot = bots[0]!;
        const execution = this.host.botLeads.holders.gorillaAssignment(task, bot.id);
        if (execution && grant.write["task-run"] !== "confirm") return { refusal: "这次指派会自动开工，请先在该项目授权「启动本地执行任务」，再重新发起指派。" };
        return { ...target, kind: intent.kind, botId: bot.id, botName: bot.name, execution, before: String(this.host.botLeads.holders.view(task.id).generation) };
      }
      case "task-delete": {
        if (!/删除/u.test(question)) return { refusal: "请明确写明要删除已归档任务。" };
        const preview = this.host.data.preview("task", task.id);
        return { ...target, kind: intent.kind, before: task.archivedAt!, sessions: preview.sessions, items: preview.items };
      }
      case "note-add": return literal(intent.note) ? { ...target, kind: intent.kind, note: intent.note, before: "" } : { refusal: "请写明要添加的备注内容。" };
      case "task-edit": return literal(intent.value) ? { ...target, kind: intent.kind, field: intent.field, value: intent.value, before: task[intent.field] ?? "" } : { refusal: "请写明新标题或新说明。" };
      case "task-move": return [columnLabel[intent.column], intent.column, ...(intent.column === "review" ? ["验收中", "审核中"] : []), ...(intent.column === "done" ? ["完成"] : [])].some(literal)
        ? { ...target, kind: intent.kind, column: intent.column, before: task.column }
        : { refusal: "请写明要改成的状态，例如「进行中」。" };
    }
  }

  private currentTask(operation: Extract<ChatOperation, { taskId: string }>): Task {
    const task = this.host.store.getTask(operation.taskId);
    if (!task || task.workspaceId !== operation.workspaceId || task.remote || task.botId || !!task.archivedAt !== (operation.kind === "task-delete") || task.title !== operation.title ||
      (operation.kind === "task-edit" && (task[operation.field] ?? "") !== operation.before) || (operation.kind === "task-move" && task.column !== operation.before)) {
      throw new HostError("conflict", "任务已变更或不在授权项目内，请重新发起请求。");
    }
    return task;
  }

  apply(operation: ChatOperation, key: string, source: string): string {
    if (operation.kind === "bot-consult") return "咨询中断，未能取得完整结果，请重新发起。";
    if (operation.kind === "markdown-write") throw new HostError("conflict", "请通过主人私聊处理文档。");
    if (operation.kind === "group-send") return "群消息发送请求已确认。";
    if (operation.kind === "task-run") return "本地执行任务已批准。";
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
        this.host.tasks.createTaskRecord({ title: operation.title, description: operation.description, workspaceId: project.id, column: "todo" });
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
        if (holder.generation !== Number(operation.before) || !bot.enabled || bot.name !== operation.botName) throw new HostError("conflict", "持卡人或目标 Bot 已变更，请重新发起指派。");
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
