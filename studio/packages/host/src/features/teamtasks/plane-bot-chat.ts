import { z } from "zod";
import { splitRoleUpdate, type PlaneBotJob, type PlaneContextQuery } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { PLANE_BOT_FEEDBACK_TOOL, PLANE_BOT_ORDERS_TOOL } from "../../mcp/names.js";
import { writeAsync, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import { personsMessage } from "../../runtime/items.js";
import { businessPreview } from "../../core/communication.js";
import { recordReferenceRead } from "../../store/communication.js";
import { assertBotTaskEnabled, isBotHome } from "../botdata/data.js";

export function planeBotChatTools(service: Pick<FeatureHost<"bots" | "teamTasks">, "store" | "bots" | "teamTasks" | "teamTasksEnabled" | "requireTeamTasks">, caller: McpCaller | null): AmoTool[] {
  const plane = service.teamTasks.planeBots;
  if (!service.teamTasksEnabled() || (caller && !isBotHome(service.store, caller.sessionId) && !plane.ticketChatJob(caller.sessionId))) return [];
  const owner = (sessionId: string) => {
    service.requireTeamTasks();
    const chat = service.store.getSession(sessionId);
    const ticket = plane.ticketChatJob(sessionId);
    const bot = service.bots.list().find((candidate) => ticket ? candidate.taskId === chat?.taskId : candidate.homeSessionId === sessionId);
    if (!bot?.taskId || !chat || chat.archivedAt || chat.taskId !== bot.taskId || chat.kind !== "main" || chat.runtime === "remote") {
      throw new HostError("read_only", "请从接单机器人的工单聊天或主聊天处理 猩球工单。");
    }
    assertBotTaskEnabled(service.store, bot.taskId);
    return { bot, ticket };
  };
  const summary = (job: PlaneBotJob, full = false) => ({
    jobId: job.jobId, ...job.item, state: job.state, requesterReview: job.requesterReview, archiveReason: job.archiveReason,
    ...(job.state === "paused" && { systemPauseReason: job.systemPauseReason, queuedInstructions: job.queuedInstructions,
      ...(job.pausedWorkers?.length ? { pausedWorkers: job.pausedWorkers, nextStep: "主控已恢复收件。执行卡单独暂停，请用户点「打开执行卡」，在原卡发消息继续。不要重复派工。" }
        : !job.systemPauseReason && job.mode === "managed" && { nextStep: "主控已暂停。可在本单专属聊天用 team_bot_feedback 转达明确的工作要求，由用户点「恢复主控」后送达。" }) }),
    resultId: job.delivery?.resultId,
    ...(job.delivery?.reportOnly && { reportOnly: true, nextStep: job.state === "reported" ? "仅本地结束，用户可补交猩球或重新开启。"
      : job.state === "sent" ? "已将未完成事项提交猩球，未通过游戏验收。" : job.state === "sending" ? "正在提交含未完成事项的报告。"
      : job.state === "failed" ? "报告处理失败，请查看工单错误。" : "由用户决定退回继续执行、仅本地结束或带未完成说明提交猩球。" }),
    summary: !full && job.delivery?.summary ? businessPreview(job.delivery.summary, 180) : job.delivery?.summary,
    verification: !full && job.delivery?.verification ? businessPreview(job.delivery.verification, 180) : job.delivery?.verification,
    ...(!full && job.delivery && (job.delivery.summary.length > 180 || job.delivery.verification.length > 180) ? { more: "用 jobId 和 details=true 核对完整交付。" } : {}),
  });
  return [{
    name: PLANE_BOT_ORDERS_TOOL, title: "查看我的 猩球工单或原单评论", readOnly: true, autoApprove: true,
    description: "In a dedicated ticket chat only the bound work item is available. In the home chat list all of the Bot's work items. With a jobId read live comments newest first. With details=true read the original work item and its attachments in original.item.files. Supply fileId to download an attachment, then open the returned local path (use an image viewer for images). Use nextOffset and commentId to continue reading.",
    inputSchema: { jobId: z.string().max(100).optional(), commentId: z.string().min(1).max(250).optional(), offset: z.number().int().min(0).max(9_999_999).optional(), details: z.boolean().optional(), fileId: z.string().min(1).max(250).optional() },
    run: (args) => writeAsync(caller, async ({ sessionId }) => {
      const { bot, ticket } = owner(sessionId);
      const jobs = (await plane.forBot(bot.id, true)).filter((job) => job.manualIntake && (!ticket || job.jobId === ticket.id) &&
        (job.rootTaskId ? job.mode === "managed" && !service.store.getTask(job.rootTaskId)?.archivedAt : job.state === "queued" || job.state === "starting"));
      const fileId = typeof args.fileId === "string" ? args.fileId : undefined;
      const jobId = args.jobId ?? ((args.details || args.commentId || args.offset || fileId) ? ticket?.id : undefined);
      if (fileId && !jobId) throw new HostError("bad_request", "请填写附件所属工单的 jobId。");
      if (!jobId) return jobs.map(job => summary(job));
      const job = jobs.find((candidate) => candidate.jobId === jobId);
      if (!job?.jobId) throw new HostError("not_found", "当前机器人没有这张工单。");
      if (fileId) {
        const attachment = job.rootTaskId ? await service.teamTasks.board.attachment(job.rootTaskId, fileId)
          : await service.teamTasks.board.pendingBotAttachment(bot.id, job.jobId, fileId);
        owner(sessionId);
        recordReferenceRead(service.store, sessionId, "attachment", attachment.version, JSON.stringify(attachment));
        return attachment;
      }
      const query: PlaneContextQuery = { section: args.details ? undefined : args.commentId ? "comment" : "comments", offset: args.offset as number | undefined, commentId: args.commentId as string | undefined };
      const page = job.rootTaskId ? await service.teamTasks.board.context(job.rootTaskId, query)
        : await service.teamTasks.board.pendingBotContext(bot.id, job.jobId, query);
      owner(sessionId);
      if (args.details && job.delivery) recordReferenceRead(service.store, sessionId, "report", job.delivery.resultId,
        JSON.stringify({ summary: job.delivery.summary, verification: job.delivery.verification, acceptanceChecks: job.delivery.acceptanceChecks }));
      return { ...summary(job, args.details === true), ...(job.delivery?.acceptanceChecks?.length ? { acceptanceChecks: job.delivery.acceptanceChecks } : {}), ...(args.details ? { original: page } : args.commentId ? { comment: page.comment } : { comments: page.comments }) };
    }),
  }, {
    name: PLANE_BOT_FEEDBACK_TOOL, title: "把用户反馈交回这张机器人工单", readOnly: false, autoApprove: true,
    description: "Only when the person explicitly requests work, changes, continuation or submission for review, relay their exact message. In the dedicated ticket chat omit resultId to relay work to the current lead, or provide the current resultId to return a delivery for rework. A paused lead can queue a request. If paused, tell the person to click 恢复主控 in the ticket chat. Queued does not mean executed. In the home chat provide jobId and resultId. Use team_bot_orders for inquiries. Acceptance and archival are human actions.",
    inputSchema: { jobId: z.string().min(1).max(100).optional(), resultId: z.string().min(1).max(100).optional(), request: z.string().trim().min(1).max(6000) },
    run: (args) => writeAsync(caller, async ({ sessionId }) => {
      const { bot, ticket } = owner(sessionId);
      const jobId = args.jobId ?? ticket?.id;
      if (typeof jobId !== "string" || (ticket && jobId !== ticket.id)) throw new HostError("not_found", "请使用当前聊天关联的工单。");
      const item = service.store.findItems(sessionId, "user", {}, { newest: true, limit: 1 })[0];
      // Bot requests and reminder letters also arrive as user items; only a person's own delivered message can reopen work.
      if (item?.type !== "user" || !personsMessage(item) || item.delivery || item.botLetter || item.relayFromSessionId || item.answersDecisionId
        || item.id.startsWith("bot-request:") || splitRoleUpdate(item.text).text.trim() !== args.request) {
        throw new HostError("read_only", "请逐字引用用户在当前机器人聊天中刚发送的修改要求。");
      }
      if (ticket && !args.resultId) return { jobId, ...await plane.sendTicketChatInstruction(sessionId, item.id, String(args.request)) };
      await service.teamTasks.planeFeedback.submit(ticket?.botId ?? bot.id, jobId, args.resultId, args.request);
      return { jobId, resultId: args.resultId, message: "反馈已交回同一个机器人，修改后会再次提醒工程验收。" };
    }),
  }];
}
