import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefCallback } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, ClipboardCheck, GitCompareArrows, History, Inbox, Search, X } from "lucide-react";
import type { DeliveryTimelineEntry as Entry, ModelProfile, Task } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { BotChatActions } from "../bots/BotChatHeader.js";
import type { TranscriptDeliveryCard } from "../chat/deliveryTimeline.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { InlineImage, Markdown, MarkdownFileLinks } from "../lib/markdown.js";
import { Modal } from "../lib/Modal.js";
import { dismissToast, showError, showToast } from "../lib/toast.js";
import { scrollToBox } from "../review/highlights.js";
import { flash } from "./ReplyNav.js";
import { RootDeliveryArtifacts } from "./RootDeliveryArtifacts.js";
import { showDeliveryReviews } from "./responsibilityNavigation.js";
import { RootDeliveryNotice, RootDeliveryReviewDialog, useRootDelivery } from "./RootDeliveryReview.js";
import { ConversationReturn } from "./DeliveryReturn.js";
import { useSeenDeliveries, useDeliverySeen } from "./deliverySeen.js";
import "./delivery-inbox.css";

type Props = {
  link: HostLink; kind: "bot" | "group" | "task"; id: string;
  tasks: readonly Task[]; profiles: readonly ModelProfile[]; onOpen(id: string, sessionId?: string): void;
  sessionId?: string; home?: boolean; disabled?: boolean; reviewing?: boolean;
  initialDeliveryId?: string; historyReady?: boolean; historyError?: string | null;
  onSelectSession?(sessionId: string): boolean;
};
const EMPTY: Entry[] = [];
const unavailable = "无法定位这张交付卡，请从交付记录查看详情。";
function deliveryLocation(row: Entry, { kind, id, sessionId, home }: Props) {
  // Only a task's own report belongs to its submitting session. A returned report belongs in the commissioning chat.
  const own = kind === "task" && row.taskId === id;
  const target = own ? row.sessionId : row.contactSessionId;
  return { target, here: kind === "group" || (target ? target === sessionId : !!home), turnItemId: own ? row.turnItemId : undefined };
}
const needsReview = (r: Entry) => r.latest && !!(r.pendingReview || r.supplement);
const history = (r: Entry) => !r.latest || !!r.reopened || !!r.withdrawn;
const superseded = (r: Entry) => history(r) || r.state === "returned" || r.botDelivery?.status === "discarded";
const status = (r: Entry) => r.withdrawn ? "已撤回" : r.reopened ? "重开前的交付" : r.checking ? "核对交付中" :
  r.botDelivery?.status === "discarded" ? "已放弃" : r.botDelivery?.status === "adopted" ? "已采用" :
  r.supplement ? "等待补验" : r.pendingReview ? "待验收" : r.state === "delivered" ? r.recognizedAt ? "已认可" : "已交付" :
  r.state === "returned" ? r.chatRevision ? "已提出修改" : "已退回修改" : r.state === "accepted" ? "已验收" : r.state === "manual" ? "手动完成" : "已提交";
const tone = (r: Entry) => needsReview(r) ? "pending" : r.state === "returned" && !r.chatRevision ? "returned" :
  r.state === "delivered" || r.state === "accepted" ? "accepted" : "idle";

function Author({ row }: { row: Entry }) {
  return row.bot ? <span className="dc-author"><BotAvatar botId={row.bot.id} name={row.bot.name} avatar={row.bot.avatar} size={18}/>{row.bot.name}</span> : null;
}

export function DeliveryReport({ row, task, props, close, compare }: { row: Pick<Entry, "id" | "project">; task: Task; props: Pick<Props, "link" | "tasks" | "profiles" | "onOpen">; close(): void; compare?: boolean }) {
  const delivery = useRootDelivery(props.link, task, props.tasks, true, true);
  return <RootDeliveryReviewDialog link={props.link} task={task} tasks={props.tasks} profiles={props.profiles}
    workspaceName={row.project} delivery={delivery} initialResultId={row.id} initialCompare={compare} onOpenTask={props.onOpen} onClose={close}/>;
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

function DeliveryImage({alt,src}:{alt:string;src:string}) {
  const FileLink=useContext(MarkdownFileLinks);
  if (!FileLink || /^data:/i.test(src)) return <InlineImage src={src} alt={alt}/>;
  return <FileLink kind="image" target={src} fallback={<span className="side-note">{alt || "交付图片"}暂时无法显示，请从交付详情核对原图。</span>}>{alt}</FileLink>;
}

type Pictures = {alt:string;src:string}[];
type PictureRead = { request?: Promise<Pictures>; readers: Set<(request:Promise<Pictures>)=>void> };
type PictureScope = { kind:Props["kind"]; id:string; pictures:Map<string,PictureRead> };

function DeliveryImages({row,link,scope,identity}:{row:Entry;link:HostLink;scope:PictureScope;identity:string}) {
  const anchor=useRef<HTMLDivElement>(null);
  const [images,setImages]=useState<Pictures>();
  useEffect(()=>{
    const el=anchor.current!;
    // A card can push its progress reply below the restored scroll position as its preview loads.
    // Whichever is visible first serves both, but only for this contact, chat and version.
    const read:PictureRead=scope.pictures.get(identity)??{readers:new Set()};
    scope.pictures.set(identity,read);
    let active=true;
    let observer:IntersectionObserver|undefined;
    const receive=(request:Promise<Pictures>)=>{
      observer?.disconnect();
      void request.then(found=>{if(active) setImages(found);});
    };
    read.readers.add(receive);
    if (read.request) receive(read.request);
    else {
      observer=new IntersectionObserver(entries=>{
        if(!active || read.request || !entries.some(entry=>entry.isIntersecting)) return;
        read.request=call(link,"GET /api/responsibility/:kind/:id/deliveries/:resultId/images",{kind:scope.kind,id:scope.id,resultId:row.id}).catch(()=>[]);
        for(const reader of read.readers) reader(read.request);
      },{root:el.closest(".thread, .bot-group-scroll"),rootMargin:"240px 0px"});
      observer.observe(el);
    }
    return ()=>{
      active=false;
      observer?.disconnect();
      read.readers.delete(receive);
      if(!read.readers.size) scope.pictures.delete(identity);
    };
  },[link,scope,identity,row.id]);
  const ws=row.workspaceId??null;
  return <div ref={anchor} className="dc-images">
    {!images ? <span className="side-note">正在读取交付图片…</span> : !images.length ? <span className="side-note">暂时无法读取这版图片，请查看交付详情。</span> :
    <FileLinks link={link} workspaceId={ws} sessionId={row.sessionId} cwd={row.botDelivery?.archiveDirectory??row.cwd}
      onPreview={target=>viewFile(target,ws,row.sessionId)} onError={showError}>
      {images.map(({alt,src},index)=><DeliveryImage key={index} src={src} alt={alt}/>)}
    </FileLinks>}
  </div>;
}

function ProgressDelivery({row,link,kind,images,open,readId}:{
  row:Entry; link:HostLink; kind:Props["kind"]; images:ReactNode; open(row:Entry):void; readId?:string;
}) {
  const seen = useDeliverySeen(readId);
  const old=superseded(row);
  const ws=row.workspaceId??null;
  return <section ref={seen} className="dc-progress" data-testid="progress-delivery" data-result-id={row.id}>
    {kind==="group" && <strong>{row.title}</strong>}
    <div className="dc-progress-facts">
      <span>{old ? "历史交付" : "上次交付"} · 第 {row.version} 版</span>
      <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString("zh-CN",{dateStyle:"medium",timeStyle:"short",hour12:false})}</time>
      <span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span>
      <button type="button" aria-haspopup="dialog" className="link-btn" onClick={()=>open(row)}>{old ? "查看历史交付" : "查看交付"}<ChevronRight size={14} aria-hidden="true"/></button>
    </div>
    {old ? <span className="side-note">{row.latest ? "还没有新版交付，原版内容可在历史记录中查看。" : "已有新版交付，这条回复对应当时的版本。"}</span> : <>
      {row.summary && row.summary!==row.title && <FileLinks link={link} workspaceId={ws} sessionId={row.sessionId} cwd={row.botDelivery?.archiveDirectory??row.cwd}
        onPreview={target=>viewFile(target,ws,row.sessionId)} onError={showError}><Markdown source={row.summary}/></FileLinks>}
      {images || <span className="side-note">这版没有附预览图，可查看交付详情。</span>}
    </>}
  </section>;
}

function DeliveryCard({ row, link, kind, images, open, reload, hidden, profiles, locateRef, readId }: {
  images: ReactNode;
  readId?: string;
  locateRef?: RefCallback<HTMLElement>;
  profiles: readonly ModelProfile[];
  row: Entry; link: HostLink; kind: Props["kind"]; open(row: Entry, compare?: boolean): void; reload(): void; hidden: boolean;
}) {
  const view = () => open(row);
  const seen = useDeliverySeen(readId, locateRef);
  const old=superseded(row);
  const compare = row.latest && row.version > 1 && <button type="button" className="dc-compare" onClick={() => open(row,true)}><GitCompareArrows size={15} aria-hidden="true"/>版本对照</button>;
  if (history(row)) return <button ref={locateRef} className="dc-history" type="button" data-testid="delivery-chat-history" data-result-id={row.id} onClick={view}>
    <History size={14}/><span>{row.title}</span>第 {row.version} 版 · {status(row)}<b>查看历史</b></button>;
  if (kind !== "group") return <article ref={seen} className="dc-compact" data-testid="delivery-chat-card" data-result-id={row.id} data-pending={needsReview(row)}>
    <div className="dc-byline"><ClipboardCheck size={16} aria-hidden="true"/><span>{row.project}</span><span>第 {row.version} 版</span>
      <span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span></div>
    <button type="button" className="dc-open" aria-haspopup="dialog" onClick={view}>
      <span className="dc-info">
        <strong title={row.title}>{row.title}</strong>
        {!old && row.summary && row.summary !== row.title && <span className="dc-excerpt">{row.summary.replace(/\[([^\]]+)\]\([^)]+\)/g,"$1").replace(/\*\*|`/g,"")}</span>}
      </span>
    </button>
    {images}
    <div className="dc-facts"><Author row={row}/><time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString("zh-CN")}>{new Date(row.createdAt).toLocaleTimeString("zh-CN", { hour:"2-digit", minute:"2-digit", hour12:false })}</time>
      <span className="dc-check" data-complete={!!row.total && row.verified === row.total}>
        {!!row.total && row.verified === row.total && <CheckCircle2 size={14}/>}{row.total ? `已验证 ${row.verified} / ${row.total} 项` : "未列出检查项"}
      </span>
    </div>
    <div className="dc-card-footer">{compare}<button type="button" aria-haspopup="dialog" className="btn-primary small dc-view" onClick={view}>{row.supplement ? "补验本版交付" : "查看交付"}<ChevronRight size={15} aria-hidden="true"/></button></div>
  </article>;
  const ws = row.workspaceId ?? null;
  return <article ref={seen} className="delivery-chat-card" data-testid="delivery-chat-card" data-result-id={row.id} data-pending={needsReview(row)}>
    <header><ClipboardCheck size={16}/><strong>{kind === "group" ? "群内交付" : "任务交付"}</strong>
      <span>第 {row.version} 版</span><Author row={row}/><span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span></header>
    <div className="dc-body"><strong>{row.title}</strong>
      {old ? <span className="side-note">本版内容和附件可从交付详情查看。</span> : <>
        <FileLinks link={link} workspaceId={ws} sessionId={row.sessionId} cwd={row.botDelivery?.archiveDirectory ?? row.cwd}
          onPreview={target => viewFile(target, ws, row.sessionId)} onError={text => showToast({ text })}>
          <Markdown source={row.summary}/>
        </FileLinks>
        {images}
        <CardAttachments row={row} link={link}/>
      </>}
    </div>
    <footer><span className="dc-check" data-complete={!!row.total && row.verified === row.total}>
      {!!row.total && row.verified === row.total && <CheckCircle2 size={14}/>}
      {row.total ? "已验证 " + row.verified + " / " + row.total + " 项" : "未列出检查项"}</span>
      {compare}
      {row.pendingReview && !old ? <RootDeliveryNotice link={link} resultId={row.id} taskId={row.taskId} profiles={profiles} version={row.version}
        onChanged={reload} hidden={hidden} onOpenModal={view}/> :
        <button className={row.supplement ? "btn-primary small" : "btn-ghost small"} type="button" onClick={view}>{row.supplement ? "补验本版交付" : "查看交付"}</button>}
    </footer>
    {kind === "group" && <small>{needsReview(row) ? "仅你可见 · 验收意见发回原任务" : "仅你可见"}</small>}
  </article>;
}

export function useDeliveryTimeline(props: Props) {
  const { link, kind, id, disabled, sessionId, home, tasks } = props;
  const botChat = useContext(BotChatActions);
  const [jump, setJump] = useState(() => props.initialDeliveryId ? { resultId: props.initialDeliveryId, sessionId } : undefined);
  const scope = useMemo<PictureScope>(() => ({ kind, id, pictures:new Map() }), [kind, id, link, disabled, sessionId, home]);
  const [selected, select] = useState<{ scope: typeof scope; result?: string; compare?: boolean }>();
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
  const open = useCallback((r: Entry, compare = false) => select({ scope, result: r.id, compare }), [scope]);
  const close = () => { select(undefined); reload(); };
  const locate = (row: Entry) => {
    const { target, here } = deliveryLocation(row, props);
    if (!here) {
      if (kind === "bot" && botChat) {
        if (botChat.openDelivery(row.id, target)) select(undefined);
        else showError(unavailable);
        return;
      }
      if (!target || !props.onSelectSession?.(target)) return showError(unavailable);
    }
    select(undefined);
    setJump({ resultId: row.id, sessionId: here ? sessionId : target });
  };
  // Wait for the exact card to mount, including after paging. Let the dialog restore focus first.
  const locateRef = useCallback<RefCallback<HTMLElement>>(el => {
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      scrollToBox(el, () => el.getBoundingClientRect());
      flash(el);
      setJump(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const revealId = jump && jump.sessionId === sessionId && props.historyReady !== false && !props.historyError ? jump.resultId : undefined;
  const cards = useMemo<TranscriptDeliveryCard[]>(() => rows.flatMap(row => {
    const { here, turnItemId } = deliveryLocation(row, props);
    if (!here) return [];
    const reveal = row.id === revealId;
    const current=!superseded(row);
    const readId = current && row.state === "delivered" && !active && !props.reviewing ? row.id : undefined;
    const identity=row.hasImages && current && JSON.stringify([row.id,row.taskId,row.workspaceId,row.sessionId,row.contactSessionId,row.version,row.cwd,row.botDelivery?.archiveDirectory]);
    const images=identity && <DeliveryImages key={identity} identity={identity} row={row} link={link} scope={scope}/>;
    return [{ id: row.id, at: row.createdAt, turnItemId, reveal,
      ...(kind!=="task" && row.workspaceId ? {
        progress:{taskId:row.taskId,workspaceId:row.workspaceId,version:row.version,createdAt:row.createdAt,closedReview:current && row.pendingReview ? undefined : status(row),
          content:<ProgressDelivery key={row.id} row={row} link={link} kind={kind} images={images} open={open} readId={readId}/>},
      } : {}),
      ...(current && row.pendingReview && !active && !props.reviewing && kind!=="task" ? {
        returnDraft:(text:string,attachments?:string[])=><ConversationReturn key={row.id} link={link} taskId={row.taskId} resultId={row.id}
          version={row.version} profiles={props.profiles} text={text} attachments={attachments} onChanged={reload}/>,
      } : {}),
      content: <DeliveryCard key={row.id} row={row} profiles={props.profiles} link={link} kind={kind} images={images} open={open} reload={reload} readId={readId}
        locateRef={reveal ? locateRef : undefined} hidden={!!active || !!props.reviewing}/> }];
  }), [rows, scope, kind, id, sessionId, home, link, open, reload, active, props.reviewing, props.profiles, revealId, locateRef]);
  useEffect(() => {
    if (!jump) return;
    if (jump.sessionId !== sessionId || disabled) return setJump(undefined);
    if (props.historyError || data?.scope === scope && !cards.some(card => card.id === jump.resultId)) {
      setJump(undefined);
      showError(unavailable);
    }
  }, [jump, sessionId, disabled, props.historyError, data, scope, cards]);
  const current = rows.filter(r => r.latest).reverse().sort((a,b) => Number(needsReview(b)) - Number(needsReview(a)));
  const pending = current.filter(needsReview);
  const seen = useSeenDeliveries();
  const unread = current.filter(row => !history(row) && !seen.has(row.id));
  const indicator = !current.length ? "empty" : current.some(r => r.withdrawn || r.state === "returned" && !r.chatRevision || r.supplement) ? "error" :
    pending.length ? "pending" : unread.length ? "new" : "seen";
  const picked = rows.find(r => r.id === active?.result);
  const task = picked && tasks.find(t => t.id === picked.taskId && !t.archivedAt && !t.remote);
  const single = kind === "task" && current.length === 1 ? current[0] : undefined;
  const enabled = kind !== "task" || !!rows.length || tasks.some(t => t.id === id && !!t.finalDelivery);
  const label = pending.length ? single ? single.supplement ? "等待补验" : "待验收 · 第 " + single.version + " 版" : "待验收 " + pending.length :
    current.some(r => r.checking) ? "核对交付中" : single && single.state === "returned" ? status(single) :
    kind === "task" && !rows.length ? "尚未提交" : "交付记录";
  const description = label + " · " + current.length + " 项任务，共 " + rows.length + " 版，" + unread.length + " 项未读";
  const inbox = disabled ? null : failed ? <button type="button" className="link-btn" onClick={reload}>重新读取交付</button> : <>
    {enabled && data?.scope === scope && <button type="button" data-testid="delivery-inbox-trigger" className="delivery-trigger" data-pending={!!pending.length}
      data-tone={indicator} title={description} aria-label={description} aria-haspopup="dialog" onClick={() => single ? open(single) : select({ scope })}>
      <ClipboardCheck size={14} aria-hidden="true"/><span>{label}</span>{kind !== "group" && !!current.length && label === "交付记录" && <b>（{current.length}）</b>}{!!unread.length && <i aria-label={unread.length + " 项未读"}/>}{!single && <ChevronDown size={12}/>}
    </button>}
    {active && (picked && task ? <DeliveryReport key={picked.id} row={picked} task={task} props={props} close={close} compare={active.compare}/> :
      <Modal portal label="交付记录" movable={kind !== "group"} className={kind === "group" ? "delivery-inbox group-sheet" : "delivery-inbox"} backdropClassName={kind === "group" ? "group-sheet-layer" : ""} testId="delivery-inbox-dialog" onClose={close}>
        <header><Inbox size={18} aria-hidden="true"/><strong>交付记录</strong><span>{pending.length ? pending.length + " 项待验收" : unread.length ? unread.length + " 项未读" : "共 " + rows.length + " 版"}</span>
          <button type="button" className="btn-ghost small" aria-label="关闭交付记录" onClick={close}><X size={16}/></button></header>
        {kind === "group" && <p className="side-note">{pending.length ? "仅你可见，验收意见发回原任务。" : "仅你可见。"}</p>}
        {active.result && <p role="alert">这份交付的入口或任务已变化，请回原任务核对。</p>}
        {!active.result && !current.length && <p className="side-note">尚未提交交付。提交后可以在此查看各版成果和反馈。</p>}
        {!!current.length && <DeliveryList rows={current} unread={unread} open={open} locate={locate}/>}
      </Modal>)}
  </>;
  const groupReports = kind === "group" ? new Map(current.filter(r=>!history(r)).map(r=>[r.taskId, {
    pending: needsReview(r), accepted: r.state === "accepted", delivered: r.state === "delivered", status:status(r), summary: r.summary, version: r.version, open: () => open(r),
  }])) : undefined;
  return { cards, inbox, rows, groupReports, available: !!rows.length, pendingCount: pending.length,
    acceptedCount: current.filter(r => r.state === "accepted" && !history(r)).length };
}

function DeliveryList({ rows, unread, open, locate }: { rows: Entry[]; unread: Entry[]; open(row: Entry): void; locate(row: Entry): void }) {
  const [text, search] = useState("");
  const [filter, choose] = useState("全部");
  const query = text.trim().toLocaleLowerCase();
  const matches = rows.filter(row => (filter === "全部" || (filter === "待验收" ? needsReview(row) : unread.includes(row))) &&
    [row.title,row.project,row.bot?.name].some(value => value?.toLocaleLowerCase().includes(query)));
  return <>
    <label className="dc-search"><Search size={16} aria-hidden="true"/><input type="search" aria-label="搜索交付" placeholder="搜索任务、项目或提交人" value={text} onChange={e => search(e.target.value)}/></label>
    <div className="dc-filters" role="group" aria-label="筛选交付">{["全部","待验收","未读"].map(label =>
      <button key={label} type="button" aria-pressed={filter === label} onClick={() => choose(label)}>{label}</button>)}<span role="status">{matches.length} 项</span></div>
    <div className="dc-list">
        {!matches.length && <p className="side-note">没有符合条件的交付。</p>}
        {matches.map(row => <div key={row.id} className="dc-row">
          <button type="button" className="dc-item" data-testid="delivery-inbox-item" onClick={() => open(row)}>
            <span><small>{row.project} · 第 {row.version} 版 <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString("zh-CN")}</time></small>
              <strong>{unread.includes(row) && "● "}{row.title}</strong>
              <small><Author row={row}/>{row.total > 0 && `已验证 ${row.verified} / ${row.total} 项`}</small></span>
            <span className="root-delivery-pill" data-tone={tone(row)}>{status(row)}</span>
          </button>
          <button type="button" className="dc-locate" data-testid="delivery-inbox-locate" title="在聊天中定位交付卡"
            aria-label={"在聊天中定位交付卡 · " + row.title + " · 第 " + row.version + " 版"} onClick={() => locate(row)}>
            <ArrowUpRight size={16} aria-hidden="true"/>
          </button>
        </div>)}
    </div>
    <div className="dc-list-hint">点击标题查看交付，点击右侧箭头回到聊天。</div>
  </>;
}
