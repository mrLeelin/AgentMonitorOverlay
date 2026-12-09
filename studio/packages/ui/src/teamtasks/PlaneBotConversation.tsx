import { useId, useState } from "react";
import { planeBotTopicTaskCount, planeTicketChatJobId, type PlaneBotAttention, type PlaneBotExecutionChoice, type PlaneBotJob, type Session, type StudioBot, type Task } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight, IconPlan } from "../chat/icons.js";
import { ApprovalCard } from "../chat/Transcript.js";
import { QuestionCard } from "../chat/questions/QuestionCard.js";
import { DecisionCard } from "../collab/DecisionPanel.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { TaskWorkflow } from "../task/TaskWorkflow.js";
import { PlaneBotCanvasLink, PlaneBotDeliveryCard, PlaneBotExecutionLocation, PlaneBotWritebackHistory, planeBotCheckChanged, planeBotStatus, planeReviewTabMeta } from "./PlaneBot.js";
import { PlaneOriginalReview } from "./PlaneOriginalReview.js";
import { PlaneBotPlan, PlaneBotReplanControl } from "./PlaneBotPlan.js";
import { PlaneBotReviewDialog } from "./PlaneBotReviewDialog.js";
import { planeBotArchiveReason, planeBotNeedsAttention, planeBotNeedsReplan } from "./planeBotAttention.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";

/** The sidebar can open a queued order before the Bot has a conversation or a lead task. */
export function SidebarPlaneJob({ link, ticket, botId, tasks, onOpen, onClose }: {
  link: HostLink; ticket: PlaneBotAttention; botId: string; tasks: readonly Task[]; onOpen(id: string, sessionId?: string): void; onClose(): void;
}) {
  const [error, setError] = useState("");
  const [job, setJob, reload] = useLiveResource<PlaneBotJob | null | undefined>({
    initial: undefined,
    load: async () => {
      let result = await call(link, "GET /api/team-board/bots/:id/jobs/:jobId", { id: botId, jobId: ticket.id }).catch((cause: unknown) => {
        // A resident Host can still be running the previous build after the UI reloads.
        if (!(cause instanceof HostApiError && cause.status === 404 && cause.code === "not_found" && cause.message.startsWith("no route for GET "))) throw cause;
        return null;
      });
      if (!result) {
        const jobs = await call(link, "GET /api/team-board/bots/:id/jobs", { id: botId }, undefined, { unfinished: "1" });
        result = jobs.find((entry) => entry.jobId === ticket.id) ?? null;
      }
      setError("");
      return result?.jobId === ticket.id && result.state !== "archived" ? result : null;
    },
    onError: (cause) => setError(teamBoardMessage(cause)), reloadDelay: 80,
    reloadOn: (event): boolean => (event.type === "plane.bot.changed" && (!job || event.itemId === job.itemId)) || event.type === "data.purged" || !!job && planeBotCheckChanged(job, event),
  }, [link, botId, ticket.id]);
  if (!job) return <PlaneBotReviewDialog label="Bot 工单" title={ticket.item.title} subtitle={ticket.item.number} awaitingReview={false} onClose={onClose}>
    {() => error ? <p role="alert" className="form-error">{error} <button type="button" className="btn-ghost small" onClick={reload}>重试</button></p>
      : <p role="status" className="dim">{job === null ? "工单已归档或移除。" : "正在加载工单…"}</p>}
  </PlaneBotReviewDialog>;
  return <ConversationJob link={link} job={job} botName={ticket.botName} tasks={tasks} onUpdate={setJob} onArchived={onClose} onReload={reload} onOpen={onOpen} onClose={onClose} loadError={error} />;
}

export function PlaneBotConversation({ link, bot, session, sessions, tasks, onOpen }: {
  link: HostLink; bot: StudioBot; session: Session | null; sessions: readonly Session[]; tasks: readonly Task[]; onOpen(id: string, sessionId?: string): void;
}) {
  const listId = useId();
  const [expanded, setExpanded] = useState<boolean>();
  const [jobs, setJobs, reload] = useLiveResource<PlaneBotJob[]>({
    load: () => call(link, "GET /api/team-board/bots/:id/jobs", { id: bot.id }, undefined, { unfinished: "1" }),
    initial: [], reset: true, reloadDelay: 80,
    reloadOn: (event): boolean => event.type === "plane.bot.changed" || event.type === "data.purged" || jobs.some((job) => planeBotCheckChanged(job, event)),
    onError: () => setJobs([]),
  }, [link, bot.id]);
  const activeChats = sessions.filter((s) => s.taskId === bot.taskId && !s.archivedAt);
  const fallback = activeChats[0]?.id ?? session?.id;
  const home = !!session && session.id === bot.homeSessionId;
  const ticket = session && planeTicketChatJobId(session.id);
  const archived = new Set(tasks.filter((task) => task.archivedAt).map((task) => task.id));
  const visible = jobs.filter((job) => job.jobId && !(job.manualIntake && job.rootTaskId && archived.has(job.rootTaskId)) && (home || job.botSessionId === session?.id
    || (!ticket && session?.id === fallback && !(job.botSessionId && planeTicketChatJobId(job.botSessionId)) && !activeChats.some((s) => s.id === job.botSessionId))));
  if (!visible.length) return null;
  const ordered = visible.toSorted((a, b) => Number(planeBotNeedsAttention(b)) - Number(planeBotNeedsAttention(a)));
  const single = ordered.length === 1;
  const pending = ordered.filter(planeBotNeedsAttention).length;
  const showList = single || (expanded ?? pending > 0);
  const update = (updated: PlaneBotJob) => setJobs((current) => current.map((job) => job.jobId === updated.jobId ? updated : job));
  const remove = (jobId: string) => setJobs((current) => current.filter((job) => job.jobId !== jobId));
  return <section className="plane-bot-conversation" aria-label="猩球工单" data-single={single} data-testid="plane-bot-conversation">
    {!single && <button type="button" className="plane-bot-conversation-toggle" aria-expanded={showList} aria-controls={listId} onClick={() => setExpanded(!showList)}>
      <IconPlan /><strong>猩球工单</strong><span className="plane-bot-conversation-count">{visible.length} 张</span>
      {pending > 0 && <span className="plane-bot-conversation-pending">{pending} 项待处理</span>}
      {showList ? <IconChevronDown /> : <IconChevronRight />}
    </button>}
    <ul className="plane-bot-conversation-list" id={listId} hidden={!showList}>
      {ordered.map((job) => <ConversationJob key={job.jobId} link={link} job={job} botName={bot.name} tasks={tasks} onUpdate={update} onArchived={remove} onReload={reload} onOpen={onOpen} inTicketChat={job.botSessionId === session?.id} />)}
    </ul>
  </section>;
}

function ConversationJob({ link, job, botName, tasks, onUpdate, onArchived, onReload, onOpen, onClose, loadError, inTicketChat }: {
  link: HostLink; job: PlaneBotJob; botName: string; tasks: readonly Task[]; onUpdate(job: PlaneBotJob): void; onArchived(jobId: string): void; onReload(): void; onOpen(id: string, sessionId?: string): void; onClose?(): void; loadError?: string; inTicketChat?: boolean;
}) {
  const [open, setOpen] = useState(!!onClose);
  const close = () => { setOpen(false); onClose?.(); };
  const [activeQuestion, setActiveQuestion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [archiving, setArchiving] = useState<{ kind: "failed" } | { kind: "topic"; taskCount: number; status: string } | null>(null);
  const { rootTaskId, topicId } = job;
  const task = tasks.find((t) => t.id === (rootTaskId ?? job.taskId));
  const archiveReason = planeBotArchiveReason(job);
  const hasTopic = job.manualIntake && rootTaskId && topicId;
  const topicTaskCount = hasTopic && archiveReason ? planeBotTopicTaskCount(tasks, rootTaskId, topicId) : 0;
  const canArchiveTopic = topicTaskCount > 0;
  const plan = job.state === "awaiting-approval";
  const ticketLabel = job.delivery ? `${job.item.number} · ${botName}` : `${botName} · ${job.item.number}`;
  const status = task?.archivedAt ? "工单已归档" : planeBotStatus(job, task?.column === "done");
  const decisionPreview = job.decisions?.[0]?.question;
  const needsReplan = planeBotNeedsReplan(job);
  const needsUser = job.state === "awaiting-user" && !job.awaitingRequester;
  const next = canArchiveTopic ? "查看工单" : needsReplan ? "处理基准变化" : plan ? "查看计划" : needsUser ? "答复 Bot" : job.state === "review" ? "验收交付" : "查看工单";
  const act = async (operation: () => Promise<PlaneBotJob | { ok: true }>) => {
    setError(""); setBusy(true);
    try {
      const result = await operation();
      if ("jobId" in result) onUpdate(result);
      return true;
    } catch (cause) {
      setError(teamBoardMessage(cause));
      return false;
    } finally {
      setBusy(false); onReload();
    }
  };
  const decide = (approve: boolean, execution?: PlaneBotExecutionChoice) => void act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/decision", { id: job.botId, jobId: job.jobId! },
    approve ? { approve, planHash: job.planHash!, ...(execution ? { execution } : {}) } : { approve, planHash: job.planHash! }));
  const retry = () => void act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/retry", { id: job.botId, jobId: job.jobId! }));
  const sendFeedback = async () => {
    if (!job.delivery || !job.jobId || !feedback.trim()) return;
    const { resultId } = job.delivery;
    if (await act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/feedback", { id: job.botId, jobId: job.jobId! }, { resultId, text: feedback.trim() }))) setFeedback("");
  };
  const archive = async () => {
    const { jobId } = job;
    if (!jobId) return;
    const resultId = job.delivery?.resultId;
    const archived = await act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/archive",
      { id: job.botId, jobId }, { scope: "topic", resultId }));
    setArchiving(null);
    if (archived) onClose?.();
  };
  const archiveFailed = async () => {
    const { jobId } = job;
    if (!jobId) return;
    if (await act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/archive", { id: job.botId, jobId }, { scope: "failed" }))) {
      onArchived(jobId);
    }
  };
  const requestFailedArchive = () => { setError(""); setArchiving({ kind: "failed" }); };
  const failedArchiveButton = job.canArchiveFailed && <button type="button" className="btn-ghost small" disabled={busy}
    aria-haspopup="dialog" onClick={requestFailedArchive}>归档工单</button>;
  const splitDelivery = !!job.delivery && job.mode === "managed";
  return <>{!onClose && <li className="plane-bot-conversation-job" data-attention={planeBotNeedsAttention(job)} data-testid="plane-bot-conversation-job">
    <div className="plane-bot-delivery-copy">
      <strong className="plane-bot-conversation-title" title={job.item.title}>{job.item.title}</strong>
      <div className="plane-bot-conversation-meta">
        <span>猩球 · {job.item.number}</span>
        <span className="plane-bot-delivery-status" role="status" data-state={job.state}>{status}</span>
      </div>
      {decisionPreview && <span className="plane-bot-conversation-question" title={decisionPreview}>{decisionPreview}</span>}
    </div>
    <div className="plane-bot-conversation-actions">
      {failedArchiveButton}
      <button type="button" className={`btn-${needsReplan || plan || needsUser || job.state === "review" ? "primary" : "ghost"} small`} aria-haspopup="dialog" onClick={() => setOpen(true)}>{next}</button>
    </div></li>}
    {open && <PlaneBotReviewDialog label="Bot 工单" title={job.delivery ? job.item.title : ticketLabel} subtitle={job.delivery ? ticketLabel : job.item.title} status={status}
      hasDelivery={!!job.delivery} splitDelivery={splitDelivery} awaitingReview={!canArchiveTopic && !task?.archivedAt && job.state === "review"} tabMeta={splitDelivery ? planeReviewTabMeta(job) : undefined} onClose={close}
      footer={<>
        <PlaneBotCanvasLink job={job} />
        {!inTicketChat && job.botTaskId && job.botSessionId && planeTicketChatJobId(job.botSessionId) && <button type="button" className="btn-ghost small"
          onClick={() => { close(); onOpen(job.botTaskId!, job.botSessionId!); }}>打开工单聊天</button>}
        {canArchiveTopic && <button type="button" className="btn-primary small" disabled={busy} onClick={() => setArchiving({ kind: "topic", taskCount: topicTaskCount, status })}>归档工单专题</button>}
        {failedArchiveButton}
        {job.canRetry && <button type="button" className="btn-primary small" disabled={busy} onClick={retry}>{job.failureStage === "writeback" ? job.rootTaskId ? "核对并重试回写" : "重试回写" : job.taskId ? "重试执行" : "重试接单"}</button>}
      </>}>
      {(reviewTarget, openTab) => <>
        {loadError && <p className="form-error" role="alert">{loadError} <button type="button" className="btn-ghost small" onClick={onReload}>重试</button></p>}
        {task && job.delivery && <TaskWorkflow link={link} task={task} tasks={tasks} onOpenTask={onOpen} planeBot={job.manualIntake ? "manual" : true}
          separatePlaneReview={!!job.originalReview} waitingForBot={!!job.originalReview?.unity?.botVerification && job.state === "executing"} reviewTarget={reviewTarget} unityRun={job.originalReview?.unity?.current} splitDelivery={splitDelivery}
          originalReview={job.originalReview} onJobChange={onUpdate} onOpenDiagnostics={() => openTab("diagnostics")} />}
        {!splitDelivery && <PlaneBotExecutionLocation job={job} />}
        {hasTopic && !archiveReason && !needsReplan && !job.reapproval && <p className="side-note" data-review-pane={splitDelivery ? "diagnostics" : undefined}>发起人在猩球验收通过，或原单已完成、已取消时，可以归档本地工单专题。</p>}
        {hasTopic && archiveReason && !canArchiveTopic && <p className="side-note" data-review-pane={splitDelivery ? "diagnostics" : undefined}>专题任务范围已变化，无法从这张工单归档。</p>}
        {plan && <PlaneBotPlan key={job.planHash} link={link} job={job} busy={busy} approve={(execution) => decide(true, execution)} decline={() => decide(false)} />}
        {!archiveReason && <PlaneBotReplanControl link={link} job={job} busy={busy} replan={(workspaceId) => void act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/replan",
          { id: job.botId, jobId: job.jobId! }, { planHash: job.planHash!, workspaceId }))} />}
        {job.decisions?.map((decision) => <DecisionCard key={decision.id} link={link} decision={decision} sessionTitle={botName} />)}
        {job.requests?.map((item) => item.type === "approval"
          ? <ApprovalCard key={item.id} item={item} busy={busy} onApprove={(_, decision) => void act(() => call(link, "POST /api/approvals/:approvalId", { approvalId: item.approvalId }, { sessionId: item.sessionId, decision }))} />
          : activeQuestion === item.id ? <QuestionCard key={item.id} link={link} sessionId={item.sessionId} item={item} onClose={() => setActiveQuestion(null)} />
          : <button key={item.id} type="button" className="btn-ghost small" onClick={() => setActiveQuestion(item.id)}>答复「{item.questions?.[0]?.question || "需要确认"}」</button>)}
        {job.delivery && <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={onUpdate} onReload={onReload} onOpen={(id, sessionId) => { close(); onOpen(id, sessionId); }} compact={!!task} splitDelivery={splitDelivery} onOpenTab={openTab} />}
        {job.originalReview && (job.originalReview.canReturn || job.unityFailure) && !job.delivery && <PlaneOriginalReview link={link} job={job} onJobChange={onUpdate} onReload={onReload} />}
        {job.state === "sent" && job.requesterReview === "waiting" && !task?.archivedAt && <form className="plane-bot-feedback" onSubmit={(event) => { event.preventDefault(); void sendFeedback(); }}>
          <label className="stack-field">给机器人留言<textarea className="field" value={feedback} onChange={(event) => setFeedback(event.target.value)} disabled={busy} maxLength={6000}
            placeholder="例如：看看最新评论，或看看小王的评论" /></label>
          <button type="submit" className="btn-primary small" disabled={busy || !feedback.trim() || !job.delivery}>{busy ? "正在发送…" : "交给机器人处理"}</button>
        </form>}
        <div data-review-pane={splitDelivery ? "diagnostics" : undefined}><PlaneBotWritebackHistory job={job} /></div>
        {(error || job.error || (!job.originalReview && job.unityFailure?.message)) && <p className="form-error" role="alert">{error || job.error || job.unityFailure?.message}</p>}
      </>}
    </PlaneBotReviewDialog>}
    {open && archiving?.kind === "topic" && <ConfirmDialog title={`归档 ${job.item.number} 的工单专题？`} action="归档专题" busy={busy} danger
      onCancel={() => setArchiving(null)} onConfirm={() => void archive()}>
      <p>{archiving.status}。</p>
      <p>只归档 Studio 中的专题、画布和其中 {archiving.taskCount} 个任务及会话。之后可以在设置中恢复。</p>
    </ConfirmDialog>}
    {archiving?.kind === "failed" && <ConfirmDialog title={`归档 ${job.item.number}？`} action="归档工单" busy={busy}
      onCancel={() => setArchiving(null)} onConfirm={() => void archiveFailed()}>
      <p>归档后，这张工单将从 Bot 对话移除。猩球原单会保留。</p>
      {job.manualIntake && job.rootTaskId && job.topicId && <p>如果执行专题只包含这张工单的任务，专题、画布、任务和会话也会一起归档。</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </ConfirmDialog>}
  </>;
}
