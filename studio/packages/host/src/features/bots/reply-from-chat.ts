import { acceptsBotMessages, botCanSeeProject, isCommon, type BotReplyReceipt, type Id } from "@amo-studio/protocol";
import { boundedText, HostError } from "../../core/shared.js";
import type { HostService } from "../../service.js";
import { followUp } from "../responsibility/follow-up.js";
import { ResponsibilitySnapshot } from "../responsibility/service.js";
import { validateMaterials } from "./assignment.js";

/** Resolve the quoted request and the recipient independently, from host records. No implicit new task or checkout. */
export async function replyFromChat(host: HostService, botId: Id, raw: Record<string, unknown>): Promise<BotReplyReceipt> {
  const sessionId = boundedText(raw.sessionId, "发起会话", 200);
  const requestId = boundedText(raw.requestId, "引用来源", 200);
  const operationId = boundedText(raw.operationId, "发送编号", 64);
  const message = boundedText(raw.text, "回复", 6000);
  const target = raw.target as Record<string, unknown> | null;
  const attachments = raw.attachments;
  if (!target || !["original", "task", "bot"].includes(String(target.kind)) || typeof raw.quote !== "boolean" || !/^[\w-]+$/u.test(operationId) ||
      !Array.isArray(attachments) || attachments.length > 10 || attachments.some(id => typeof id !== "string" || !id))
    throw new HostError("bad_request", "请核对引用、收件人和附件。");
  const denied = () => new HostError("conflict", "原消息、项目权限或收件人已变化，未发送。请回到原聊天核对。");
  const origin = () => host.bots.chatReplyOrigin(sessionId, requestId, botId);
  const { row, project, original, stamp } = origin();
  const text = raw.quote ? message + "\n\n【引用回复，仅供参考】\n" + JSON.stringify({ from: row.botName, request: row.text, reply: row.result }) : message;
  const available = (id: Id) => host.bots.imageAvailable(id);
  if (target.kind === "task") {
    const taskId = boundedText(target.taskId, "任务编号", 200);
    const chain = new ResponsibilitySnapshot(host).view("bot", botId).chains.find(c => c.rootId === taskId);
    const route = chain?.followUp;
    if (!chain || chain.contact.kind !== "bot" || chain.contact.sessionId !== sessionId || !route || route.reopen || route.revision !== target.revision) throw denied();
    const receiver = host.requireSession(route.sessionId);
    const workspace = host.requireLiveWorkspace(receiver.workspaceId);
    if (!isCommon(project) && workspace.id !== project.id && raw.quote) throw new HostError("read_only", "不能把项目内的回复跨项目转交。");
    validateMaterials(workspace, { text, attachments }, host.requireProfile(receiver.profileId), receiver.options.model, available);
    const receipt = await followUp(host, "bot", botId, { rootId: taskId, operationId, revision: route.revision, reopen: false, text }, { attachments, chatReply: { sessionId, requestId, stamp } });
    return { taskId, sessionId: receiver.id, queued: receipt.queued };
  }
  const id = target.kind === "original" ? row.botId : boundedText(target.botId, "收件机器人", 200);
  const validate = () => {
    const current = origin();
    const bot = host.bots.bot(id);
    if (current.stamp !== stamp || id === botId ||
        !acceptsBotMessages(bot) || bot.taskId && !host.bots.localPeerTask(bot.taskId) || !isCommon(project) && !botCanSeeProject(bot, project)) throw denied();
    const receiver = target.kind === "original" ? original : bot.homeSessionId ? host.requireSession(bot.homeSessionId) : undefined;
    validateMaterials(project, { text, attachments }, host.requireProfile(receiver?.profileId ?? bot.profileId), receiver?.options.model ?? bot.model, available);
  };
  validate();
  const result = await host.bots.request(id, { id: "reply-" + operationId, text, sourceSessionId: sessionId, attachments,
    destination: target.kind === "original" ? { sessionId: original.id } : "home" }, false, undefined, undefined, false, undefined, false, { requestId, stamp, validate });
  if (result.status === "failed" || result.status === "stopped") throw new HostError("conflict", result.result || "消息未送达。");
  return { taskId: result.taskId, sessionId: result.sessionId ?? undefined, queued: result.status === "queued", requestId: result.id };
}
