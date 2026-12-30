import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, ClipboardCheck, History, X } from "lucide-react";
import type { DeliveryTimelineEntry as Entry, ModelProfile, Task } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Outcomes } from "../bots/Outcomes.js";
import type { TranscriptDeliveryCard } from "../chat/deliveryTimeline.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Markdown } from "../lib/markdown.js";
import { Modal } from "../lib/Modal.js";
import { dismissToast, showToast } from "../lib/toast.js";
import { RootDeliveryArtifacts } from "./RootDeliveryArtifacts.js";
import { showDeliveryReviews } from "./responsibilityNavigation.js";
import { RootDeliveryNotice, RootDeliveryReviewDialog, useRootDelivery } from "./RootDeliveryReview.js";
import "./delivery-inbox.css";

type Props = {
  link: HostLink; kind: "bot" | "group" | "task"; id: string;
  tasks: readonly Task[]; profiles: readonly ModelProfile[]; onOpen(id: string, sessionId?: string): void;
  sessionId?: string; home?: boolean; disabled?: boolean; reviewing?: boolean;
};
const EMPTY: Entry[] = [];
const needsReview = (r: Entry) => r.latest && !!(r.pendingReview || r.supplement);
const history = (r: Entry) => !r.latest || !!r.reopened || !!r.withdrawn;
const status = (r: Entry) => r.withdrawn ? "已撤回" : r.reopened ? "重开前的交付" : r.checking ? "核对交付中" :
  r.supplement ? "等待补验" : r.pendingReview ? "待验收" : r.state === "delivered" ? "已交付" :
  r.state === "returned" ? "已退回修改" : r.state === "accepted" ? "已验收" : r.state === "manual" ? "手动完成" : "已提交";
const tone = (r: Entry) => needsReview(r) ? "pending" : r.state === "returned" ? "returned" :
  r.state === "delivered" || r.state === "accepted" ? "accepted" : "idle";

function Author({ row }: { row: Entry }) {
  return row.bot ? <span className="dc-author"><BotAvatar botId={row.bot.id} name={row.bot.name} avatar={row.bot.avatar} size={18}/>{row.bot.name}</span> : null;
}

function Report({ row, task, props, close }: { row: Entry; task: Task; props: Props; close(): void }) {
  const delivery = useRootDelivery(props.link, task, props.tasks, true, true);
  return <RootDeliveryReviewDialog link={props.link} task={task} tasks={props.tasks} profiles={props.profiles}
    workspaceName={row.project} delivery={delivery} initialResultId={row.id} onOpenTask={props.onOpen} onClose={close}/>;
}

// Long chats can contain many independent deliveries. Fetch attachments only near the viewport.
function CardAttachments({ row, link }: { row: Entry; link: HostLink }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!anchor.current || visible) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: "240px" });
    observer.observe(anchor.current);
    return () => observer.disconnect();
  }, [visible]);
  return visible ? <RootDeliveryArtifacts result={row} link={link}/> : <div ref={anchor}/>;
}

function DeliveryCard({ row, link, kind, open, reload, hidden, task, profiles }: {
  task?: Task; profiles: readonly ModelProfile[];
  row: Entry; link: HostLink; kind: Props["kind"]; open(row: Entry): void; reload(): void; hidden: boolean;
}) {
  const view = () => open(row);
  if (history(row)) return <button className="dc-history" type="button" data-testid="delivery-chat-history" onClick={view}>
    <History size={14}/><span>{row.title}</span>第 {row.version} 版 · {status(row)}<b>查看历史</b></button>;
  const ws = row.workspaceId ?? null;
  return <article className="delivery-chat-card" data-testid="delivery-chat-card" data-result-id={row.id} data-pending={needsReview(row)}>
    <header><ClipboardCheck size={16}/><strong>{kind === "group" ? "群内交付" : "任务交付"}</strong>
      <span>第 {row.version} 版</span><Author row={row}/><span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span></header>
    <div className="dc-body"><strong>{row.title}</strong>
      <FileLinks link={link} workspaceId={ws} sessionId={row.sessionId} cwd={row.cwd}
        onPreview={target => viewFile(target, ws, row.sessionId)} onError={text => showToast({ text })}>
        <Markdown source={row.summary}/>
      </FileLinks>
      <CardAttachments row={row} link={link}/>
    </div>
    <footer><span className="dc-check" data-complete={!!row.total && row.verified === row.total}>
      {!!row.total && row.verified === row.total && <CheckCircle2 size={14}/>}
      {row.total ? "已验证 " + row.verified + " / " + row.total + " 项" : "未列出检查项"}</span>
      {kind === "bot" && task?.commissionedWork && !task.lead && <Outcomes link={link} taskId={row.taskId} resultId={row.id}/>}
      {row.pendingReview && row.latest ? <RootDeliveryNotice link={link} resultId={row.id} taskId={row.taskId} profiles={profiles} version={row.version}
        onChanged={reload} hidden={hidden} onOpenModal={view}/> :
        <button className={row.supplement ? "btn-primary small" : "btn-ghost small"} type="button" onClick={view}>{row.supplement ? "补验本版交付" : "查看交付"}</button>}
    </footer>
    {kind === "group" && <small>仅你可见 · 验收意见发回原任务</small>}
  </article>;
}

export function useDeliveryTimeline(props: Props) {
  const { link, kind, id, disabled, sessionId, home, tasks } = props;
  const scope = useMemo(() => ({ kind, id }), [kind, id, link, disabled, sessionId]);
  const [selected, select] = useState<{ scope: typeof scope; result?: string }>();
  const [data, , reload] = useLiveResource<{ scope: typeof scope; rows: Entry[]; failed?: boolean } | null>({
    initial: null, reset: true,
    load: disabled ? null : () => call(link, "GET /api/responsibility/:kind/:id/deliveries", { kind, id })
      .then(rows => ({ scope, rows }), () => ({ scope, rows: [], failed: true })),
    reloadDelay: 120,
    reloadOn: (e): boolean => e.type === "data.purged" || e.type === "bots.changed" || e.type === "bot-groups.changed" ||
      e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "topic.upserted" ||
      e.type === "bot-lead.changed" || e.type === "canvas.updated" ||
      e.type === "task.upserted" && (e.task.id === id || !!e.task.responsibilityLinked || !!e.task.finalDelivery || !!data?.rows.some(r => r.taskId === e.task.id)),
  }, [scope]);
  const failed = data?.scope === scope && data.failed;
  const rows = data?.scope === scope && !failed ? data.rows : EMPTY;
  const active = selected?.scope === scope ? selected : undefined;
  useEffect(() => {
    const visible = new Set<string>();
    for (const r of rows) if (needsReview(r) && (active || kind === "group" || r.contactSessionId === sessionId || r.sessionId === sessionId)) {
      visible.add(r.taskId);
      dismissToast("bot-work:" + r.taskId);
    }
    if (visible.size) return showDeliveryReviews(visible);
  }, [rows, active, kind, sessionId]);
  const open = useCallback((r: Entry) => select({ scope, result: r.id }), [scope]);
  const close = () => { select(undefined); reload(); };
  const cards = useMemo<TranscriptDeliveryCard[]>(() => rows.flatMap(row => {
    const own = kind === "task" && row.taskId === id;
    if (kind !== "group" && (own ? row.sessionId !== sessionId : row.contactSessionId ? row.contactSessionId !== sessionId : !home)) return [];
    return [{ id: row.id, at: row.createdAt, turnItemId: own ? row.turnItemId : undefined,
      content: <DeliveryCard key={row.id} row={row} task={tasks.find(t => t.id === row.taskId)} profiles={props.profiles} link={link} kind={kind} open={open} reload={reload} hidden={!!active || !!props.reviewing}/> }];
  }), [rows, kind, id, sessionId, home, link, open, reload, active, props.reviewing, props.profiles, tasks]);
  const current = rows.filter(r => r.latest).reverse().sort((a,b) => Number(needsReview(b)) - Number(needsReview(a)));
  const pending = current.filter(needsReview);
  const picked = rows.find(r => r.id === active?.result);
  const task = picked && tasks.find(t => t.id === picked.taskId && !t.archivedAt && !t.remote);
  const single = kind === "task" && current.length === 1 ? current[0] : undefined;
  const enabled = kind !== "task" || !!rows.length || tasks.some(t => t.id === id && !!t.finalDelivery);
  const label = pending.length ? single ? single.supplement ? "等待补验" : "待验收 · 第 " + single.version + " 版" : "待验收 " + pending.length :
    current.some(r => r.checking) ? "核对交付中" : single && single.state === "returned" ? status(single) :
    kind === "task" && !rows.length ? "尚未提交" : "交付记录";
  const inbox = disabled ? null : failed ? <button type="button" className="link-btn" onClick={reload}>重新读取交付</button> : <>
    {enabled && data?.scope === scope && <button type="button" data-testid="delivery-inbox-trigger" className="delivery-trigger" data-pending={!!pending.length}
      title={label + " · 聊天和传话不影响验收"} aria-haspopup="dialog" onClick={() => single ? open(single) : select({ scope })}>
      <ClipboardCheck size={14}/><span>{label}</span>{!single && <ChevronDown size={12}/>}
    </button>}
    {active && (picked && task ? <Report key={picked.id} row={picked} task={task} props={props} close={close}/> :
      <Modal portal label="交付记录" className="delivery-inbox" testId="delivery-inbox-dialog" onClose={close}>
        <header><strong>交付记录</strong><span>{pending.length} 项待验收</span>
          <button type="button" className="btn-ghost small" aria-label="关闭交付记录" onClick={close}><X size={16}/></button></header>
        {active.result && <p role="alert">这份交付的入口或任务已变化，请回原任务核对。</p>}
        {!active.result && !current.length && <p className="side-note">尚未提交交付。提交后可以在此查看成果和各版验收记录。</p>}
        {current.map(row => <button type="button" key={row.id} className="dc-item" data-testid="delivery-inbox-item" onClick={() => open(row)}>
          <span><strong>{row.title}</strong><small><Author row={row}/>{row.project} · 第 {row.version} 版</small></span>
          <span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span><ArrowUpRight size={15}/>
        </button>)}
      </Modal>)}
  </>;
  return { cards, inbox, available: !!rows.length, pendingCount: pending.length,
    acceptedCount: current.filter(r => r.state === "accepted" && !history(r)).length };
}
