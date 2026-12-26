import { useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bell, BriefcaseBusiness, Check, ChevronDown, CornerDownRight, Search, X } from "lucide-react";
import { CHECK_MODES, CHECK_TRIGGERS, BOT_FOLLOW_WHEN, ownsBotWork, botItemClosed, type BotFollow, type BotFollowWhen, type BotItem,
  type BotLeadOperationReceipt, type BotWorkBoard, type BotWorkCard, type StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";
import { LeadAppointment, type LeadDirectory } from "./LeadAppointment.js";
import { CurrentAcceptance } from "./LeadConversation.js";
import "./botWork.css";
import { BotAvatar } from "./BotAvatar.js";
import { WorkThread, RunClock, WorkControls, WorkProgress, CommissionRetry, OriginalWork, commissionText } from "./WorkThread.js";
import { finished as closed, personal, problem, roleText, stepText, unreadReport as unread, workGroup, workSections } from "./workDisplay.js";
import { Outcomes } from "./Outcomes.js";
import { useCheckSummary, WorkChecks } from "./WorkChecks.js";
import { useAutomationAccess } from "./automationAccess.js";
import { saveWatch, useWatches } from "./localWatches.js";
import { watchKey } from "./watchActivity.js";
export { workGroup } from "./workDisplay.js";

type Resource = { board?: BotWorkBoard; error?: string };
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

export function useBotWork(link: HostLink, id: string, enabled = true, search?: string, workspaceId?: string, offset = 0) {
  const [resource, , reload] = useLiveResource<Resource>({
    initial: {}, reset: true, reloadDelay: 250,
    load: enabled ? async () => {
      try {
        const board = await call(link, "GET /api/bots/:id/work", { id }, undefined, { ...(search !== undefined ? { search } : {}),
          ...(workspaceId ? { workspaceId } : {}), ...(offset ? { offset: String(offset) } : {}) });
        return { board };
      } catch (err) { return { error: errorText(err) }; }
    } : null,
    reloadOn: (e): boolean => e.type === "bots.changed" || e.type === "bot-lead.changed" || e.type === "workspace.upserted" ||
      e.type === "decision.upserted" || e.type === "checklist.upserted" || e.type === "task.note.added" ||
      ((e.type === "item.appended" || e.type === "item.updated") && (e.item.type === "tool" && e.item.name === "update_plan" ||
        e.item.type === "agent" && !e.item.streaming && e.item.markdown.trimStart().startsWith("```amo-plan"))) ||
      e.type === "workspace.removed" || e.type === "task.upserted" || e.type === "topic.upserted" || e.type === "data.purged" ||
      (e.type === "session.upserted" && !!e.session.taskId && resource.board?.cards.some(c => c.taskId === e.session.taskId) === true),
  }, [link.url, link.token, id, enabled, search, workspaceId, offset]);
  return { ...resource, reload };
}
type Work = ReturnType<typeof useBotWork>;
type Props = { link: HostLink; bot: StudioBot; work: Work; online?: boolean; sessionId?: string; items?: readonly BotItem[]; onOpen(id: string): void };

export function workStatus(board?: BotWorkBoard) {
  if (!board) return "";
  const { running, pending } = board.load;
  const assigned = board.cards.filter(ownsBotWork);
  const reviews = assigned.filter(c => c.status === "等你验收").length;
  const help = assigned.filter(c => personal(c) && c.status !== "等你验收").length;
  const waiting = assigned.filter(c => (c.activity === "waiting" || c.activity === "review") && !personal(c)).length;
  const stopped = assigned.filter(c => c.activity === "idle" || c.activity === "returned" || c.activity === "error").length;
  const updates = board.cards.filter(unread);
  const reminders = updates.filter(c => !c.follow?.delivery).length;
  const reports = updates.filter(c => c.follow?.delivery && c.status !== "等你验收").length;
  return [help && `${help} 项等你处理`, running && `${running} 项执行中`, reviews && `${reviews} 项待验收`, reports && `${reports} 条新汇报`, reminders && `${reminders} 条新提醒`,
    waiting && `${waiting} 项等待`, pending && `${pending} 项待开始`, stopped && `${stopped} 项待继续`].filter(Boolean).join(" · ");
}

export function BotWorkReport({ bot, link, work, sessionId, onOpen, onList }: Props & { onList(id: string): void }) {
  const reports = (work.board?.cards ?? []).filter(c => unread(c) && (sessionId === bot.homeSessionId || sessionId === c.follow?.sessionId))
    .sort((a, b) => (b.follow?.reportedAt ?? "").localeCompare(a.follow?.reportedAt ?? ""));
  const card = reports[0];
  if (!sessionId) return null;
  if (!card?.follow) {
    const active = (work.board?.cards ?? []).filter(c => !closed(c) && (sessionId === bot.homeSessionId ||
      c.sourceSessionId === sessionId || c.follow?.sessionId === sessionId) && ownsBotWork(c))
      .sort((a,b) => Number(personal(b)) - Number(personal(a)) || Number(problem(b)) - Number(problem(a)) || Number(b.activity === "running") - Number(a.activity === "running"));
    const first = active[0];
    if (!first) return null;
    const status = first.status;
    const prompt = first.decision?.question ?? (first.inactiveDays ? `${first.inactiveDays} 天没有更新` : first.plan?.current);
    return <button className="employee-summary" type="button" onClick={() => onList(first.taskId)} title={workStatus(work.board)}>
      <BriefcaseBusiness size={14} /><strong>{status}</strong><span>{first.title}{prompt && ` · ${prompt}`}</span><RunClock card={first}/>
      <small>{active.length > 1 ? `共 ${active.length} 项` : first.checklist ? `已核对 ${first.checklist.completed}/${first.checklist.total}` : "查看进展"}</small><ArrowUpRight size={13} />
    </button>;
  }
  const delivery = card.follow.delivery;
  return <section className="employee-report" aria-label={delivery ? "工作汇报" : "任务提醒"}>
    <Bell size={15} />
    <button type="button" title={card.follow.report} onClick={() => onOpen(card.taskId)}>
      <strong><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={16}/> {bot.name} · {card.title}</strong>
      <span>{card.follow.report}</span>
    </button>
    {card.evidence && <Outcomes link={link} taskId={card.taskId} resultId={card.evidence.id}/>}
    <button className="link-btn" type="button" onClick={() => onList(card.taskId)}>{delivery ? "工作清单" : "查看提醒"}{reports.length > 1 ? ` (${reports.length})` : ""}</button>
    <button type="button" aria-label={delivery ? "标记汇报已读" : "标记提醒已读"} title="标记已读" onClick={() => {
      void call(link, "POST /api/bots/:id/work/:followId/action", { id: bot.id, followId: card.follow!.id }, { action: "seen" })
        .then(work.reload, err => showToast({ error: true, text: errorText(err) }));
    }}><Check size={16} /></button>
  </section>;
}

export function BotWorkList(props: Props & { station?: boolean; directory: LeadDirectory; focus?: { taskId: string } | { mode: "find" } }) {
  const details = useContext(WorkThread);
  const { work, bot, link, sessionId, onOpen, items = [], directory, focus } = props;
  const { checks } = useAutomationAccess(link);
  const summary = useCheckSummary(link, bot.id, checks);
  const pending = summary?.events.filter(e => !e.resolvedAt) ?? [];
  const pendingKeys = new Set(pending.map(e => e.key));
  const recoveredKeys = new Set(summary?.events.filter(e => e.resolvedAt && !pendingKeys.has(e.key)).map(e => e.key));
  const [lead, setLead] = useState<BotWorkCard>();
  const [receipt, setReceipt] = useState<{ cardId: string; receipt: BotLeadOperationReceipt }>();
  const current = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"list" | "find" | "alerts">("list");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [projectId, setProject] = useState("");
  const [section, setSection] = useState("");
  const watches = useWatches().filter(w => w.botId === bot.id);
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const allow = props.online !== false && bot.enabled;
  const projects = work.board?.projects ?? [];
  const found = useBotWork(link, bot.id, mode === "find", search, projectId, offset);
  const results = mode === "find" ? found : work;
  useEffect(() => {
    if (!focus || !work.board) return;
    if ("mode" in focus) navigate(focus.mode);
    else { navigate(work.board?.cards.some(card => card.taskId === focus.taskId && ownsBotWork(card)) ? "list" : "alerts"); setPicked(focus.taskId); }
  }, [focus, !!work.board]);
  useEffect(() => {
    if (picked) current.current?.scrollIntoView({ block: "nearest" });
  }, [picked, mode, !!results.board]);
  useEffect(() => {
    if (mode !== "find" || search === query.trim()) return;
    const t = setTimeout(() => { setSearch(query.trim()); setOffset(0); setPicked(""); }, 240);
    return () => clearTimeout(t);
  }, [query, search, mode]);
  function navigate(next: typeof mode) {
    setError(""); setPicked(""); setMode(next); setOffset(0);
    setProject(""); setSection("");
    setSearch(""); setQuery("");
  }
  async function perform(run: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError("");
    try { await run(); work.reload(); if (mode === "find") found.reload(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); busyRef.current = false; }
  }
  function act(f: Pick<BotFollow, "id">, action: "stop" | "seen") {
    void perform(async () => {
      await call(link, "POST /api/bots/:id/work/:followId/action", { id: bot.id, followId: f.id }, { action });
      setPicked("");
    });
  }
  function follow(card: BotWorkCard, when: BotFollowWhen, itemId: string, after: string) {
    void perform(async () => {
      await call(link, "POST /api/bots/:id/work/follow", { id: bot.id }, { taskId: card.taskId, sessionId, when,
        ...(itemId ? { itemId } : {}), ...(after ? { afterAcceptance: after } : {}) });
      navigate(ownsBotWork(card) ? "list" : "alerts"); setPicked(card.taskId);
    });
  }
  const notices = (work.board?.cards ?? []).filter(card => card.follow && !card.follow.delivery && card.follow.state !== "stopped");
  const activeReminders = notices.filter(c => c.follow?.state === "watching").length + watches.length;
  const rules = summary?.scheduled ?? [];
  const configuredTasks = [...new Map(rules.map(rule => [rule.taskId, rule])).values()];
  const rows = (mode === "alerts" ? notices : results.board?.cards ?? []).filter(card =>
    mode === "find" || (mode === "alerts" || ownsBotWork(card)) && (!projectId || card.workspaceId === projectId));
  const renderCard = (card: BotWorkCard) => {
    const expanded = card.taskId === picked;
    const f = card.follow;
    const item = f?.itemId && items.find(i => i.id === f.itemId);
    const leadTask = card.leadTaskId && directory.tasks.find(t => t.id === card.leadTaskId && t.botLead?.kind === "appointed" && t.botLead.term.state === "active");
    const next = stepText({ ...card, issue: card.decision?.question ?? card.latestNote?.text });
    const shown = mode === "alerts" ? f?.invalid ? "已失效" : f?.state === "watching" ? (f.afterAcceptance ? "已授权续办" : "等待提醒") : "已通知" : commissionText(card) ?? card.status;
    return <div className="employee-card" key={card.taskId} ref={expanded ? current : undefined} data-open={expanded || undefined} data-activity={card.activity}>
      <button type="button" className="employee-row" aria-expanded={expanded} title={card.title}
        onClick={() => { setPicked(expanded ? "" : card.taskId); setError(""); }}>
        <div><b>{unread(card) && <i aria-label={f?.delivery ? "新汇报" : "新提醒"} />}{card.title}</b>
          <small>{[card.project, card.topic, mode === "find" && roleText(card)].filter(Boolean).join(" · ")} {mode === "list" && <RunClock card={card}/>}</small>
          {pending.some(e => e.taskId === card.taskId) && <small>{new Set(pending.filter(e => e.taskId === card.taskId).map(e => e.key)).size} 项需核对</small>}
          {!expanded && mode === "list" && !closed(card) && <>
            <WorkProgress card={card}/>
            {next !== card.status && <small title={next}>{next}</small>}
          </>}
        </div>
        <span>{shown}</span><ChevronDown size={13} />
      </button>
      {expanded && <div className="employee-detail">
        <p>{card.owner && <><BotAvatar botId={card.ownerId} name={card.owner} avatar={directory.bots.find(b => b.id === card.ownerId)?.avatar} size={16}/> {card.owner} 负责 · </>}{relativeTime(card.updatedAt)}更新</p>
        {(card.progress || card.plan && !card.checklist) && <WorkProgress card={card}/>}
        {card.plan?.current && <p>当前步骤 · {card.plan.current}</p>}
        {card.checklist && <div className="employee-checklist">
          <progress aria-label="检查项进度" max={card.checklist.total} value={card.checklist.completed} />
          <span>已核对 {card.checklist.completed}/{card.checklist.total} 项</span>
          {card.checklist.next && <p>下一项 · {card.checklist.next}</p>}
        </div>}
        {card.replyPreview && <p>原任务回复<br/>{card.replyPreview}</p>}
        {card.latestNote && <p>进度记录 · {relativeTime(card.latestNote.createdAt)}<br/>{card.latestNote.text}</p>}
        {card.prerequisite && <p>前置交付 · <button type="button" className="link-btn" onClick={() => onOpen(card.prerequisite!.taskId)}>{card.prerequisite.title}</button>
          {!card.prerequisite.current && <strong> · 验收依据已变化，请复核</strong>}</p>}
        {card.decision && <p><strong>{card.status} · {card.decision.question}</strong></p>}
        {card.evidence && <p><strong>{card.evidence.summary}</strong><br />{card.evidence.verification} <Outcomes link={link} taskId={card.taskId} resultId={card.evidence.id}/></p>}
        {details && <OriginalWork details={details} card={card}/>}
        {card.commission && card.commission.state !== "delivered" && <p><strong>{shown}</strong>
          {card.commission.error && <><br />{card.commission.error}</>}
          {card.commission.imageCount ? <><br />委托图片 · {card.commission.imageCount} 张</> : null}</p>}
        {f?.state === "watching" && !f.delivery && <div className="employee-follow"><Bell size={13} />{f.when === "review" && card.formalReview ? "提交交付时" : BOT_FOLLOW_WHEN[f.when]}通知你{item && ` · ${item.title}`}
          {f.afterAcceptance && <p>通过后独立执行「{f.afterAcceptance}」{bot.preferences?.autonomousWork === false && " · 自主工作已关闭"}</p>}
          <button type="button" className="link-btn" title="不影响原任务" disabled={busy} onClick={() => act(f, "stop")}>{f.afterAcceptance ? "取消续办和提醒" : "取消提醒"}</button></div>}
        {f?.state === "notified" && <div className="employee-follow">{f.reportedAt && relativeTime(f.reportedAt)}{f.invalid ? "已失效" : f.delivery ? "汇报" : "提醒"} · {f.report}
          {f.continuedTaskId && <button className="link-btn" type="button" onClick={() => onOpen(f.continuedTaskId!)}>后续任务</button>}
          {!f.seen && <button className="link-btn" type="button" disabled={busy} onClick={() => act(f, "seen")}>已读</button>}</div>}
        <div className="employee-actions">
          <button type="button" className="link-btn" onClick={() => onOpen(card.taskId)}>{card.decision?.recipient === "person" ? "去回答" : card.evidence ? "查看交付" : "打开原任务"}<ArrowUpRight size={13}/></button>
          {leadTask && <button type="button" className="link-btn" disabled={busy || !allow} onClick={() => setLead(card)}>给主控追加要求</button>}

          {details && mode === "list" && <CommissionRetry card={card} details={details}/>}
          {details && mode === "list" && <WorkControls card={card} details={details}/>}
        </div>
        {checks && !!card.roles.length && !(mode === "alerts" && rules.some(r => r.taskId === card.taskId)) && <details className="employee-refollow">
          <summary>自动工作与检查记录</summary>
          <WorkChecks link={link} botId={bot.id} bot={bot.name} avatar={bot.avatar} taskId={card.taskId} title={card.title} project={card.project} onOpen={onOpen}/>
        </details>}
        {receipt?.cardId === card.taskId && <CurrentAcceptance directory={directory} receipt={receipt.receipt} />}
        {f?.state !== "watching" && !closed(card) && <details className="employee-refollow" open={mode === "find"}>
          <summary>{f?.state === "notified" ? "设置下一次提醒" : "提醒我"}</summary>
          <FollowForm key={card.taskId} items={items} card={card} canResume={bot.preferences?.autonomousWork !== false}
            disabled={busy || !allow} submit={(when, itemId, after) => follow(card, when, itemId, after)} /></details>}
      </div>}
    </div>;
  };
  const loading = !results.board && !results.error;
  return <section className="employee-work" aria-label="机器人工作清单">
    <div className="employee-head">
      <h3><BriefcaseBusiness size={15}/>{mode === "list" ? "工作清单" : mode === "alerts" ? "提醒与自动工作" : "查找原任务"}</h3>
      {mode === "alerts" && checks && <WorkChecks link={link} botId={bot.id} bot={bot.name} avatar={bot.avatar} onOpen={onOpen}/>}
      {mode === "list" ?
        <button className="employee-op" type="button" onClick={() => navigate("find")}><Search size={13}/>找任务</button>
      : <button type="button" className="employee-op" aria-label="返回工作清单" disabled={busy} onClick={() => navigate("list")}><X size={15}/>返回</button>}
    </div>
    {mode === "list" &&
      <button type="button" className="employee-op employee-notices" onClick={() => navigate("alerts")}><Bell size={14}/>提醒与自动工作
        {activeReminders > 0 && ` · ${activeReminders} 项提醒`}
        {notices.some(c => c.follow?.state === "watching" && c.follow.afterAcceptance) && " · 有已授权续办"}
        {!!rules.length && ` · ${rules.length} 条规则`}{rules.some(r => r.mode === "execute") && "（含授权执行）"}
        {pendingKeys.size > 0 && ` · ${pendingKeys.size} 项需处理`}</button>}
    {mode === "alerts" && configuredTasks.map(rule => <div className="employee-local" key={rule.taskId}>
      <div className="employee-local-row">
        <span>{rule.project} · {rule.title}</span>
        <WorkChecks link={link} botId={bot.id} bot={bot.name} avatar={bot.avatar} taskId={rule.taskId} title={rule.title} project={rule.project} onOpen={onOpen}/>
      </div>
      {rules.filter(r => r.taskId === rule.taskId).map(r => <small key={r.trigger}>{CHECK_TRIGGERS[r.trigger]} · {CHECK_MODES[r.mode]}</small>)}
    </div>)}
    {mode === "alerts" && summary?.daily && <small>今日摘要 · 待处理 {pendingKeys.size} · 已恢复或结束 {recoveredKeys.size}</small>}
    {mode === "alerts" && watches.length > 0 && <div className="employee-local" data-testid="bot-local-reminders">
      <strong>本机提醒</strong><p className="employee-note">{bot.enabled ? "只在本机提示，不启动模型。关闭其中一项不会影响其他提醒。" : "机器人已暂停，本机提醒也已暂停。"}</p>
      {watches.map(watch => {
        const topic = watch.kind === "topic";
        const record = topic ? directory.topics.find(t => t.id === watch.id && !t.archivedAt)
          : details?.sessions.find(s => s.id === watch.id && !s.archivedAt && s.runtime !== "remote");
        const label = topic ? "专题" : "会话";
        return <div className="employee-local-row" key={watchKey(watch)}>
          <span>{label} · {record ? record.title || "未命名" : "已不可用"}</span>
          <button type="button" className="link-btn" onClick={() => saveWatch(watch, false)}>关闭{label}提醒</button>
        </div>;
      })}
    </div>}
    {mode === "list" && (section || new Set(rows.map(workGroup)).size > 1) && <select className="field" aria-label="工作状态筛选"
      value={section} onChange={e => { setSection(e.target.value); setPicked(""); }}>
      <option value="">全部状态 · {rows.length}</option>
      {workSections.map(label => {
        const count = rows.filter(c => workGroup(c) === label).length;
        return count || label === section ? <option key={label} value={label}>{label} · {count}</option> : null;
      })}
    </select>}
    {(mode === "find" || projectId || new Set((mode === "alerts" ? notices : work.board?.cards.filter(ownsBotWork) ?? []).map(c => c.workspaceId)).size > 1) && <select className="field" aria-label="工作项目" value={projectId}
      disabled={busy} onChange={e => { setProject(e.target.value); setSection(""); setPicked(""); setOffset(0); }}>
      <option value="">全部可见项目</option>
      {projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
    </select>}
    {mode === "find" && <input className="field" type="search" placeholder="搜索任务、项目、专题或负责人" aria-label="搜索项目和任务" maxLength={200} value={query} onChange={e => setQuery(e.target.value)} />}
    {(error || results.error) && <div className="form-error" role="alert">{error || results.error}{results.error && <button type="button" className="link-btn" onClick={results.reload}>重试</button>}</div>}
      {loading ? <p className="employee-note">正在读取工作…</p> : !results.error && (!rows.length || section && !rows.some(c => workGroup(c) === section)) &&
        <p className="employee-note">{!projects.length ? "当前没有可见项目。请检查设置里的工作范围和项目的可用机器人。" :
          mode === "find" ? "没有匹配的任务。可以换个名称或项目。" : mode === "alerts" ? "暂无任务提醒。" : section || projectId ? "当前筛选下没有任务。" : "暂时没有负责的任务。"}</p>}
      {mode === "alerts" ? rows.map(renderCard) : mode === "find" ? <>
        {rows.map(renderCard)}
        {(offset > 0 || found.board?.nextOffset !== undefined) && <div className="employee-actions">
          <button type="button" className="link-btn" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 40))}>上一页</button>
          <button type="button" className="link-btn" disabled={!found.board?.nextOffset} onClick={() => setOffset(found.board?.nextOffset ?? 0)}>下一页</button>
        </div>}
      </> : workSections.map(label => {
        if (section && label !== section) return null;
        const list = rows.filter(c => workGroup(c) === label);
        return list.length > 0 && <details key={label} className="employee-group" data-section={label} open={!!section || label !== "最近结束" || list.some(c => c.taskId === picked)}>
          <summary>{label}<span>{list.length}</span></summary>
          {list.map(renderCard)}
        </details>;
      })}
      {mode === "alerts" && work.board?.unavailable.map(f => <div key={f.id} className="employee-note">{f.reason}
        <button className="link-btn" type="button" disabled={busy} onClick={() => act(f, "stop")}>移除提醒</button></div>)}
    {lead && <LeadAppointment directory={directory} seed={{ source: { kind: "manual" }, intent: "continue", fixedTarget: true, taskId: lead.leadTaskId }}
      onClose={() => setLead(undefined)} onReceipt={result => { setReceipt({ cardId: lead.taskId, receipt: result }); setLead(undefined); work.reload(); }} />}
  </section>;
}

function FollowForm({ items, card, canResume, disabled, submit }: {
  items: readonly BotItem[]; card: BotWorkCard; canResume: boolean; disabled: boolean; submit(when: BotFollowWhen, itemId: string, after: string): void;
}) {
  const [when, setWhen] = useState<BotFollowWhen>(card.activity === "review" ? card.formalReview ? "accepted" : "done" : "review");
  const form = useRef<HTMLDivElement>(null);
  const permission = useRef<HTMLDetailsElement>(null);
  const [after, setAfter] = useState("");
  const [item, setItem] = useState("");
  const open = items.filter(i => !botItemClosed(i.status) && i.status !== "needs_you");
  const canDefer = when === "accepted" && card.formalReview && canResume;
  const deferred = canDefer ? after.trim() : "";
  useEffect(() => {
    if (!canDefer) setAfter("");
    if (when === "accepted" && !card.formalReview) setWhen("done");
    if (form.current?.offsetHeight) form.current.scrollIntoView({ block: "nearest" });
  }, [when, card.formalReview, canDefer]);
  return <div className="employee-form" ref={form}>
    <label>提醒时间<select aria-label="提醒时间" className="field" value={when} onChange={e => setWhen(e.target.value as BotFollowWhen)}>
      {Object.entries(BOT_FOLLOW_WHEN).filter(([id]) => id !== "accepted" || card.formalReview).map(([id, label]) => <option value={id} key={id}>
        {id === "review" && card.formalReview ? "提交交付时" : label}</option>)}
    </select></label>
    {open.length > 0 && <label>关联事项<select className="field" aria-label="关联事项" value={item} onChange={e => setItem(e.target.value)}>
      <option value="">不关联</option>{open.map(i => <option value={i.id} key={i.id}>{i.title}</option>)}</select></label>}
    {canDefer && <details ref={permission} className="employee-after" onToggle={e => { if (!e.currentTarget.open) setAfter(""); }}><summary>验收后自动开工</summary><label><span><CornerDownRight size={13} />验收后独立执行（可选）</span>
      <textarea className="field" placeholder="留空只提醒。填写后按档案权限在本项目原目录开工。" rows={2} maxLength={4000} value={after} onChange={e => setAfter(e.target.value)} /></label></details>}
    <button type="button" className="btn-primary small" disabled={disabled} onClick={() => submit(when, item, permission.current?.open ? deferred : "")}>{deferred ? "授权验收后开工" : "设置提醒"}</button>
  </div>;
}
