import { useId, useState } from "react";
import { Ticket } from "lucide-react";
import { planeBotTopicTaskCount, planeTicketChatJobId, type PlaneBotAttention, type PlaneBotExecutionChoice, type PlaneBotJob, type Session, type StudioBot, type Task } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight, IconPlan, IconReply } from "../chat/icons.js";
import { ApprovalCard } from "../chat/Transcript.js";
import { QuestionCard } from "../chat/questions/QuestionCard.js";
import { DecisionCard } from "../collab/DecisionPanel.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { TaskWorkflow } from "../task/TaskWorkflow.js";
import { pausedLead, ResumeLeadButton } from "../task/ResumeLead.js";
import { ResponsibilityHub } from "../task/ResponsibilityHub.js";
import { PlaneBotCanvasLink, PlaneBotDeliveryCard, PlaneBotExecutionLocation, PlaneBotWritebackHistory, planeBotCheckChanged, planeBotStatus, planeReviewTabMeta } from "./PlaneBot.js";
import { PlaneOriginalReview } from "./PlaneOriginalReview.js";
import { PlaneJobActivity } from "./PlaneJobActivity.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { PlaneBotPlan, PlaneBotReplanControl } from "./PlaneBotPlan.js";
import { PlaneBotReviewDialog, type ReviewStatusTone } from "./PlaneBotReviewDialog.js";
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
  return <ConversationJob link={link} job={job} botName={ticket.botName} botAvatar={ticket.botAvatar} tasks={tasks} onUpdate={setJob} onArchived={onClose} onReload={reload} onOpen={onOpen} onClose={onClose} loadError={error} />;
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
      {ordered.map((job) => <ConversationJob key={job.jobId} link={link} job={job} botName={bot.name} botAvatar={bot.avatar} tasks={tasks} onUpdate={update} onArchived={remove} onReload={reload} onOpen={onOpen} inTicketChat={job.botSessionId === session?.id} />)}
    </ul>
  </section>;
}

function ConversationJob({ link, job, botName, botAvatar, tasks, onUpdate, onArchived, onReload, onOpen, onClose, loadError, inTicketChat }: {
  link: HostLink; job: PlaneBotJob; botName: string; botAvatar?: string | null; tasks: readonly Task[]; onUpdate(job: PlaneBotJob): void; onArchived(jobId: string): void; onReload(): void; onOpen(id: string, sessionId?: string): void; onClose?(): void; loadError?: string; inTicketChat?: boolean;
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
  const identity = <span className="plane-job-identity"><BotAvatar botId={job.botId} name={botName} avatar={botAvatar} size={job.delivery ? 18 : 24} />{botName}</span>;
  const ticketLabel = <>{job.project?.name && <>{job.project.name} · </>}{identity}</>;
  const workers = job.state === "paused" && !archiveReason && !task?.archivedAt ? job.pausedWorkers ?? [] : [];
  const paused = !workers.length && rootTaskId && !archiveReason && !job.systemPauseReason && job.state === "paused" ? pausedLead(task) : undefined;
  const openWorker = (worker: typeof workers[number]) => { close(); onOpen(worker.taskId, worker.sessionId); };
  const resume = paused && paused.botId === job.botId && rootTaskId
    ? <ResumeLeadButton link={link} taskId={rootTaskId} term={paused} onRefresh={onReload} /> : null;
  const status = task?.archivedAt ? "工单已归档" : workers.length ? `${workers.length} 张执行卡已暂停`
    : resume ? job.queuedInstructions ? `主控已暂停 · ${job.queuedInstructions} 条要求待发送` : "主控已暂停"
    : planeBotStatus(job, task?.column === "done");
  const decisionPreview = job.decisions?.[0]?.question;
  const needsReplan = planeBotNeedsReplan(job);
  const needsUser = job.state === "awaiting-user" && !job.awaitingRequester;
  const next = canArchiveTopic ? "查看工单" : needsReplan ? "处理基准变化" : plan ? "查看计划" : needsUser ? <><IconReply />答复 Bot</> : job.delivery?.reportOnly ? "查看报告" : job.state === "review" ? "验收交付" : "查看工单";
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
  const failedArchiveDialogButton = job.canArchiveFailed && <button type="button" className="btn-ghost small plane-bot-btn-danger-outline" disabled={busy}
    aria-haspopup="dialog" onClick={requestFailedArchive}>归档工单</button>;
  const splitDelivery = !!job.delivery && (job.mode === "managed" || !!task && !task.managerTaskId);
  const awaitingReview = !canArchiveTopic && !task?.archivedAt && job.state === "review";
  const alertMessage = error || job.error || (!job.originalReview && job.unityFailure?.message) || "";
  const isRunningState = job.state === "queued" || job.state === "planning" || job.state === "starting" || job.state === "executing" || job.state === "sending";
  const isSuccessArchive = archiveReason === "requester-confirmed" || archiveReason === "done";
  const statusTone: ReviewStatusTone = job.state === "failed" || !!job.unityFailure || !!job.unityEnvironment || !!error || !!job.error
    ? "error"
    : !task?.archivedAt && isSuccessArchive ? "success"
    : (awaitingReview || needsReplan || plan || needsUser || job.state === "paused" || (!!archiveReason && !task?.archivedAt)) ? "pending"
    : isRunningState ? "running" : "neutral";
  const stateBanner: { tone: ReviewStatusTone; text: string } | null = alertMessage
    ? { tone: "error", text: alertMessage }
    : canArchiveTopic
      ? { tone: isSuccessArchive ? "success" : "pending", text: `${status}。可点击下方「归档工单专题」清理本地专题、画布与会话，猩球原单会保留。` }
    : workers.length
      ? { tone: "pending", text: "主控可以接收消息。请打开暂停的执行卡，发送要求后继续原任务。" }
    : job.state === "paused"
      ? { tone: "pending", text: job.systemPauseReason || (resume
        ? job.queuedInstructions ? "恢复主控后会自动发送排队的要求，无需重发。" : "恢复后可在原主控会话发送要求。也可以先在工单聊天中请机器人转达，恢复后再执行。"
        : "执行已暂停，请打开原任务查看暂停原因。") }
    : isRunningState && !plan && !needsReplan
      ? { tone: "running", text: job.state === "queued" ? "工单已进入队列，有可用执行名额后会自动开工。"
        : job.state === "planning" ? "机器人正在分析需求与项目代码，完成后会提交计划。"
        : job.state === "starting" ? "正在初始化执行环境并启动任务，请稍候。"
        : job.state === "sending" ? (job.delivery?.reportOnly ? "正在将核对报告提交猩球审核，不推送代码。" : job.deliveryTarget ? `正在处理 origin/${job.deliveryTarget.branch} 的交付，完成后将提交猩球审核。` : "交付已验收，正在将结果回写到猩球原单。")
        : job.manualIntake ? "机器人正在处理这张工单，可打开工单聊天或执行画布查看实时进展。" : "机器人正在独立工作树中执行任务。" }
    : job.state === "sent" && job.requesterReview === "waiting" && !task?.archivedAt && !archiveReason
      ? { tone: "neutral", text: "已将交付提交到猩球，正在等待发起人验收。如需补充处理，可在下方给机器人留言。" }
    : null;
  const showOpenChat = !inTicketChat && !!job.botTaskId && !!job.botSessionId && !!planeTicketChatJobId(job.botSessionId);
  const openChatPrimary = showOpenChat && !splitDelivery && !canArchiveTopic && !job.canRetry && !plan && !needsReplan;
  const hasCanvasLink = !!job.rootTaskId && !!job.topicId && !!window.amo?.openInWorkbench;
  const answering = needsUser && !job.delivery && !!job.decisions?.length;
  const tracking = job.state === "executing" && !!job.activity && !job.delivery;
  const decisions = job.decisions?.map((decision) => <DecisionCard key={decision.id} link={link} decision={decision} workOrder={answering} />);
  return <>{!onClose && <li className="plane-bot-conversation-job" data-attention={planeBotNeedsAttention(job)} data-testid="plane-bot-conversation-job">
    <div className="plane-bot-conversation-heading">
      <strong className="plane-bot-conversation-title" title={job.item.title}>{job.item.title}</strong>
      <div className="plane-bot-conversation-meta">
        <span className="plane-bot-conversation-number"><Ticket size={14} aria-hidden="true" />猩球 · {job.item.number}</span>
        <span className="plane-bot-delivery-status" role="status" data-state={job.state}>{status}</span>
      </div>
    </div>
    {decisionPreview && <span className="plane-bot-conversation-question" title={decisionPreview}>{decisionPreview}</span>}
    <div className="plane-bot-conversation-actions">
      {failedArchiveButton}
      {resume}
      {workers.length === 1 && <button type="button" className="btn-primary small" title={workers[0]!.title} onClick={() => openWorker(workers[0]!)}>打开执行卡</button>}
      <button type="button" className="btn-ghost small plane-bot-conversation-open" data-emphasis={needsReplan || plan || needsUser || job.state === "review"} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {next}
      </button>
    </div></li>}
    {open && <PlaneBotReviewDialog label="Bot 工单" className={answering ? "plane-bot-answer" : tracking ? "plane-bot-tracking" : undefined} title={job.delivery ? job.item.title : identity} badge={job.delivery ? undefined : job.item.number} subtitle={job.delivery ? ticketLabel : job.item.title} status={status} statusTone={statusTone}
      hasDelivery={!!job.delivery} splitDelivery={splitDelivery} awaitingReview={awaitingReview}
      tabMeta={splitDelivery ? { ...planeReviewTabMeta(job), order: { job, link, tasks, open: id => { close(); onOpen(id); } } } : undefined} onClose={close}
      footerLeft={!splitDelivery && hasCanvasLink ? <PlaneBotCanvasLink job={job} /> : undefined}
      footer={<>
        {splitDelivery && <PlaneBotCanvasLink job={job} />}
        {job.jobId && (job.rootTaskId || job.taskId) && job.state !== "archived" &&
          <ResponsibilityHub kind="order" id={job.jobId} link={link} tasks={tasks} profiles={[]} onOpen={(id, sessionId) => { close(); onOpen(id, sessionId); }}/>}
        {failedArchiveDialogButton}
        {job.state === "paused" && !archiveReason && task && !task.archivedAt && <button type="button" className="btn-ghost small"
          onClick={() => { close(); onOpen(task.id, task.botLead?.kind === "appointed" ? task.botLead.term.sessionId ?? undefined : undefined); }}>{rootTaskId ? "打开主控" : "打开任务"}</button>}
        {resume}
        {showOpenChat && <button type="button" className={`btn-${openChatPrimary && !answering ? "primary" : "ghost"} small plane-bot-chat-btn`}
          onClick={() => { close(); onOpen(job.botTaskId!, job.botSessionId!); }}>
          {openChatPrimary && <svg className="plane-bot-btn-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>}
          打开工单聊天
        </button>}
        {canArchiveTopic && <button type="button" className="btn-primary small" disabled={busy} onClick={() => setArchiving({ kind: "topic", taskCount: topicTaskCount, status })}>归档工单专题</button>}
        {job.canRetry && <button type="button" className="btn-primary small" disabled={busy} onClick={retry}>{job.failureStage === "writeback" ? job.rootTaskId ? "核对并重试回写" : "重试回写" : job.taskId ? "重试执行" : "重试接单"}</button>}
      </>}>
      {(reviewTarget, openTab, view, orderResource) => <>
        {loadError && <p className="form-error" role="alert">{loadError} <button type="button" className="btn-ghost small" onClick={onReload}>重试</button></p>}
        {!splitDelivery && stateBanner && !(tracking && stateBanner.tone === "running") && <div className="plane-bot-alert-card" data-tone={stateBanner.tone} role={stateBanner.tone === "error" ? "alert" : "status"}>
          {stateBanner.tone === "running"
            ? <span className="plane-bot-alert-pulse" aria-hidden="true" />
            : stateBanner.tone === "success"
              ? <svg className="plane-bot-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></svg>
              : stateBanner.tone === "pending"
                ? <svg className="plane-bot-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
                : stateBanner.tone === "neutral"
                  ? <svg className="plane-bot-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>
                  : <svg className="plane-bot-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>}
          <p className="plane-bot-alert-text">{stateBanner.text}</p>
        </div>}
        {workers.map(worker => <button type="button" className="btn-ghost small" key={worker.taskId} onClick={() => openWorker(worker)}>打开执行卡 · {worker.title}</button>)}
        {task && job.delivery && <TaskWorkflow link={link} task={task} tasks={tasks} onOpenTask={id => { close(); onOpen(id); }} planeBot={job.manualIntake ? "manual" : true}
          orderResource={orderResource} onOpenSource={() => openTab("source")}
          separatePlaneReview={!!job.originalReview} waitingForBot={!!job.originalReview?.unity?.botVerification && job.state === "executing"} reviewTarget={reviewTarget} unityRun={job.originalReview?.unity?.current} splitDelivery={splitDelivery}
          deliveryTarget={job.deliveryTarget} reportJob={job} originalReview={job.originalReview} onJobChange={onUpdate} onOpenDiagnostics={() => openTab("diagnostics")} />}
        {answering && decisions}
        {!splitDelivery && <PlaneJobActivity job={job} />}
        {!splitDelivery && <PlaneBotExecutionLocation job={job} layout="grid" />}
        {hasTopic && !archiveReason && !needsReplan && !job.reapproval && <p className="side-note plane-bot-diag-aside-item plane-bot-policy-note" data-review-pane={splitDelivery ? "diagnostics" : undefined}>
          <svg className="plane-bot-policy-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>
          <span>发起人在猩球验收通过，或原单已完成、已取消时，可以归档本地工单专题。</span>
        </p>}
        {hasTopic && archiveReason && !canArchiveTopic && <p className="side-note plane-bot-diag-aside-item plane-bot-policy-note" data-review-pane={splitDelivery ? "diagnostics" : undefined}>
          <svg className="plane-bot-policy-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>
          <span>专题任务范围已变化，无法从这张工单归档。</span>
        </p>}
        {plan && <PlaneBotPlan key={job.planHash} link={link} job={job} busy={busy} approve={(execution) => decide(true, execution)} decline={() => decide(false)} />}
        {!archiveReason && <PlaneBotReplanControl link={link} job={job} busy={busy} replan={(workspaceId) => void act(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/replan",
          { id: job.botId, jobId: job.jobId! }, { planHash: job.planHash!, workspaceId }))} />}
        {!answering && decisions}
        {job.requests?.map((item) => item.type === "approval"
          ? <ApprovalCard key={item.id} item={item} busy={busy} onApprove={(_, decision) => void act(() => call(link, "POST /api/approvals/:approvalId", { approvalId: item.approvalId }, { sessionId: item.sessionId, decision }))} />
          : activeQuestion === item.id ? <QuestionCard key={item.id} link={link} sessionId={item.sessionId} item={item} onClose={() => setActiveQuestion(null)} />
          : <button key={item.id} type="button" className="btn-ghost small" onClick={() => setActiveQuestion(item.id)}>答复「{item.questions?.[0]?.question || "需要确认"}」</button>)}
        {job.delivery && <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={onUpdate} onReload={onReload} onOpen={(id, sessionId) => { close(); onOpen(id, sessionId); }} compact={!!task} splitDelivery={splitDelivery} onOpenTab={openTab}
          reviewActive={view === "source"} tasks={tasks} workflow={orderResource?.workflow}/>}
        {job.originalReview && (job.originalReview.canReturn || job.unityFailure) && !job.delivery && <PlaneOriginalReview link={link} job={job} onJobChange={onUpdate} onReload={onReload} />}
        {job.state === "sent" && job.requesterReview === "waiting" && !task?.archivedAt && <form className="plane-bot-feedback" onSubmit={(event) => { event.preventDefault(); void sendFeedback(); }}>
          <label className="stack-field">给机器人留言<textarea className="field" value={feedback} onChange={(event) => setFeedback(event.target.value)} disabled={busy} maxLength={6000}
            placeholder="例如：看看最新评论，或看看小王的评论" /></label>
          <button type="submit" className="btn-primary small" disabled={busy || !feedback.trim() || !job.delivery}>{busy ? "正在发送…" : "交给机器人处理"}</button>
        </form>}
        <div className="plane-bot-diag-aside-item" data-review-pane={splitDelivery ? "diagnostics" : undefined}><PlaneBotWritebackHistory job={job} /></div>
        {splitDelivery && alertMessage && <p className="form-error" role="alert">{alertMessage}</p>}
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
