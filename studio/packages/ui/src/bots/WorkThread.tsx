import { ownsBotWork } from "@amo-studio/protocol";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowUpRight, Bell, BriefcaseBusiness, ChevronDown, CircleAlert, CircleCheck, CircleDashed, CirclePause, CirclePlay, CircleStop, Clock3, FolderClosed, ListTree } from "lucide-react";
import type { BotWorkBrief, BotWorkCard, BotWorkProject, Topic, Workspace, Session, SessionItem, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { showToast } from "../lib/toast.js";
import { attachable, attachmentUrl, uploadAttachment } from "../lib/attachments.js";
import { finished, personal, progressOf, roleText, runningTime, stepText, watching } from "./workDisplay.js";

import { Markdown } from "../lib/markdown.js";
import { OperationReceipt } from "./OperationReceipt.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { matchesDelivery, progressDelivery, type TranscriptDeliveryCard } from "../chat/deliveryTimeline.js";

type Details = {
  cards: readonly BotWorkCard[]; sessionId?: string; botId: string; tasks: readonly Task[];
  sessions: readonly Session[]; link: HostLink; enabled: boolean;
  open(id: string): void; show(id: string): void;
  report?(): ReactNode;
  projects?: BotWorkProject[]; topics: readonly Topic[]; workspaces: readonly Workspace[]; defaultProject?: string | null; reload(): void; start(mode: "find"): void;
};
export const WorkThread = createContext<Details | null>(null);
export const PresentedDeliveries = createContext<ReadonlySet<string>>(new Set());
export const AttachedRequests = createContext<ReadonlyMap<string, ReactNode[]>>(new Map());
const ActiveRequests = createContext<ReadonlyMap<string, number>>(new Map());
const VisibleDeliveries = createContext<readonly Pick<TranscriptDeliveryCard,"id"|"progress"|"returnDraft">[]>([]);

/** Match the exact version shown in this conversation. A transfer or a failed load keeps the old navigation available. */
export function BotDeliveryScope({ cards, children }: { cards?: readonly Pick<TranscriptDeliveryCard,"id"|"requestFor"|"pending"|"returnDraft"|"progress">[]; children: ReactNode }) {
  const work = useContext(WorkThread);
  const presented = useMemo(() => new Set(cards?.map(card => card.id)), [cards]);
  const requests = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cards ?? []) if (c.requestFor && c.pending) counts.set(c.requestFor, (counts.get(c.requestFor) ?? 0) + 1);
    return counts;
  }, [cards]);
  if (!work) return children;
  return <PresentedDeliveries.Provider value={presented}><ActiveRequests.Provider value={requests}><VisibleDeliveries.Provider value={cards ?? []}>
    {work.report?.()}
    {children}
  </VisibleDeliveries.Provider></ActiveRequests.Provider></PresentedDeliveries.Provider>;
}

export function RunClock({ card }: { card: BotWorkBrief }) {
  const [now, setNow] = useState(Date.now);
  const live = card.activity === "running" && !!card.runningSince && ownsBotWork(card);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, [live, card.runningSince]);
  const time = runningTime(card, now);
  return time ? <time dateTime={card.runningSince}>{time}</time> : null;
}

export function WorkProgress({ card }: { card: BotWorkBrief }) {
  const p = progressOf(card);
  return p ? <span className="employee-meter" title={p.label === "本轮步骤" ? "仅表示当前执行会话的计划进度，不代表任务验收" : undefined}>
    <progress aria-label={p.label} value={p.done} max={p.total} /><span>{p.label} {p.done}/{p.total}</span>
  </span> : null;
}

export function WorkControls({ card, details, inChat }: { card: BotWorkCard; details: Details; inChat?: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { link, tasks, sessions, botId } = details;
  const task = tasks.find(t => t.id === card.taskId);
  const session = sessions.find(s => s.id === card.executionSessionId && s.taskId === card.taskId && !s.holderRetired && !s.archivedAt);
  const lead = task?.botLead?.kind === "appointed" && task.botLead.term.state === "active" ? task.botLead.term : undefined;
  const control = lead?.botId === botId && card.roles.includes("lead") ? lead : undefined;
  const direct = session && task?.commissionedWork && !task.managerTaskId && !task.holderSwitch && task.holderBot?.id === botId &&
    ["running", "idle", "error", "returned"].includes(card.activity) && !personal(card) ? session : undefined;
  const target = direct?.id ?? control?.termId;
  useEffect(() => { setConfirming(false); setError(""); }, [target, control?.runState, card.runningSince]);
  if (!details.enabled || !task || task.archivedAt || finished(card) || !target) return null;
  const stopTree=!!(control && card.checkout && !task.managerTaskId && control.runState!=="paused");
  if (control ? !stopTree && card.activity === "idle" : direct?.status !== "running") return null;
  const label = stopTree ? "停止全部" : control ? control.runState === "paused" ? "恢复主控" : "暂停主控" : "停止执行";
  async function send() {
    if (busy || !confirming && !quickStop) return;
    setBusy(true); setError("");
    try {
      if (control && stopTree) {
        const result=await call(link,"POST /api/tasks/:id/bot-lead/stop-tree",{id:card.taskId},{
          expectedTerm:{termId:control.termId,generation:control.generation},
        });
        const titles=result.remaining.map(id=>tasks.find(t=>t.id===id)?.title??id);
        showToast({text:`已暂停 ${result.paused.length} 项，保留已有改动。${titles.length ? "尚未确认停止的任务有 "+titles.join("、") : ""}`,error:!!titles.length});
      } else if (control) {
        await call(link, "POST /api/tasks/:id/bot-lead/control", { id: card.taskId }, {
          action: control.runState === "paused" ? "resume" : "pause", operationId: crypto.randomUUID(),
          expectedTerm: { termId: control.termId, generation: control.generation },
        });
      } else if (direct) {
        const fresh = await call(link, "GET /api/bots/:id/work", { id: botId });
        const current = fresh.cards.find(c => c.taskId === card.taskId);
        if (!current || current.executionSessionId !== direct.id || current.activity !== card.activity ||
            current.runningSince !== card.runningSince) throw new Error("执行状态已变化，请重新核对原任务。");
        await call(link, "POST /api/sessions/:id/interrupt", { id: direct.id });
      }
      setConfirming(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const quickStop=!!(inChat && card.checkout && (direct || stopTree));
  const Icon = control && !stopTree ? control.runState === "paused" ? CirclePlay : CirclePause : CircleStop;
  return <div className="employee-controls" data-confirming={confirming || undefined} data-stop={!!direct || undefined}>
    {!confirming ? <button type="button" className="link-btn" disabled={busy}
      title={stopTree ? "停止这项工作及其下辖任务，保留已有改动" : undefined}
      onClick={() => quickStop ? void send() : setConfirming(true)}>{inChat && <Icon aria-hidden="true" size={14}/>}{busy ? "正在处理…" : label}</button> : <>
      <span>{control ? `确认${label}？` : `会话「${direct?.title || card.title}」将停止当前回合，保留任务和已有改动。已发生的外部操作需要另行处理。`}</span>
      <button type="button" className="link-btn" disabled={busy} onClick={() => void send()}>确认</button>
      <button type="button" className="link-btn" disabled={busy} onClick={() => { setConfirming(false); setError(""); }}>取消</button>
    </>}
    {error && <span className="form-error" role="alert">{error}</span>}
  </div>;
}

/** The commission's own state text, when it has not reached a session yet; undefined once the card's normal status applies. */
export function commissionText(card: BotWorkCard) {
  if (!card.commission || card.commission.state === "delivered") return;
  if (card.commission.startingUntil) return "正在启动";
  switch (card.commission.state) {
    case "failed": return "启动失败";
    case "carded": return "已建卡 · 未启动";
    case "started": return "已启动 · 等待送达";
    case "unknown": return "状态待核对";
  }
}

/** Safe retry on the original card: the Host verifies the task, scope, attachments and sessions before sending again. */
export function CommissionRetry({ card, details }: { card: BotWorkCard; details: Details }) {
  const { link, botId } = details;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!card.commission || card.commission.startingUntil || card.commission.missingOriginal || card.commission.state === "delivered" || finished(card)) return null;
  const checkOnly = card.commission.state === "unknown";
  const retry = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const receipt = await call(link, "POST /api/bots/:id/work/retry", { id: botId }, { taskId: card.taskId, checkOnly });
      showToast({ text: receipt.status ?? (receipt.state === "delivered" ? "已在原卡重新启动。" : "重试已提交。"), error: receipt.state === "unknown" });
      details.reload();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  return <span className="commission-retry">
    <button type="button" className="link-btn" disabled={busy} title={checkOnly ? "仅核对，不补发" : card.commission.error ?? "在核对原任务、权限和附件后，重新启动并送达首条要求"} onClick={() => void retry()}>{checkOnly ? "核对送达情况" : "重试启动"}</button>
    {error && <span className="form-error" role="alert">{error}</span>}
  </span>;
}

export function OriginalWork({ details, card, inChat }: { details: Details; card: BotWorkCard; inChat?: boolean }) {
  const [original, setOriginal] = useState<{ text: string; attachments: string[]; missingImages?: number[] }>();
  const [replacement, setReplacement] = useState<Record<number, string>>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  if (!card.commission || card.commission.missingOriginal) return null;
  async function load() {
    setError("");
    if (original) { setOriginal(undefined); setReplacement({}); return; }
    setLoading(true);
    try { setOriginal(await call(details.link, "GET /api/bots/:id/work/:taskId/original", { id: details.botId, taskId: card.taskId })); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }
  async function supply(index: number, file: File) {
    setLoading(true); setError("");
    try {
      if (!attachable(file)) throw new Error("请选择大小合适的 PNG、JPEG、GIF 或 WebP 图片。");
      const image = await uploadAttachment(details.link, file);
      setReplacement(prev => ({ ...prev, [index]: image.id }));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }
  async function confirmImages(expected: string[]) {
    setLoading(true); setError("");
    try {
      const result = await call(details.link, "POST /api/bots/:id/work/retry", { id: details.botId },
        { taskId: card.taskId, expected, replacements: expected.map((id, i) => replacement[i] ?? id) });
      showToast({ text: result.status ?? "已核对原卡" });
      setOriginal(undefined); setReplacement({});
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); details.reload(); }
  }
  const canRepair = original?.missingImages?.length && !finished(card) && card.commission.state !== "unknown" && card.commission.state !== "delivered";
  return <div className="commission-original">
    <button type="button" className="link-btn" aria-expanded={!!original} disabled={loading} onClick={() => void load()}>{loading ? "读取中…" : original ? "收起原委托" : "查看原委托"}{inChat && <ChevronDown size={14} aria-hidden="true"/>}</button>
    {error && <span role="alert">{error}</span>}
    {original && <div>{original.text}{original.attachments.map((id, i) => <div key={i}>
      {original.missingImages?.includes(i) && <label>图 {i + 1} 已失效{canRepair && <input type="file" disabled={loading} accept="image/png,image/jpeg,image/gif,image/webp"
        onChange={e => { const file = e.target.files?.[0]; if (file) void supply(i, file); }}/> }</label>}
      {(!original.missingImages?.includes(i) || replacement[i]) && <img src={attachmentUrl(details.link, replacement[i] ?? id)} alt={`委托图片 ${i + 1}`}/>}
    </div>)}
    {canRepair && <button type="button" className="btn-primary small" disabled={loading || original.missingImages?.some(i => !replacement[i])} onClick={() => void confirmImages(original.attachments)}>确认补图并在原卡重试</button>}
    </div>}
  </div>;
}

function WorkStatus({ card, pending }: { card: BotWorkCard; pending?: number }) {
  const reminder = watching(card) && card.follow?.state === "watching";
  const commission = commissionText(card);
  // 标记跟随正在展示的状态。会话可能已开始，但首条要求仍未确认送达。
  const deliveryTone = card.commission?.startingUntil ? "pending" : card.commission?.state === "failed" ? "error" : "waiting";
  const tone = pending ? "waiting" : reminder ? "reminder" : commission ? deliveryTone : card.activity;
  const Icon = {
    reminder: Bell, running: CirclePlay, waiting: CircleAlert, review: Clock3, pending: Clock3, paused: CirclePause,
    accepted: CircleCheck, done: CircleCheck, error: CircleAlert, returned: CircleAlert, idle: CircleDashed,
  }[tone];
  return <strong className="turn-work-status" data-tone={tone}><Icon size={14} aria-hidden="true"/>
    {pending ? pending + " 项等你处理" : reminder ? "已设提醒" : commission ?? card.status}
  </strong>;
}

function WorkerAnswer({card,details}:{card:BotWorkCard;details:Details}) {
  const answer=card.conversationReply!;
  return <FileLinks link={details.link} workspaceId={card.workspaceId} sessionId={answer.sessionId} cwd={answer.cwd}
    onPreview={target=>viewFile(target,card.workspaceId,answer.sessionId)} onError={text=>showToast({text,error:true})}>
    <Markdown source={answer.text}/>
  </FileLinks>;
}

export function BotConversationReply({item}:{item:Extract<SessionItem,{type:"notice"}>}) {
  const work=useContext(WorkThread);
  const deliveries=useContext(VisibleDeliveries);
  const reply=item.botConversation;
  if (!work || !reply || work.botId!==reply.botId || work.sessionId!==item.sessionId) return null;
  const card=reply.kind!=="clarify" && reply.kind!=="answer" && work.cards.find(c=>c.taskId===reply.taskId && c.sourceSessionId===item.sessionId && c.workspaceId===reply.workspaceId);
  const revision=card && reply.kind==="revision" ? deliveries.find(d=>d.id===reply.resultId && d.progress?.taskId===card.taskId && d.progress.workspaceId===card.workspaceId) : undefined;
  const change=reply.kind==="append" && reply.returned;
  const label=change ? reply.resultVersion ? `已收到第 ${reply.resultVersion} 版的修改要求` : "已收到修改要求" :
    reply.kind==="append" ? "已追加到" : reply.kind==="revision" ? "修改意见" : reply.kind==="progress" && reply.recognized ? "交付反馈" : "最新进展";
  const report=card && reply.kind==="progress" && progressDelivery(deliveries,card,item.createdAt,reply.resultVersion);
  const modelReply=card && (reply.kind==="append" || reply.kind==="progress") && (!reply.resultVersion ||
    deliveries.some(d=>d.progress && matchesDelivery(d.progress,card,item.createdAt,reply.resultVersion))) && reply.reply;
  const detail=card && (card.decision?.question || card.plan?.current || card.replyPreview || card.latestNote?.text);
  return <div className="bot-conversation-reply" data-testid="bot-conversation-reply" data-source-item={item.botSourceItemId}>
    {!item.botSourceItemId && <div className="msg-user-row"><div className="msg-user">{item.message}</div></div>}
    {reply.kind==="answer" ? <>
      <Markdown source={reply.reply}/>
      {reply.operation && <OperationReceipt key={reply.operation.id} link={work.link} sessionId={item.sessionId} workspaceId={reply.workspaceId} operation={reply.operation}/>}
    </> : reply.kind==="clarify" ? <p>{reply.question}</p> : card ? <>
      <div>{label} <button type="button" className="link-btn" onClick={()=>work.open(card.taskId)}>{card.title}</button>
        {!change && reply.kind!=="revision" && !(reply.kind==="progress" && reply.recognized) && <WorkStatus card={card}/>}</div>
      {modelReply && <Markdown source={modelReply}/>}
      {reply.kind==="revision" && (!revision?.progress ? <p>暂时看不到对应的交付版本，请从原任务核对。</p> :
        revision.progress.closedReview ? <p>第 {revision.progress.version} 版 · {revision.progress.closedReview}。这条意见只对应当时的版本。</p> :
        card.evidence?.id!==reply.resultId ? <p>当前交付已变化，请从原任务核对。</p> :
        revision.returnDraft?.(reply.requirement??item.message,reply.attachments))}
      {reply.kind==="progress" && reply.recognized && !modelReply && <p>暂时看不到对应的交付版本，请从原任务核对。</p>}
      {reply.kind==="progress" && !reply.recognized && <>
        <WorkProgress card={card}/>
        {report}
        {!report && !reply.reply && (card.conversationReply ? <WorkerAnswer card={card} details={work}/> : detail && <p>{detail}</p>)}
      </>}
    </> : <p>暂时看不到原任务，请核对工作范围。</p>}
  </div>;
}

export function TurnWork({ inputs }: { inputs: readonly SessionItem[] }) {
  const details = useContext(WorkThread);
  const presented = useContext(PresentedDeliveries);
  const requests = useContext(ActiveRequests);
  const attached = useContext(AttachedRequests);
  if (!details) return null;
  const sources = new Set(inputs.filter(item => (item.type === "user" || item.id.startsWith("bot-assignment:")) && item.sessionId === details.sessionId).map(item => item.id));
  const cards = details.cards.filter(c => c.sourceSessionId === details.sessionId && c.sourceItemId && sources.has(c.sourceItemId) ||
    c.follow?.sessionId === details.sessionId && c.follow?.sourceItemId && sources.has(c.follow.sourceItemId) && c.follow.state !== "stopped");
  return <>{cards.map(card => {
    const source = inputs.find(item => item.id === card.sourceItemId);
    const pending = requests.get(card.taskId);
    const inline = source && attached.get(card.taskId);
    const compact = !!card.evidence && presented.has(card.evidence.id) && !card.decision && !pending && card.activity !== "running";
    const note = compact ? undefined : card.decision?.question ?? (card.evidence ? undefined : card.replyPreview) ?? card.latestNote?.text;
    const body = <>
      <div className="turn-work-info">
        <small><span><FolderClosed size={14} aria-hidden="true"/>{card.project}</span>
          <span>{card.roles.includes("lead") ? "负责带队" : card.roles.includes("execute") ? "负责执行" : roleText(card) || "提醒"}</span>
          {card.checkout && <span>{card.checkout==="isolated" ? "独立工作树" : "原项目目录"}</span>}
          <RunClock card={card} />
        </small>
        <OriginalWork inChat card={card} details={details} />
      </div>
      {card.prerequisite && <p>前置交付 · <button type="button" className="link-btn" onClick={()=>details.open(card.prerequisite!.taskId)}>{card.prerequisite.title}</button>
        {!card.prerequisite.current && " · 验收依据已变化"}</p>}
      {source?.type==="notice" && source.latestAddition && <p className="turn-work-request"><b>最新追加　</b>{source.latestAddition}</p>}
      {ownsBotWork(card) && card.activity === "running" && card.plan?.current && <p>正在做「{card.plan.current}」</p>}
      {!card.progress && <WorkProgress card={card} />}
      {!pending && !compact && (card.conversationReply ? <WorkerAnswer card={card} details={details}/> : note && <Markdown source={note}/>)}
      {!finished(card) && !card.plan?.current && card.checklist?.next && <p>{stepText(card)}</p>}
      <div className="employee-actions">
        <button type="button" className="link-btn turn-work-open" onClick={() => details.open(card.taskId)}>{!compact && personal(card) && !inline ? card.status === "等你验收" ? "去验收" : "去处理" : "查看任务"}<ArrowUpRight size={15} aria-hidden="true"/></button>
        <button type="button" className="link-btn" onClick={() => details.show(card.taskId)}><ListTree size={15} aria-hidden="true"/>工作详情</button>
        <CommissionRetry card={card} details={details} />
        <WorkControls inChat card={card} details={details} />
      </div>
    </>;
    return <article key={card.taskId} className="turn-work-card" data-activity={card.activity} aria-label={`工作卡 · ${card.title}`}>
      {compact ? <details className="bot-delivery-original">
        <summary>原任务 · {card.title}</summary>
        {body}
      </details> : <><header><BriefcaseBusiness size={18} aria-hidden="true"/><b>{card.title}</b><WorkStatus card={card} pending={pending}/></header>{body}</>}
      {inline}
    </article>;
  })}</>;
}
