import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, History } from "lucide-react";
import type { Task, MemoryKind, ModelProfile, TopicMemoryAction, TopicMemoryEntry, TopicMemoryView } from "@amo-studio/protocol";
import { call, type HostLink, type Passage } from "../host/client.js";
import { MemoryPreferencesForm, memoryPreferencesChanged } from "../settings/TopicMemoryPage.js";
import { formatWhen } from "../attach/refs.js";
import { useAutomationAccess } from "../bots/automationAccess.js";

const kinds = { decision: "决定", lesson: "经验", progress: "进展", question: "待解决", candidate: "待分类" };
const sources = { manual: "手动记录", user: "用户消息", agent: "会话回复", decision: "任务问答", result: "任务交付", task: "看板", suggestion: "Agent 建议" };
type Props = {
  link: HostLink;
  topicId: string;
  profiles: readonly ModelProfile[];
  tasks: readonly Task[];
  prerequisites: Record<string,string[]> | null;
  readOnly: boolean;
  onOpenTask(id: string, session?: string, passage?: Passage): void;
};

export function TopicMemoryTab({ link, topicId, profiles, readOnly, onOpenTask, tasks, prerequisites }: Props) {
  const { memory } = useAutomationAccess(link);
  // Use the same live task facts as the canvas. No new scan of task histories when the panel refreshes.
  const snapshot = useMemo(() => {
    const counts = { todo: 0, doing: 0, review: 0, done: 0 };
    const issues: { id: string; title: string; reason: string }[] = [];
    for (const t of tasks) {
      if (t.topicId !== topicId || t.remote || t.archivedAt) continue;
      counts[t.column]++;
      const waits = prerequisites?.[t.id]?.length;
      const hint = t.contextHint;
      const reasons = [waits ? "等待 " + waits + " 个前置任务" : "", hint?.kind === "awaiting-adoption" ? "待采用第 " + hint.version + " 版需求" : hint ? "需求归属待核对" : ""];
      if (reasons.some(Boolean)) issues.push({ id: t.id, title: t.title, reason: reasons.filter(Boolean).join(" · ") });
    }
    return { counts, issues };
  }, [topicId, tasks, prerequisites]);
  const [data, setData] = useState<TopicMemoryView>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryKind | "history" | "">("");
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState("");
  const [days, setDays] = useState(7);
  const [draft, setDraft] = useState<{ id?: number; text: string; kind: MemoryKind }>();
  const request = useRef(0);
  const top = useRef<HTMLDivElement>(null);
  const load = useCallback(async () => {
    const version = ++request.current;
    try {
      const view = await call(link, "GET /api/topics/:id/memory", { id: topicId }, undefined, {
        q: query, offset: String(offset), ...(filter === "history" ? { history: "1" } : filter ? { kind: filter } : {}),
      });
      if (version === request.current) {
        if (!view.entries.length && offset) setOffset(0);
        setData(view);
      }
    } catch (err) {
      if (version === request.current) setError(String(err));
    }
  }, [link, topicId, query, filter, offset]);
  useEffect(() => {
    const timer = setTimeout(() => void load(), query ? 180 : 0);
    const poll = setInterval(() => { if (!document.hidden) void load(); }, 15000);
    const refresh = () => void load();
    window.addEventListener(memoryPreferencesChanged, refresh);
    return () => { request.current++; clearTimeout(timer); clearInterval(poll); window.removeEventListener(memoryPreferencesChanged, refresh); };
  }, [load,query]);

  const act = async (action: TopicMemoryAction) => {
    setBusy(true);
    setError("");
    const previous = data;
    if (action.action === "settings" && data) {
      request.current++;
      setData({ ...data, paused: action.paused ?? data.paused, profileId: action.profileId === undefined ? data.profileId : action.profileId });
    }
    try {
      await call(link, "POST /api/topics/:id/memory", { id: topicId }, action);
      if (action.action === "add" || action.action === "edit") {
        setDraft(undefined);
        setFilter("");
        setQuery("");
        setOffset(0);
      }
      await load();
    } catch (err) {
      if (action.action === "settings") setData(previous);
      setError(err instanceof Error ? err.message : String(err));
    }
    finally { setBusy(false); }
  };
  const stages = [["done","完成"],["review","待审阅"],["doing","进行中"],["todo","待办"]] as const;
  const total = stages.reduce((sum,[key]) => sum + snapshot.counts[key],0);
  const disabled = busy || data?.running;
  const open = (n: TopicMemoryEntry) => {
    if (n.taskId) onOpenTask(n.taskId, n.sessionId ?? undefined, n.itemId ? { itemId: n.itemId, start: 0, end: n.evidence.length, quote: n.evidence } : undefined);
  };
  const start = (entry?: TopicMemoryEntry) => {
    setDraft(entry ? { id: entry.id, text: entry.text, kind: entry.kind } : { text: "", kind: "decision" });
    top.current?.scrollIntoView({ block: "start" });
  };
  const page = (index: number) => {
    setOffset(index);
    top.current?.scrollIntoView({ block: "start" });
  };

  return <div className="topic-memory" ref={top} data-testid="topic-memory">
    {!settings && !draft && total > 0 && <section className="memory-overview" aria-label="当前看板">
      <div className="memory-row"><strong>当前看板</strong><span>{total} 个任务</span></div>
      <div className="memory-meter" aria-hidden="true">{stages.map(([key]) => snapshot.counts[key] > 0 && <i key={key} data-stage={key} style={{flex:snapshot.counts[key]}} />)}</div>
      <div className="memory-legend">{stages.map(([key,title]) => snapshot.counts[key] > 0 && <span key={key}><i data-stage={key} />{title} <b>{snapshot.counts[key]}</b></span>)}</div>
    </section>}
    <div className="memory-row">
      <strong><i className={readOnly || !memory || data?.paused ? "off" : ""} />{readOnly ? "已归档" : !memory ? "智能记忆不可用" : data?.paused ? "自动整理已暂停" : data?.running ? "正在整理…" : data ? "每 " + data.intervalMinutes + " 分钟整理" : "专题记忆"}</strong>
      {!readOnly && <button className="link-btn" aria-expanded={settings} onClick={() => setSettings(!settings)}>整理方式</button>}
    </div>
    {data && <div className="memory-status">
      {data.pending ? "待整理 " + data.pending + " 条" + (data.oldest ? " · 最早 " + formatWhen(data.oldest) : "") : "没有待整理的消息"}
      {data.checked && <span title={new Date(data.checked).toLocaleString()}>上次检查 · {formatWhen(data.checked)}</span>}
    </div>}
    {settings && data && !readOnly && <div className="memory-options">
      <label><input type="checkbox" checked={!data.paused} disabled={busy || (!memory && data.paused)} onChange={e => void act({ action: "settings", paused: !e.target.checked })} /> 自动整理本专题新增消息</label>
      {data.paused && <span>暂停期间保留待整理消息。</span>}
      <MemoryPreferencesForm compact link={link} topicId={topicId} profiles={profiles} saved={data} onSave={prefs => setData(prev => prev && { ...prev, ...prefs })} onBusy={setBusy} />
      {memory && data.profileId && <span>补记时，所选时间内的待分类原文也会交给当前整理模型。</span>}
      {memory && <div className="memory-row">
        <select className="field" aria-label="补记范围" value={days} onChange={e => setDays(Number(e.target.value))}>{[1,7,30].map(n => <option key={n} value={n}>最近 {n} 天</option>)}</select>
        <button className="btn-ghost small" disabled={disabled} onClick={() => void act({ action: "backfill", days })}>补记历史</button>
      </div>}
    </div>}
    {(error || data?.lastError) && <div className="memory-alert" role="alert">{error || data?.lastError}</div>}
    {!readOnly && !draft && <div className="memory-row">
      <button type="button" className="btn-primary small" disabled={busy} onClick={() => start()}>＋ 添加记忆</button>
      {memory && <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => void act({ action: "run" })}>{disabled ? "处理中…" : "立即整理"}</button>}
    </div>}
    {draft && !readOnly && <form className="memory-options" onSubmit={event => {
      event.preventDefault();
      if (draft.kind==="candidate") return;
      if (draft.id) void act({ action: "edit", id: draft.id, text: draft.text, kind: draft.kind });
      else void act({ action: "add", text: draft.text, kind: draft.kind });
    }}>
      <select className="field" aria-label="记忆分类" value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value as MemoryKind })}>
        {draft.kind==="candidate" && <option disabled value="candidate">请选择分类</option>}
        {Object.entries(kinds).filter(([key])=>key!=="candidate").map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <textarea className="side-textarea" rows={4} autoFocus maxLength={600} placeholder="写下本专题要记住的事…" aria-label="记忆内容" value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })} />
      <div className="memory-row">
        <span>{draft.text.length} / 600</span>
        <button type="button" className="link-btn" disabled={busy} onClick={() => setDraft(undefined)}>取消</button>
        <button className="btn-primary small" disabled={busy || !draft.text.trim() || draft.kind==="candidate"}>保存</button>
      </div>
    </form>}
    <input className="field" type="search" placeholder="搜索记忆或任务名称" aria-label="搜索专题记忆" value={query} onChange={e => { setQuery(e.target.value); setOffset(0); }} />
    <div className="memory-filters">
      {(["","decision","lesson","progress","question","candidate","history"] as const).map(k =>
        <button key={k} aria-pressed={filter === k} onClick={() => { setFilter(k); setOffset(0); }}>{k === "" ? "全部" : k === "history" ? "历史" : kinds[k]}</button>)}
    </div>
    {filter === "question" && !query && snapshot.issues.length > 0 && <div className="memory-options">
      <strong>等待处理的任务 · {snapshot.issues.length}</strong>
      {snapshot.issues.slice(0,8).map(t => <button className="link-btn memory-source" key={t.id} onClick={() => onOpenTask(t.id)}>{t.title} · {t.reason}</button>)}
      {snapshot.issues.length > 8 && <span>其余 {snapshot.issues.length - 8} 项请在画布查看</span>}
    </div>}
    {!data && !error && <span className="side-note">正在读取…</span>}
    {data && !draft && !settings && !data.entries.length && (query || !(filter === "question" && snapshot.issues.length)) && <div className="memory-empty">
      <BookOpen size={22} aria-hidden="true" />
      <strong>{query || filter ? "没有匹配的记忆" : "还没有专题记忆"}</strong>
      {!query && !filter && memory && <><span>可手动添加记忆或整理专题中的对话。待分类原文只在本机展示，不进入新会话。</span>
        {!readOnly && !data.pending && <button className="btn-ghost small" onClick={() => setSettings(true)}><History size={14} aria-hidden="true" />选择补记范围</button>}</>}
    </div>}
    {data?.entries.map(n => <article className="memory-note" data-pinned={n.pinned} key={n.id} data-testid="memory-note">
      <div className="memory-row">
        <b className={"memory-" + n.kind}>{kinds[n.kind]}</b>
        {n.pinned && <span>已置顶</span>}
        <span>{!n.current ? "历史版本" : n.conflict ? "待确认" : n.confirmed ? "已确认" : sources[n.source]}</span>
        <time title={new Date(n.at).toLocaleString()}>{formatWhen(n.at)}</time>
      </div>
      <p>{n.text}</p>
      {n.taskId && <button type="button" className="link-btn memory-source" title="查看来源任务" onClick={() => open(n)}>↗ {n.taskTitle || "来源任务"}</button>}
      {n.evidence && n.evidence !== n.text && <details><summary>查看依据</summary>{n.evidence}</details>}
      {!readOnly && !draft && <div className="memory-actions">
        {n.current && <>
        {n.kind==="candidate" ? <button disabled={busy} onClick={() => start(n)}>分类并确认</button> : <>
          {!n.confirmed && <button disabled={busy} onClick={() => void act({ action: "confirm", id: n.id })}>确认</button>}
          <button disabled={busy} onClick={() => void act({ action: "pin", id: n.id, pinned: !n.pinned })}>{n.pinned ? "取消置顶" : "置顶"}</button>
          <button disabled={busy} onClick={() => start(n)}>编辑</button>
        </>}
        </>}
        <button disabled={busy} onClick={() => { if (window.confirm(n.current ? "删除这条专题记忆及相同内容的记录？原始对话不会删除。" : "删除这条历史记录？")) void act({ action: "delete", id: n.id }); }}>删除</button>
      </div>}
    </article>)}
    {(!!offset || data?.more) && <div className="memory-row">
      <button className="link-btn" disabled={!offset} onClick={() => page(offset - 40)}>上一页</button>
      <span>第 {1 + offset / 40} 页</span>
      <button className="link-btn" disabled={!data?.more} onClick={() => page(offset + 40)}>下一页</button>
    </div>}
  </div>;
}
