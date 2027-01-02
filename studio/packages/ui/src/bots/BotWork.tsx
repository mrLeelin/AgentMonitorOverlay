import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bell, BriefcaseBusiness, Check, ChevronDown, CornerDownRight, Search, X } from "lucide-react";
import { CHECK_MODES, CHECK_TRIGGERS, BOT_FOLLOW_WHEN, ownsBotWork, botItemClosed, sessionExecutionMode, type BotFollow, type BotItem,
  type BotWorkBoard, type BotWorkCard, type StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";
import type { LeadDirectory } from "./LeadAppointment.js";
import "./botWork.css";
import { BotAvatar } from "./BotAvatar.js";
import { DecisionCard } from "../collab/DecisionPanel.js";
import { WorkThread, RunClock, WorkControls, WorkProgress, CommissionRetry, OriginalWork, commissionText, PresentedDeliveries } from "./WorkThread.js";
import { Markdown } from "../lib/markdown.js";
import { finished as closed, personal, roleText, stepText, unreadReport as unread, workGroup, workSections } from "./workDisplay.js";
import { DeliveryReport } from "../task/DeliveryInbox.js";
import { ContinueDelivery } from "../task/ContinueDelivery.js";
import { useCheckSummary, WorkChecks } from "./WorkChecks.js";
import { useAutomationAccess } from "./automationAccess.js";
import { removeWatch, useWatches } from "./localWatches.js";
import { watchKey } from "./watchActivity.js";
export { workGroup } from "./workDisplay.js";

type Resource = { board?: BotWorkBoard; error?: string };
type AfterAcceptance = { afterAcceptance: string; readOnly: boolean; useWorktree: boolean };
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

export function useBotWork(link: HostLink, id: string, enabled = true, search?: string, workspaceId?: string, offset = 0) {
  const scope = useMemo(() => ({ id, search, workspaceId, offset }), [link.url, link.token, id, enabled, search, workspaceId, offset]);
  const [resource, , reload] = useLiveResource<Resource & { scope?: typeof scope }>({
    initial: {}, reset: true, reloadDelay: 250, reloadStrategy: "throttle",
    load: enabled ? async () => {
      try {
        const board = await call(link, "GET /api/bots/:id/work", { id }, undefined, { ...(search !== undefined ? { search } : {}),
          ...(workspaceId ? { workspaceId } : {}), ...(offset ? { offset: String(offset) } : {}) });
        return { scope, board };
      } catch (err) { return { scope, error: errorText(err) }; }
    } : null,
    reloadOn: (e): boolean => e.type === "bots.changed" || e.type === "bot-lead.changed" || e.type === "workspace.upserted" ||
      e.type === "decision.upserted" || e.type === "checklist.upserted" || e.type === "task.note.added" ||
      ((e.type === "item.appended" || e.type === "item.updated") && (e.item.type === "approval" || e.item.type === "question" ||
        e.item.type === "notice" && !!e.item.leadOperation || e.item.type === "tool" && e.item.name === "update_plan" ||
        e.item.type === "agent" && !e.item.streaming && e.item.markdown.trimStart().startsWith("```amo-plan"))) ||
      e.type === "workspace.removed" || e.type === "task.upserted" || e.type === "topic.upserted" || e.type === "data.purged" ||
      (e.type === "session.upserted" && !!e.session.taskId && resource.board?.cards.some(c => c.taskId === e.session.taskId) === true),
  }, [scope]);
  useEffect(() => {
    const deadlines=resource.board?.cards.flatMap(c=>c.commission?.startingUntil ? [Date.parse(c.commission.startingUntil)] : []) ?? [];
    if (!deadlines.length || resource.scope!==scope) return;
    const timer=setTimeout(reload,Math.max(500,Math.min(...deadlines)-Date.now()+100));
    return ()=>clearTimeout(timer);
  },[resource,scope,reload]);
  return { board: resource.scope === scope ? resource.board : undefined, error: resource.scope === scope ? resource.error : undefined, reload };
}
type Work = ReturnType<typeof useBotWork>;
type Props = { link: HostLink; bot: StudioBot; work: Work; online?: boolean; sessionId?: string; items?: readonly BotItem[]; onOpen(id: string, sessionId?: string): void };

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

export function BotWorkReport({ bot, link, work, sessionId, onOpen, onList }: Props & { onList(id: string): void; }) {
  const presented = useContext(PresentedDeliveries);
  const reports = (work.board?.cards ?? []).filter(c => unread(c) && !(c.follow?.delivery && c.evidence && presented.has(c.evidence.id)) &&
    (c.follow?.sessionId ? sessionId === c.follow.sessionId : sessionId === bot.homeSessionId))
    .sort((a, b) => (b.follow?.reportedAt ?? "").localeCompare(a.follow?.reportedAt ?? ""));
  const card = reports[0];
  if (!sessionId || !card?.follow) return null;
  const delivery = card.follow.delivery;
  return <section className="employee-report" aria-label={delivery ? "工作汇报" : "任务提醒"}>
    <Bell size={15} />
    <button type="button" title={card.follow.report} onClick={() => onOpen(card.taskId)}>
      <strong><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={16}/> {bot.name} · {card.title}</strong>
      <span>{card.follow.report}</span>
    </button>

    <button className="link-btn" type="button" onClick={() => onList(card.taskId)}>{delivery ? "工作清单" : "查看提醒"}{reports.length > 1 ? ` (${reports.length})` : ""}</button>
    <button type="button" aria-label={delivery ? "标记汇报已读" : "标记提醒已读"} title="标记已读" onClick={() => {
      void call(link, "POST /api/bots/:id/work/:followId/action", { id: bot.id, followId: card.follow!.id }, { action: "seen" })
        .then(work.reload, err => showToast({ error: true, text: errorText(err) }));
    }}><Check size={16} /></button>
  </section>;
}

export function BotWorkList(props: Props & { station?: boolean; directory: LeadDirectory; focus?: { taskId: string } | { mode: "find" } }) {
  const details = useContext(WorkThread);
  const [chosen, choose] = useState<{ taskId: string; id: string; project: string }>();
  const task = chosen && props.directory.tasks.find(t => t.id === chosen.taskId && !t.archivedAt && !t.remote);
  const { work, bot, link, sessionId, onOpen, items = [], directory, focus } = props;
  const { checks } = useAutomationAccess(link);
  const summary = useCheckSummary(link, bot.id, checks);
  const pending = summary?.events.filter(e => !e.resolvedAt) ?? [];
  const pendingKeys = new Set(pending.map(e => e.key));
  const recoveredKeys = new Set(summary?.events.filter(e => e.resolvedAt && !pendingKeys.has(e.key)).map(e => e.key));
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
  // During debounce the preceding results refer to different input and must not be clickable.
  const found = useBotWork(link, bot.id, mode === "find" && search === query.trim(), search, projectId, offset);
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
  function follow(card: BotWorkCard, itemId: string, after: AfterAcceptance) {
    void perform(async () => {
      await call(link, "POST /api/bots/:id/work/follow", { id: bot.id }, { taskId: card.taskId, sessionId, when: "accepted",
        ...(itemId ? { itemId } : {}), ...after });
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
    // 只在负责的工作中答复本人收到的原问题，转交给主控或猩球发起人的问题仍走原入口。
    const decision = expanded && mode === "list" && props.online !== false && card.decision?.recipient === "person"
      ? directory.decisions?.find(d => d.state === "open" && d.id === card.decision?.id && d.taskId === card.taskId && !d.routedToTaskId && d.audience !== "plane-requester")
      : undefined;
    const f = card.follow;
    const item = f?.itemId && items.find(i => i.id === f.itemId);
    const next = stepText({ ...card, issue: card.decision?.question ?? card.latestNote?.text });
    const shown = mode === "alerts" ? f?.invalid ? "已失效" : f?.state === "watching" ? (f.afterAcceptance ? "已授权续办" : "等待提醒") : "已通知" : commissionText(card) ?? card.status;
    return <div className="employee-card" key={card.taskId} ref={expanded ? current : undefined} data-open={expanded || undefined} data-activity={card.activity}>
      <button type="button" className="employee-row" aria-expanded={expanded} title={card.title}
        onClick={() => { setPicked(expanded ? "" : card.taskId); setError(""); }}>
        <div><b>{unread(card) && <i aria-label={f?.delivery ? "新汇报" : "新提醒"} />}{card.title}</b>
          <small>{[card.project, card.topic !== card.title && card.topic, mode === "find" && roleText(card)].filter(Boolean).join(" · ")} {mode === "list" && <RunClock card={card}/>}</small>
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
        {!card.evidence && card.replyPreview && <div>原任务回复<Markdown source={card.replyPreview}/></div>}
        {card.latestNote && <p>进度记录 · {relativeTime(card.latestNote.createdAt)}<br/>{card.latestNote.text}</p>}
        {card.prerequisite && <p>前置交付 · <button type="button" className="link-btn" onClick={() => onOpen(card.prerequisite!.taskId)}>{card.prerequisite.title}</button>
          {!card.prerequisite.current && <strong> · 验收依据已变化，请复核</strong>}</p>}
        {decision ? <DecisionCard key={decision.id} link={link} decision={decision} /> :
          card.decision && <p><strong>{card.status} · {card.decision.question}</strong></p>}

        {details && <OriginalWork details={details} card={card}/>}
        {card.commission && card.commission.state !== "delivered" && <p><strong>{shown}</strong>
          {card.commission.error && <><br />{card.commission.error}</>}
          {card.commission.imageCount ? <><br />委托图片 · {card.commission.imageCount} 张</> : null}</p>}
        {f?.state === "watching" && !f.delivery && <div className="employee-follow"><Bell size={13} />{f.when === "review" && card.formalReview ? "提交交付时" : BOT_FOLLOW_WHEN[f.when]}通知你{item && ` · ${item.title}`}
          {f.afterAcceptance && <p>通过后独立执行「{f.afterAcceptance}」
            {f.readOnly !== undefined && (f.readOnly ? " · 本次只读" : " · 沿用项目权限")}
            {f.useWorktree !== undefined && (f.useWorktree ? " · 独立工作树" : " · 项目原目录")}
            {bot.preferences?.autonomousWork === false && " · 自主工作已关闭"}</p>}
          <button type="button" className="link-btn" title="不影响原任务" disabled={busy} onClick={() => act(f, "stop")}>{f.afterAcceptance ? "取消续办和提醒" : "取消提醒"}</button></div>}
        {f?.state === "notified" && <div className="employee-follow">{f.reportedAt && relativeTime(f.reportedAt)}{f.invalid ? "已失效" : f.delivery ? "汇报" : "提醒"}{!(f.delivery && (card.evidence || card.replyPreview)) && <Markdown source={f.report ?? ""}/>}
          {f.continuedTaskId && <button className="link-btn" type="button" onClick={() => onOpen(f.continuedTaskId!)}>后续任务</button>}
          {!f.seen && <button className="link-btn" type="button" disabled={busy} onClick={() => act(f, "seen")}>标为已读</button>}</div>}
        <div className="employee-actions">
          {card.evidence && !directory.tasks.find(t => t.id === card.taskId)?.managerTaskId && <button type="button" className="link-btn" onClick={() => choose({ taskId: card.taskId, id: card.evidence!.id, project: card.project ?? "" })}>查看交付</button>}
          {card.evidence && closed(card) && !directory.tasks.find(t => t.id === card.taskId)?.managerTaskId ?
            <ContinueDelivery link={link} taskId={card.taskId} resultId={card.evidence.id} open={onOpen}/> :
            <button type="button" className="link-btn" onClick={() => onOpen(card.taskId)}>{card.decision?.recipient === "person" ? "去回答" : "打开原任务"}<ArrowUpRight size={13}/></button>}

          {details && mode === "list" && <CommissionRetry card={card} details={details}/>}
          {details && mode === "list" && <WorkControls card={card} details={details}/>}
        </div>
        {checks && !!card.roles.length && mode !== "alerts" && rules.some(r => r.taskId === card.taskId) && <details className="employee-refollow">
          <summary>自动工作与检查记录</summary>
          <WorkChecks link={link} botId={bot.id} bot={bot.name} avatar={bot.avatar} taskId={card.taskId} title={card.title} project={card.project} onOpen={onOpen}/>
        </details>}
        {f?.state !== "watching" && !closed(card) && card.formalReview && bot.preferences?.autonomousWork !== false && <details className="employee-refollow">
          <summary>验收后自动开工</summary>
          <FollowForm key={JSON.stringify([bot.id, card.taskId, card.workspaceId])} items={items} bot={bot} workspaceId={card.workspaceId}
            disabled={busy || !allow} submit={(itemId, after) => follow(card, itemId, after)} /></details>}
      </div>}
    </div>;
  };
  const loading = !results.board && !results.error;
  return <section className="employee-work" aria-label="机器人工作清单">
    {chosen && task && <DeliveryReport key={chosen.id} row={chosen} task={task} props={{ link, tasks: directory.tasks, profiles: directory.profiles, onOpen }} close={() => { choose(undefined); work.reload(); }}/>}
    {chosen && !task && <p role="alert">原任务不在当前清单，请重新查找。</p>}
    <div className="employee-head">
      <h3><BriefcaseBusiness size={15}/>{mode === "list" ? "工作清单" : mode === "alerts" ? "提醒与自动工作" : "查找原任务"}</h3>
      {mode === "alerts" && checks && <WorkChecks link={link} botId={bot.id} bot={bot.name} avatar={bot.avatar} onOpen={onOpen}/>}
      {mode === "list" ?
        <button className="employee-op" type="button" onClick={() => navigate("find")}><Search size={13}/>找任务</button>
      : <button type="button" className="employee-op" aria-label="返回工作清单" disabled={busy} onClick={() => navigate("list")}><X size={15}/>返回</button>}
    </div>
    {mode === "list" && !!(notices.length || watches.length || rules.length || pendingKeys.size || recoveredKeys.size) &&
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
          <button type="button" className="link-btn" onClick={() => removeWatch(watch)}>关闭{label}提醒</button>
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
  </section>;
}

function FollowForm({ items, bot, workspaceId, disabled, submit }: {
  items: readonly BotItem[]; bot: StudioBot; workspaceId: string; disabled: boolean;
  submit(itemId: string, after: AfterAcceptance): void;
}) {
  const [after, setAfter] = useState("");
  const [item, setItem] = useState("");
  const [viewOnly, setViewOnly] = useState(true);
  const [separate, setSeparate] = useState(false);
  const policy = bot.assignmentPolicy;
  const limited = bot.executionMode === "read-only" || policy?.mode === "read-only" ||
    (policy?.mode === "project" ? !policy.workspaceIds.includes(workspaceId) :
      !bot.executionMode && sessionExecutionMode({ permission: bot.permission ?? undefined }) === "read-only");
  const readOnly = limited || viewOnly;
  const useWorktree = !readOnly || separate;
  const open = items.filter(i => !botItemClosed(i.status) && i.status !== "needs_you");
  return <div className="employee-form">
    {open.length > 0 && <label>关联事项<select className="field" aria-label="关联事项" value={item} onChange={e => setItem(e.target.value)}>
      <option value="">不关联</option>{open.map(i => <option value={i.id} key={i.id}>{i.title}</option>)}</select></label>}
    <label><span><CornerDownRight size={13} />本人验收后独立执行</span>
      <textarea className="field" placeholder="填写后续工作和验收要求" rows={2} maxLength={4000} value={after} disabled={disabled} onChange={e => setAfter(e.target.value)} /></label>
    <div className="employee-actions">
      <label className="bot-tree-choice"><input type="checkbox" checked={readOnly} disabled={disabled || limited} onChange={e => setViewOnly(e.target.checked)}/>本次只读</label>
      <label className="bot-tree-choice"><input type="checkbox" checked={useWorktree} disabled={disabled || !readOnly} onChange={e => setSeparate(e.target.checked)}/>创建独立工作树</label>
    </div>
    <p>{limited ? "机器人在此项目仅能读取。" : "沿用项目已有权限，不会扩大写入范围。"}
      {!readOnly ? "需要修改时只在独立工作树中操作。" : useWorktree ? "只查看当前提交，不含未提交的改动。" : "只查看项目原目录，包含未提交的改动。"}</p>
    <button type="button" className="btn-primary small" disabled={disabled || !after.trim()} onClick={() => submit(item, { afterAcceptance: after.trim(), readOnly, useWorktree })}>授权验收后开工</button>
  </div>;
}
