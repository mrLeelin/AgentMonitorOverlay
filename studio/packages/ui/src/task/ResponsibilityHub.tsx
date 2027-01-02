import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, Circle, CircleAlert, GitFork, ListChecks, FileCheck2, FolderClock, History, Waypoints, ClipboardList, Clock3, UserRoundCheck } from "lucide-react";
import type { DeliveryTimelineEntry, ModelProfile, ResponsibilityBadge, ResponsibilityChain, ResponsibilityNode, ResponsibilityReceipt, ResponsibilitySource, ResponsibilityView, Task } from "@amo-studio/protocol";
import { GroupReview } from "../bots/GroupWork.js";
import { useBots } from "../bots/roster.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { ReplaceLeadDialog } from "../bots/LeadLifecycle.js";
import type { LeadDirectory } from "../bots/LeadAppointment.js";
import { HolderSwitchDialog } from "./HolderTag.js";
import { holderSwitchBlock } from "./holder.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ResponsibilityDialog } from "./ResponsibilityDialog.js";
import { DeliveryReport } from "./DeliveryInbox.js";
import { DeliveryMarkdown } from "./RootDeliveryEvidence.js";
import { deliveryText } from "./deliveryComparison.js";
import { dismissToast, showToast } from "../lib/toast.js";
import { showResponsibilityMembers, watchResponsibility } from "./responsibilityNavigation.js";
import { ResponsibilityActor, ResponsibilityRequestCard } from "./ResponsibilityRequests.js";
import { BranchDetail } from "./ResponsibilityBranches.js";
import { responsibilityBranches, workStatus } from "./responsibilityProjection.js";
import { Markdown } from "../lib/markdown.js";
import { TaskManagement } from "./TaskManagement.js";
import { TaskWorkflow } from "./TaskWorkflow.js";
import "./responsibility.css";

type HubProps = {
  sessionId?: string;
  deliveryInbox?: boolean;
  deliveries?: readonly DeliveryTimelineEntry[];
  link: HostLink; kind: "task" | "bot" | "group" | "order"; id: string;
  onOpen(id: string, sessionId?: string): void;
  onContact?(entry: ResponsibilitySource): void;
  directory?: LeadDirectory;
  onReviewing?(active: boolean): void;
  groupFollowUp?(rootId: string): (() => void) | undefined;
  tasks: readonly Task[]; profiles: readonly ModelProfile[];
};

type OperationProgress = { id: string; rootId: string; taskId: string; sessionId: string; title: string; error?: string };
type FollowDrafts = Map<string, { text: string; operationId: string }>;

const issueText = (e: unknown) => e instanceof Error ? e.message : "未能读取责任链，请稍后重试。";
const labels = { task: "任务", bot: "机器人", group: "团队", order: "团队工单" };

function EntryName({ source }: { source: ResponsibilitySource }) {
  return <span className="rc-entry">
    {source.bot && <BotAvatar botId={source.id} name={source.bot.name} avatar={source.bot.avatar} size={20}/>}
    <span>{source.label}</span>
  </span>;
}

export function ResponsibilityHub({ link, kind, id, sessionId, onOpen, onContact, tasks, profiles, directory, onReviewing, groupFollowUp, deliveryInbox, deliveries }: HubProps) {
  const [open, setOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<string>();
  const [selected, select] = useState<string>();
  const [review, setReview] = useState<{ taskId: string; resultId?: string }>();
  const [historyId, setHistory] = useState<string>();
  const [inside, setInside] = useState<string>();
  const drafts = useRef<FollowDrafts>(new Map());
  // Starting an operation removes the pending row. Its result still belongs to this entry, even after switching jobs.
  const [progress, setProgress] = useState<OperationProgress[]>([]);
  const [error, setError] = useState("");
  const scope = useMemo(() => ({ kind, id }), [kind, id]);
  const [view, , reload] = useLiveResource<ResponsibilityView | ResponsibilityBadge | null>({
    initial: null, reset: true,
    load: () => open ? call(link, "GET /api/responsibility/:kind/:id", scope, undefined, { interactions: "1", ...(sessionId ? { sessionId } : {}) }) : call(link, "GET /api/responsibility/:kind/:id/badge", scope),
    reloadDelay: 180,
    reloadOn: (e): boolean => {
      if (e.type === "canvas.updated") return open || tasks.some(t => members.has(t.id) && t.topicId === e.canvas.id && t.lead && t.column === "done");
      if (e.type === "task.upserted") return open || kind !== "task" || e.task.responsibilityLinked === true || members.has(e.task.id) || !!e.task.managerTaskId && members.has(e.task.managerTaskId);
      if (e.type === "bot-lead.changed") return members.has(e.taskId);
      if (e.type === "session.upserted") return open && !!sessionId && e.session.id === sessionId || !!e.session.taskId && members.has(e.session.taskId);
      if (open && (e.type === "item.appended" || e.type === "item.updated") && e.item.sessionId === sessionId && (e.item.type === "notice" || e.item.type === "user")) return true;
      if (e.type === "decision.upserted") return !!e.decision.taskId && members.has(e.decision.taskId);
      if (e.type === "item.appended" || e.type === "item.updated") return e.item.type === "question" || e.item.type === "approval" || e.item.type === "notice" && !!e.item.leadOperation;
      if (e.type === "bot-group-posts.changed") return kind === "group" && id === e.groupId;
      return e.type === "data.purged" || e.type === "bots.changed" || e.type === "bot-groups.changed" || e.type === "settings.updated" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "topic.upserted";
    },
    onError: e => setError(issueText(e)),
    onLoading: loading => { if (loading) setError(""); },
  }, [link, kind, id, open, sessionId]);
  const badge = view && "members" in view ? view : null;
  const chains = view && "chains" in view ? view.chains : [];
  const members = new Set(badge?.members ?? chains.flatMap(c => c.nodes.map(n => n.id)));
  members.add(id);
  const requestsInView = view && "chains" in view ? view.interactions ?? [] : [];
  const tree = responsibilityBranches(chains, requestsInView);
  const branch = tree.rows.get(selected ?? "") ?? tree.rows.get(chains[0]?.rootId ?? "") ?? [...tree.rows.values()].find(row => !!row.request);
  useEffect(() => {
    if (open && branch && selected !== branch.id) select(branch.id);
  }, [open, branch?.id, selected]);
  const current = branch?.work;
  const internal = current && inside === current.rootId;
  const consultations = requestsInView.filter(row => !row.workId).length;
  useEffect(() => watchResponsibility(kind, id, (root, requestId) => {
    setFocusRequest(requestId);
    select(root); setInside(undefined); setReview(undefined); setOpen(true); reload();
  }, sessionId), [kind, id, sessionId, reload]);
  useEffect(() => {
    if (!open || !current) return;
    dismissToast("responsibility:" + current.rootId);
    const ids = current.nodes.map(n => n.id);
    for (const taskId of ids) dismissToast("bot-work:" + taskId);
    return showResponsibilityMembers(ids);
  }, [current, open]);
  const pending = badge?.pending ?? chains.reduce((n, c) => n + c.actions.length + Number(!!(c.outcome?.pendingReview || c.outcome?.supplement)), 0);
  const requests = deliveryInbox ? Math.max(0, pending - (badge?.reviewCount ?? chains.filter(c => c.outcome?.pendingReview || c.outcome?.supplement).length)) : pending;
  const activeRequest = chains.find(c => c.actions.length)?.actions[0]?.request;
  const kindHint = badge?.requestKind ?? (activeRequest?.kind === "question" && activeRequest.item.source === "plan-review" ? "plan" : activeRequest?.kind);
  const requestLabel = requests === 1 && kindHint ? ({ approval: "待审批", operation: "待确认", question: "待回复", decision: "待决策", plan: "计划待审" })[kindHint] : "待处理";
  const issues = badge?.issues ?? chains.reduce((n, c) => n + c.nodes.filter(row => !!row.issue).length, 0);
  const reviewing = review && tasks.find(t => t.id === review.taskId && !t.archivedAt && !t.managerTaskId);
  useEffect(() => {
    if (!reviewing || !onReviewing) return;
    onReviewing(true);
    return () => onReviewing(false);
  }, [!!reviewing, onReviewing]);
  const close = () => { drafts.current.clear(); setFocusRequest(undefined); setOpen(false); setReview(undefined); setHistory(undefined); setInside(undefined); };
  const navigate = (taskId: string, sessionId?: string) => { close(); onOpen(taskId, sessionId); };
  const append = current && groupFollowUp?.(current.rootId);
  const contact = onContact && ((entry: ResponsibilitySource) => { close(); onContact(entry); });
  const owner = open && current && kind === "task" && directory && current.origin.kind !== "order" && (internal || id === current.rootId)
    ? <OwnerChange directory={directory} chain={current} id={id} reload={reload}/> : null;
  const showReview = (resultId?: string) => {
    if (current) { select(current.rootId); setReview({ taskId: current.rootId, resultId }); }
  };
  const workflow = open && current && <WorkingHistory link={link} tasks={tasks} profiles={profiles} chain={current} taskId={kind === "task" ? id : current.rootId} onOpen={navigate}
    expanded={historyId === current.rootId} onExpand={value => setHistory(value ? current.rootId : undefined)} onReview={() => showReview()}/>;
  const closeReview = () => { setReview(undefined); reload(); };
  return <>
    <button type="button" className="rc-trigger" aria-label={requests ? "责任链 · " + requests + " 项" + requestLabel : "责任链"}
      data-testid="responsibility-open" data-attention={!!requests || !!issues || undefined}
      title={requests ? "在这里处理下级的申请和问题" : issues ? "查看需要关注的工作" : "查看交办入口、负责人和验收方式"}
      onClick={() => { select(undefined); setOpen(true); }}>
      <GitFork size={14} strokeWidth={1.8}/><span className="rc-trigger-label">责任链</span>
      {requests ? <strong>{requests} {requestLabel}</strong> : issues ? <CircleAlert size={14}/> : null}
    </button>
    {reviewing && (review.resultId ?
      <DeliveryReport row={{ id: review.resultId, project: current?.nodes[0]?.project ?? "" }} task={reviewing}
        props={{ link, tasks, profiles, onOpen: navigate }} close={closeReview}/> :
      <GroupReview link={link} task={reviewing} tasks={tasks} profiles={profiles} project={current?.nodes[0]?.project ?? ""} onOpen={navigate} onClose={closeReview}/>)}
    {open && !reviewing && <ResponsibilityDialog onClose={close} project={current?.nodes[0]?.project}
      description={internal ? current.nodes[0]!.title : <>{chains.length} 项工作{consultations > 0 && " · " + consultations + " 项咨询"}{pending > 0 && " · " + pending + " 项待处理"}</>}
      onBack={internal ? () => setInside(undefined) : undefined} split={!error && !!current && !internal}
      graph={!error && branch && !internal ? { tree, selected: branch.id, select } : undefined}>
      {error ? <div className="rc-empty" role="alert">{error} <button type="button" className="link-btn" onClick={reload}>重试</button></div>
        : !branch ? <p className="rc-empty">{view && !badge ? "这里还没有可查看的工作。" : "正在读取责任链…"}</p>
        : !current ? <BranchDetail key={branch.id} row={branch} tree={tree} select={select} onOpen={navigate}/>
        : internal ? <div className="rc-detail">
          <ResponsibilityTree nodes={current.nodes} profiles={profiles} currentId={kind === "task" ? id : undefined} onOpen={navigate}/>
          {workflow}{owner}
        </div> : <ChainView key={current.rootId} chain={current} focusRequest={focusRequest} link={link} scope={scope} onOpen={navigate} onContact={contact} reload={reload} onClose={close}
          createdAt={tasks.find(t => t.id === current.rootId)?.createdAt}
          reports={kind === "order" ? [] : deliveries?.filter(row => row.taskId === current.rootId) ?? []}
          profiles={profiles} onInside={() => { select(current.rootId); setInside(current.rootId); }}
          owner={owner} drafts={drafts.current} progress={progress} setProgress={setProgress} onReview={showReview}>
          {append && !current.followUp && <button type="button" className="btn-ghost small" onClick={() => { close(); append(); }}>在群里追加要求</button>}
          {kind === "task" && !current.nodes[0]?.lead && current.origin.kind !== "order" && workflow}
        </ChainView>}
    </ResponsibilityDialog>}
  </>;
}

/** Changing the responsible actor uses the same handover, term and worktree guards as the task panel. */
function OwnerChange({ directory, chain, id, reload }: { directory: LeadDirectory; chain: ResponsibilityChain; id: string; reload(): void }) {
  const [change, setChange] = useState(false);
  const close = () => { setChange(false); reload(); };
  const task = directory.tasks.find(t => t.id === id);
  const node = chain.nodes.find(n => n.id === id);
  if (!task || !node?.bot || task.archivedAt || task.remote || task.holderSwitch) return null;
  const appointment = task.botLead?.kind === "appointed" ? task.botLead : undefined;
  if (task.lead ? appointment?.term.state !== "active" : holderSwitchBlock(task)) return null;
  return <div className="rc-line rc-change">
    <button className="btn-ghost small" type="button" onClick={() => setChange(true)}>更换负责机器人</button>
    <small>保留原入口和任务历史</small>
    {change && (appointment ? <ReplaceLeadDialog directory={directory} task={task} term={appointment.term} canReopen={appointment.canReopen} onClose={close}/> :
      <HolderSwitchDialog link={directory.link} task={task} tasks={directory.tasks} bots={directory.bots} profiles={directory.profiles} running={node.activity === "running"} onClose={close}/>)}
  </div>;
}

function WorkingHistory({ link, tasks, profiles, chain, taskId, onOpen, expanded, onExpand, onReview }: {
  link: HostLink; tasks: readonly Task[]; profiles: readonly ModelProfile[]; chain: ResponsibilityChain; taskId: string;
  onOpen: HubProps["onOpen"]; expanded: boolean; onExpand(open: boolean): void; onReview(): void;
}) {
  const bots = useBots(link, expanded);
  const [assign, setAssign] = useState(false);
  const owner = tasks.find(t => t.id === chain.rootId);
  const current = tasks.find(t => t.id === taskId);
  if (!owner || !current || !chain.nodes.some(n => n.id === current.id)) return null;
  const canAssign = !current.archivedAt && !current.remote && (current.managerTaskId || tasks.some(t => t.lead && t.id !== current.id && !t.archivedAt && !t.remote &&
    (current.topicId ? t.topicId === current.topicId : !t.topicId && t.workspaceId === current.workspaceId)));
  return <>
    {(owner.lead || owner.finalDelivery || chain.outcome) && <details className="rc-history" open={expanded} onToggle={e => onExpand(e.currentTarget.open)}>
      <summary data-testid="responsibility-workflow">派工与验收记录</summary>
      {expanded && <TaskWorkflow link={link} task={owner} tasks={tasks} directory={{ profiles, bots }} onOpenTask={onOpen}
        onReview={owner.finalDelivery && chain.outcome ? onReview : undefined}/>}
    </details>}
    {canAssign && <details className="rc-history" onToggle={e => setAssign(e.currentTarget.open)}>
      <summary>调整当前任务的直属主控</summary>
      {assign && <TaskManagement key={current.id} link={link} task={current} tasks={tasks} onOpenTask={onOpen} summaryOnly/>}
    </details>}
  </>;
}

function ChainView({ chain, focusRequest, link, scope, onOpen, onContact, reload, onClose, onReview, progress, setProgress, profiles, onInside, createdAt, reports, drafts, owner, children }: {
  focusRequest?: string; createdAt?: string; reports: DeliveryTimelineEntry[]; drafts: FollowDrafts; owner: ReactNode; children: ReactNode;
  profiles: readonly ModelProfile[]; onInside(): void;
  chain: ResponsibilityChain; link: HostLink; scope: { kind: string; id: string }; onOpen: HubProps["onOpen"]; onContact?: HubProps["onContact"];
  reload(): void; onClose(): void; onReview(resultId?: string): void;
  progress: OperationProgress[]; setProgress: React.Dispatch<React.SetStateAction<OperationProgress[]>>;
}) {
  const { contact, origin, nodes, actions, transfers, outcome } = chain;
  const root = nodes[0]!;
  const different = contact.id !== origin.id || contact.kind !== origin.kind;
  const byId = new Map(nodes.map(row => [row.id, row]));
  const clearProgress = (id: string) => setProgress(rows => rows.filter(r => r.id !== id));
  const navigate = (source: ResponsibilitySource) => {
    if (source.kind === "task") onOpen(source.id, source.sessionId);
    else onContact?.(source);
  };
  const entry = (source: ResponsibilitySource) => <div className="rc-line">
    <EntryName source={source}/>
    {!source.unavailable && (source.kind !== scope.kind || source.id !== scope.id) && (source.kind === "task" || onContact) &&
      <button type="button" className="link-btn" onClick={() => navigate(source)}>打开{labels[source.kind]} <ArrowUpRight size={12}/></button>}
  </div>;
  const report = reports.find(r => r.id === outcome?.id && r.latest && !r.reopened && !r.withdrawn);
  const status = workStatus(chain);
  return <>
    <article className="rc-detail rc-preview" aria-label="交付速览">
      <div className="rc-intro">
        <div className="rc-heading" data-complete={root.column === "done"} data-attention={!!(actions.length || outcome?.pendingReview || outcome?.supplement || root.issue)}>
          <span className="rc-document">{outcome ? <FileCheck2 size={26}/> : <FolderClock size={26}/>}</span>
          <div><h3>{root.title}</h3><div className="rc-line"><strong>{status}</strong>
            {report && <small>第 {report.version} 版 · {when(report.createdAt)} 提交</small>}
          </div></div>
        </div>
        {nodes.filter(n => !!n.issue).map(n => <p className="rc-issue" key={n.id}>{n.issue}</p>)}
      </div>
      <div className="rc-line rc-open">
        {outcome && chain.mode && !outcome.supplement && <button className="btn-primary small" type="button" onClick={() => onReview(report?.id)}>
          <ListChecks size={15}/>{outcome.pendingReview ? "查看交付与验收" : "查看交付"} · {outcome.status}</button>}
        {outcome?.supplement && <><button className="btn-primary small" type="button" data-testid="responsibility-supplement" onClick={() => onReview()}>补验本版交付</button>
          <small>其他任务正在等待本版验收。可先查看证据，再决定是否确认。</small></>}
        {root.lead && <button type="button" className={outcome ? "btn-ghost small" : "btn-primary small"} onClick={onInside}><GitFork size={14}/>进入主控系统</button>}
        <button type="button" className={root.lead || outcome ? "btn-ghost small" : "btn-primary small"} onClick={() => onOpen(root.id, chain.followUp?.sessionId ?? root.sessionId)}>打开任务会话<ArrowUpRight size={13}/></button>
      </div>
      {owner}
      {progress.filter(p => p.rootId === root.id && byId.has(p.taskId)).map(p =>
        <div key={p.id} className="rc-request" role={p.error ? "alert" : "status"} data-testid="responsibility-operation-progress">
          <div className="rc-sender">
            <span>{p.title} · {p.error ? "操作未确认成功" : "正在执行本次操作…"}</span>
            <button type="button" className="link-btn" onClick={() => onOpen(p.taskId, p.sessionId)}>核对原会话</button>
            {p.error && <button type="button" className="link-btn" onClick={() => { clearProgress(p.id); dismissToast("rc-op:" + p.id); }}>知道了</button>}
          </div>
          {p.error && <p className="rc-issue">{p.error}</p>}
        </div>)}
      {actions.length > 0 && <section className="rc-requests" aria-label="等你处理">
        {actions.map(action => <ResponsibilityRequestCard highlighted={!!focusRequest && focusRequest === (action.request.kind === "decision" ? action.request.decision.id : action.request.item.id)} autoFocus={false} key={action.revision} action={action} node={byId.get(action.taskId)!} profiles={profiles}
          onOperation={(id, state, error) => {
            if (state === "finished") return clearProgress(id);
            if (action.request.kind !== "operation") return;
            const node = byId.get(action.taskId)!, sessionId = action.request.item.sessionId;
            setProgress(rows => [...rows.filter(r => r.id !== id), { id, rootId: root.id, taskId: node.id, sessionId, title: node.title, error }]);
          }}
          link={link} scope={scope} reload={reload} onClose={onClose} onOpen={onOpen}/>)}
      </section>}
      {outcome ? <section className="rc-summary">
        <h4>{chain.mode ? "交付速览" : "工作成果"}</h4>
        {report ? <ReportPreview key={report.id} link={link} row={report} summary={outcome.summary}/> : <Markdown source={outcome.summary}/>}
        {!!outcome.verification && <details className="rc-checks"><summary>验证记录</summary><Markdown source={outcome.verification}/></details>}
      </section> : chain.replyPreview ? <section className="rc-summary">
        <h4>最近一次工作回复</h4><Markdown source={chain.replyPreview}/>
        <button type="button" className="link-btn" onClick={() => onOpen(root.id, root.sessionId)}>进入原会话</button>
      </section> : !actions.length && <section className="rc-summary">
        {root.requirement ? <><h4>交办要求</h4><div className="rc-goal">{root.requirement}</div></> : <p>{root.status}，可打开任务会话查看详情。</p>}
      </section>}
      {children}
    </article>
    <aside className="rc-journey" aria-label="流转时间线">
      <h3><Waypoints size={17}/>流转时间线</h3>
      <ReceiptHistory link={link} scope={scope} chain={chain} onOpen={onOpen} />
      <div className="rc-moments">
        <Moment label="创建任务" icon={<ClipboardList size={15}/>} at={createdAt}>
          {root.requirement && <div className="rc-goal">{root.requirement}</div>}
        </Moment>
        <Moment label="当前执行人" icon={<UserRoundCheck size={15}/>}>
          <div className="rc-line"><ResponsibilityActor node={root} profiles={profiles}/><small>{root.lead ? "主控任务" : "独立执行卡"}</small></div>
        </Moment>
        {reports.map(row => <Moment key={row.id} label={"提交第 " + row.version + " 版"} at={row.createdAt} icon={<FileCheck2 size={15}/>}>
          {row.id === outcome?.id ? (row.total > 0 && <small>已验证 {row.verified} / {row.total} 项</small>) :
            <button type="button" className="link-btn" onClick={() => onReview(row.id)}>{row.reopened ? "重开前的交付" : row.withdrawn ? "已撤回的交付" : "查看历史交付"}<ArrowUpRight size={13}/></button>}
        </Moment>)}
        <Moment label={status} at={root.updatedAt} icon={root.column === "done" ? <CheckCircle2 size={15}/> : <Clock3 size={15}/>} current={root.column === "done" ? "done" : "live"}/>
      </div>
      <div className="rc-routes">
        <div className="rc-line"><span className="dim">交办入口</span>{entry(origin)}</div>
        {different && <div className="rc-line"><span className="dim">目前联系</span>{entry(contact)}</div>}
        {origin.kind !== "order" && <div className="rc-line"><span className="dim">退回去向</span><span>{root.lead ? "本主控任务，由当前主控安排修改" : "原执行卡，由当前执行人继续处理"}</span></div>}
      </div>
      {chain.followUp && <ChainFollowUp key={chain.followUp.revision} drafts={drafts} link={link} scope={scope} rootId={chain.rootId} route={chain.followUp} reload={reload} lead={root.lead}/>}
      {chain.transfer && <ChainSettings link={link} chain={chain} reload={reload} />}
      {!!transfers?.length && <details className="rc-history"><summary>转交记录 · {transfers.length}</summary>
        {transfers.map((t, index) => <div className="rc-line" key={t.at + index} data-testid="responsibility-transfer">
          <time dateTime={t.at}>{new Date(t.at).toLocaleString("zh-CN")}</time><span>转到{labels[t.to.kind]}</span>
          <span className="rc-entry">{t.to.kind === "bot" && <BotAvatar botId={t.to.id} name={t.label || "历史机器人"} avatar={t.avatar} size={18}/>}
            <bdi>{t.label || t.to.id}</bdi></span><small>· {t.reason}</small>
        </div>)}</details>}
    </aside>
  </>;
}

/** 只有联系入口本身能看到这一版时才取正文。任务切换或重开后不拿另一版来填补缺失。 */
function ReportPreview({ link, row, summary }: { link: HostLink; row: DeliveryTimelineEntry; summary: string }) {
  const [workflow] = useLiveResource<import("@amo-studio/protocol").TaskWorkflow | null>({
    initial: null, reset: true,
    load: () => call(link, "GET /api/tasks/:id/workflow", { id: row.taskId }, undefined, { view: "delivery" }),
  }, [link, row.taskId, row.id]);
  const result = workflow?.results.find(r => r.taskId === row.taskId && r.id === row.id && r.sessionId === row.sessionId && !r.withdrawn && !r.reopened);
  if (!workflow || !result) return <Markdown source={summary}/>;
  const { source, label } = deliveryText(result, workflow);
  return <div data-testid="responsibility-preview-body">
    {label === "原任务回复" && <small>来自本版提交前的原任务回复</small>}
    <DeliveryMarkdown link={link} result={result} source={source} workspace={row.workspaceId}/>
  </div>;
}

function when(at: string) {
  return new Date(at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Moment({ label, icon, at, current, children }: { label: string; icon: ReactNode; at?: string; current?: "done" | "live"; children?: ReactNode }) {
  return <div className="rc-moment" data-current={current}>
    <span>{icon}</span>
    <div><header><b>{label}</b>{at && <time dateTime={at}>{current ? "最近更新 " : ""}{when(at)}</time>}</header>{children}</div>
  </div>;
}

/** Iterative layout keeps very deep trees navigable without recursion or runaway indentation. */
function ResponsibilityTree({ nodes, currentId, onOpen, profiles }: { nodes: ResponsibilityNode[]; currentId?: string; onOpen: HubProps["onOpen"]; profiles: readonly ModelProfile[] }) {
  const [folded, setFolded] = useState(new Set<string>());
  const children = new Map<string, ResponsibilityNode[]>();
  for (const row of nodes) if (row.parentId) {
    let list = children.get(row.parentId);
    if (!list) children.set(row.parentId, list = []);
    list.push(row);
  }
  const todo = [{ row: nodes[0]!, depth: 0 }], visible = [];
  while (todo.length) {
    const item = todo.pop()!;
    visible.push(item);
    const sub = children.get(item.row.id);
    if (!folded.has(item.row.id) && sub) for (let i = sub.length - 1; i >= 0; i--) todo.push({ row: sub[i]!, depth: item.depth + 1 });
  }
  const toggle = (id: string) => setFolded(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <ol className="rc-tree" aria-label="主控内部派工">{visible.map(({ row, depth }) => {
    const Icon = row.issue || row.pending ? CircleAlert : row.column === "done" ? CheckCircle2 : Circle;
    const sub = children.get(row.id);
    return <li key={row.id} data-testid="responsibility-node" data-state={row.issue || row.pending ? "attention" : row.column}
      aria-current={row.id === currentId} style={{ paddingInlineStart: 10 + Math.min(6, depth) * 17 }}>
      <div className="rc-node">
        {sub ? <button type="button" className="rc-fold" aria-expanded={!folded.has(row.id)} aria-label={(folded.has(row.id) ? "展开" : "收起") + row.title}
          onClick={() => toggle(row.id)}>{folded.has(row.id) ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}</button> : <span className="rc-branch" />}
        <Icon size={15} className="rc-state" />
        <div className="rc-work">
          <button type="button" className="rc-title" title={row.title} onClick={() => onOpen(row.id, row.sessionId)}>{row.title}<ArrowUpRight size={13}/></button>
          <div className="rc-meta">{row.lead ? row.parentId ? "下级主控" : "总主控" : row.parentId ? "执行卡" : "任务"} · {row.project}
            <ResponsibilityActor node={row} profiles={profiles}/>
            {depth > 6 && <span>第 {depth + 1} 层</span>}
          </div>
        </div>
        <span className="rc-state">{row.status}</span>
      </div>
      {row.issue && <p className="rc-issue">{row.issue}</p>}
    </li>;
  })}</ol>;
}

function ReceiptHistory({ link, scope, chain, onOpen }: {
  link: HostLink; scope: { kind: string; id: string }; chain: ResponsibilityChain; onOpen: HubProps["onOpen"];
}) {
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [rows, , retry] = useLiveResource<ResponsibilityReceipt[] | null>({
    initial: null, reset: true,
    load: expanded ? () => call(link, "GET /api/responsibility/:kind/:id/history/:rootId", { ...scope, rootId: chain.rootId }) : null,
    onLoading: loading => { if (loading) setError(""); },
    onError: err => setError(issueText(err)),
    reloadOn: e => e.type === "decision.upserted" || e.type === "item.updated" && (e.item.type === "approval" || e.item.type === "question" || e.item.type === "notice" && !!e.item.leadOperation),
    reloadDelay: 120,
  }, [link, expanded, chain.rootId, scope.id, scope.kind]);
  return <details className="rc-history" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary><History size={14}/>审批与答复记录</summary>
    {error ? <p role="alert">{error} <button type="button" className="link-btn" onClick={retry}>重试</button></p> :
      rows?.length ? <><p>最近 {rows.length} 条，按申请时间排序。打开原会话查看详情。</p>
        {rows.map(row => <button type="button" key={row.kind + row.id} className="rc-receipt" onClick={() => onOpen(row.taskId, row.sessionId)}>
          <time>{new Date(row.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
          <span>{chain.nodes.find(n => n.id === row.taskId)?.title} · {row.label}</span><b>{row.status}</b><ArrowUpRight size={13}/>
        </button>)}</> : <p>{rows ? "暂无已处理的申请或问题。" : "读取中…"}</p>}
  </details>;
}

function ChainFollowUp({ link, scope, rootId, route, reload, lead, drafts }: {
  lead: boolean; drafts: FollowDrafts;
  link: HostLink; scope: { kind: string; id: string }; rootId: string; route: NonNullable<ResponsibilityChain["followUp"]>; reload(): void;
}) {
  const [busy, setBusy] = useState(false);
  // 切换分支时保留本次弹窗里的草稿，但接收会话或交付版本变化后不可套用。
  const key = rootId + "/" + route.revision;
  const [draft, setDraft] = useState(() => drafts.get(key) ?? { text: "", operationId: "" });
  const [error, setError] = useState("");
  const send = async () => {
    setBusy(true); setError("");
    try {
      const receipt = await call(link, "POST /api/responsibility/:kind/:id/follow-up", scope, { ...draft, rootId, revision: route.revision, reopen: route.reopen });
      if (drafts.get(key) === draft) drafts.delete(key);
      setDraft({ text: "", operationId: "" });
      showToast(receipt.queued ? "已排入原会话" : "已发给原任务负责人");
    } catch (e) { setError(issueText(e)); }
    finally { setBusy(false); reload(); }
  };
  return <details className="rc-follow" onToggle={e => { if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: "nearest" }); }}>
    <summary>{route.reopen ? "重新开工并追加要求" : "追加要求"}</summary>
    <p>{route.reopen ? "将重开当前任务，旧版交付仅保留历史。" : lead ? "要求会送到当前主控，由主控安排下级。" : "要求会发给原执行卡的当前负责人。"}</p>
    <textarea className="field" maxLength={6000} aria-label="追加要求" disabled={busy} value={draft.text}
      onChange={e => {
        const next = { text: e.target.value, operationId: crypto.randomUUID() };
        drafts.set(key, next); setDraft(next);
      }} placeholder="填写需要继续处理的内容"/>
    <button type="button" className="btn-primary small" onClick={() => void send()} disabled={busy || !draft.text.trim()}>{route.reopen ? "确认重开并发送" : "发给负责人"}</button>
    {error && <div className="form-error" role="alert">{error}</div>}
  </details>;
}

function ChainSettings({ link, chain, reload }: { link: HostLink; chain: ResponsibilityChain; reload(): void }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [target, setTarget] = useState<ResponsibilitySource>();
  const run = async (fn: () => Promise<unknown>, text: string) => {
    setBusy(true); setError("");
    try { await fn(); setTarget(undefined); setReason(""); showToast(text); }
    catch (e) { setError(issueText(e)); }
    finally { reload(); setBusy(false); }
  };
  const transfer = chain.transfer;
  return <section className="rc-settings">
    {!!transfer && <details>
      <summary>转交联系入口</summary>
      <p>只改变问题和审批送达的位置。实际持卡人、执行权限和原始交办记录保持不变。</p>
      <div className="rc-line">{transfer.targets.map(t => <button type="button" key={t.kind + t.id} className="btn-ghost small" aria-pressed={t.id === target?.id && t.kind === target.kind}
        onClick={() => setTarget(t)} disabled={busy}><EntryName source={t}/></button>)}</div>
      {target && <div className="rc-line"><input type="text" placeholder="转交原因" aria-label="转交原因" maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/>
        <button className="btn-primary small" type="button" disabled={busy || !reason.trim()} onClick={() => void run(() =>
          call(link, "POST /api/responsibility/:id/transfer", { id: chain.rootId }, { revision: transfer.revision, target, reason }), "已转交联系入口")}>确认转交</button></div>}
    </details>}
    {error && <div className="form-error" role="alert">{error}</div>}
  </section>;
}
