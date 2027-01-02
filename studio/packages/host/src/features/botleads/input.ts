import type { BotInput, BotLeadAppointmentInput, BotLeadTermRef, BotLeadUserSource, Id } from "@amo-studio/protocol";
import { TASK_DESCRIPTION_MAX, TASK_FIRST_MESSAGE_MAX } from "@amo-studio/protocol";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";

const id = (value: unknown, field: string): Id => boundedText(value, field, 200);
const optionalText = (value: unknown, field: string, max: number): string | undefined => value === undefined ? undefined : boundedText(value, field, max);

function userSource(value: unknown): BotLeadUserSource {
  const source = obj(value);
  switch (source.kind) {
    case "manual": return { kind: "manual" };
    case "bot-request": return { kind: "bot-request", requestId: id(source.requestId, "requestId") };
    case "user-message": return { kind: "user-message", sessionId: id(source.sessionId, "sessionId"), messageId: id(source.messageId, "messageId") };
    case "bot-proposal": return { kind: "bot-proposal", proposalId: id(source.proposalId, "proposalId") };
    default: throw new HostError("bad_request", "请选择本机用户操作的有效来源。");
  }
}

function termRef(value: unknown): BotLeadTermRef {
  const ref = obj(value);
  if (typeof ref.generation !== "number" || !Number.isSafeInteger(ref.generation) || ref.generation < 1) throw new HostError("bad_request", "请选择当前主控任期。");
  return { termId: id(ref.termId, "termId"), generation: ref.generation };
}

function botChoice(body: Record<string, unknown>) {
  if (body.botId !== undefined && body.newBot === undefined) return { botId: id(body.botId, "botId") };
  if (body.botId === undefined && body.newBot && typeof body.newBot === "object" && !Array.isArray(body.newBot)) return { newBot: body.newBot as BotInput };
  throw new HostError("bad_request", "请选择一个现有机器人或填写新机器人配置。");
}

/** Keep the historical fingerprint: explicit true and omission used to mean the same thing. */
function worktreeChoice(body: Record<string, unknown>): { useWorktree?: false } {
  if (body.useWorktree !== undefined && typeof body.useWorktree !== "boolean") throw new HostError("bad_request", "请明确是否使用独立工作树。");
  return body.useWorktree === false ? { useWorktree: false } : {};
}

/** Before planning, preserve explicit isolation. appoint() normalizes the input again for replay. */
export function uiAppointmentInput(value: unknown): BotLeadAppointmentInput {
  const body = obj(value);
  const input = appointmentInput(body);
  return input.intent === "create" && body.useWorktree === true ? { ...input, useWorktree: true } : input;
}

export function appointmentInput(value: unknown): BotLeadAppointmentInput {
  const body = obj(value);
  const base = { operationId: id(body.operationId, "operationId"), source: userSource(body.source) };
  const chat = body.originChat === undefined ? undefined : obj(body.originChat);
  const originChat = chat && { botId: id(chat.botId, "来源机器人"), sessionId: chat.sessionId === null ? null : id(chat.sessionId, "来源聊天") };
  if (originChat && (body.intent !== "create" || body.sourceUse !== "new-goal" || body.botId !== originChat.botId ||
      base.source.kind !== "manual" && (base.source.kind !== "user-message" || base.source.sessionId !== originChat.sessionId)))
    throw new HostError("bad_request", "来源聊天、引用消息和负责人不一致，请从原聊天重新创建任务。");
  switch (body.intent) {
    case "create": {
      const topic = obj(body.topic);
      if ((topic.topicId === undefined) === (topic.topicTitle === undefined)) throw new HostError("bad_request", "请选择已有专题或填写新专题标题。");
      if (body.sourceUse !== undefined && body.sourceUse !== "initial" && body.sourceUse !== "new-goal") throw new HostError("bad_request", "请选择首次承接或独立目标。");
      if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") throw new HostError("bad_request", "请明确是否限制团队只读。");
      if (body.start !== undefined && typeof body.start !== "boolean") throw new HostError("bad_request", "请选择现在开始或放进待办。");
      if (body.firstMessageAttachments !== undefined && !Array.isArray(body.firstMessageAttachments)) throw new HostError("bad_request", "请选择有效的工单图片。");
      return { ...base, ...botChoice(body), intent: "create", workspaceId: id(body.workspaceId, "workspaceId"), title: boundedText(body.title, "任务目标", 200),
        ...(originChat ? { originChat } : {}),
        ...(body.readOnly !== undefined ? { readOnly: body.readOnly } : {}),
        description: optionalText(body.description, "任务说明", TASK_DESCRIPTION_MAX), firstMessage: optionalText(body.firstMessage, "初始消息", TASK_FIRST_MESSAGE_MAX),
        ...(body.firstMessageAttachments?.length ? { firstMessageAttachments: body.firstMessageAttachments.map((value) => id(value, "工单图片")) } : {}),
        ...(body.startBranch !== undefined ? { startBranch: boundedText(body.startBranch, "起始分支", 1024) } : {}),
        sourceUse: body.sourceUse ?? "initial", ...(body.start === false ? { start: false } : {}), ...worktreeChoice(body), topic: topic.topicId === undefined ? { topicTitle: boundedText(topic.topicTitle, "专题标题", 100) } : { topicId: id(topic.topicId, "topicId") } };
    }
    case "continue": {
      if (body.purpose !== "work" && body.purpose !== "reopen") throw new HostError("bad_request", "请选择追加工作或重新开工。");
      return { ...base, intent: "continue", taskId: id(body.taskId, "taskId"), expectedTerm: termRef(body.expectedTerm), purpose: body.purpose, text: boundedText(body.text, "追加工作", 20_000) };
    }
    case "upgrade": {
      if (body.expectedTerm !== null) throw new HostError("bad_request", "升级普通任务的预期任期必须为空。");
      return { ...base, ...botChoice(body), intent: "upgrade", taskId: id(body.taskId, "taskId"), expectedTerm: null, summary: boundedText(body.summary, "交接摘要", 20_000),
        topicTitle: optionalText(body.topicTitle, "专题标题", 100), ...worktreeChoice(body) };
    }
    default: throw new HostError("bad_request", "请选择新建、接续或升级主控任务。");
  }
}

export function stopTreeInput(value:unknown) {
  return termRef(obj(value).expectedTerm);
}

export function controlInput(value: unknown) {
  const body = obj(value);
  const operationId = id(body.operationId, "operationId");
  switch (body.action) {
    case "cancel-handoff":
      return { operationId, action: body.action, handoffOperationId: id(body.handoffOperationId, "handoffOperationId"), expectedTerm: body.expectedTerm === null ? null : termRef(body.expectedTerm) } as const;
    case "resume":
      return { operationId, action: body.action, expectedTerm: termRef(body.expectedTerm), ...(body.draftPending === true && { draftPending: true }) } as const;
    case "pause":
    case "retry-start":
      return { operationId, action: body.action, expectedTerm: termRef(body.expectedTerm) };
    case "replace":
      return { operationId, action: body.action, ...botChoice(body), expectedTerm: termRef(body.expectedTerm), summary: optionalText(body.summary, "交接摘要", 20_000) } as const;
    default:
      throw new HostError("bad_request", "请选择要执行的主控操作。");
  }
}
