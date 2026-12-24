import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Box, ChevronRight, Hourglass, Play, RotateCcw, X, Zap } from "lucide-react";
import type { ResourceQueueEntry as Entry } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import "./resource-queue.css";

export function useResourceQueues(link: HostLink | null, unity: boolean) {
  const [allEntries, , reload] = useLiveResource<Entry[]>({
    initial: [], reset: true,
    load: link ? () => call(link, "GET /api/resource-queues") : null,
    reloadOn: e => e.type === "resource-queues.changed" || e.type === "data.purged",
    onEvent: (rows, e) => e.type === "task.upserted" && rows.some(r => r.taskId === e.task.id && r.taskTitle !== e.task.title)
      ? rows.map(r => r.taskId === e.task.id ? { ...r, taskTitle: e.task.title || "未命名任务" } : r) : rows,
  }, [link?.url, link?.token]);
  const entries = unity ? allEntries : allEntries.filter(entry => entry.provider !== "unity-editor");
  return { entries, reload, sessions: new Set(entries.map(e => e.sessionId)), failures: entries.filter(e => e.failure),
    waiting: entries.filter(e => e.state === "queued" || e.state === "offered") };
}

export function useQueuePopup() {
  const [target, setTarget] = useState<Entry | null>(null);
  return { target, open: setTarget, close: () => setTarget(null) };
}

const marks = { queued: Hourglass, offered: Zap, acquired: Play, failed: AlertTriangle };
const rank = { failed: 0, acquired: 1, offered: 2, queued: 3 };

// Do not display provider names, project paths or labels supplied by older hosts.
const activityName = (e: Entry) => e.activity === "build" ? "构建" : e.activity === "resource" ? "资源" : "实测";
const runningLabel = (e: Entry) => e.activity === "resource" ? "使用中" : activityName(e) + "中";

export function queueLabel(e: Entry) {
  switch (e.state) {
    case "queued": return `等待${activityName(e)} · 第 ${e.position} 位`;
    case "offered": return "唤醒中";
    case "acquired": return runningLabel(e);
    case "failed": return activityName(e) + "排队异常";
  }
}

function Time({ entry: e, short = false }: { entry: Entry; short?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (e.state === "failed" || e.since === undefined) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), short && !e.expiresAt ? 10000 : 1000);
    return () => clearInterval(id);
  }, [e.state, e.since, e.expiresAt, short]);
  if (e.state === "failed") return <>需处理</>;
  if (e.since === undefined) return null;
  const seconds = e.expiresAt ? Math.max(0, Math.ceil((e.expiresAt - now) / 1000)) : Math.max(0, Math.floor((now - e.since) / 1000));
  const min = Math.floor(seconds / 60);
  if (e.expiresAt) return <>剩余 {String(min).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</>;
  return <>{e.state === "queued" ? "已等" : "已用"} {short && min ? min + " 分钟" : (min ? min + " 分 " : "") + seconds % 60 + " 秒"}</>;
}

type Open = (e: Entry) => void;

export function QueueStatus({ entries, open }: { entries: Entry[]; open: Open }) {
  const e = [...entries].sort((a,b) => rank[a.state] - rank[b.state])[0]!;
  const Mark = marks[e.state];
  const label = e.state === "acquired" ? runningLabel(e) : e.state === "offered" ? "唤醒中" : e.state === "queued" ? `第 ${e.position} 位` : "排队异常";
  return <button type="button" className="rq-chip rq-card-chip" data-state={e.state} aria-haspopup="dialog"
    title={queueLabel(e) + "，查看队列详情"} data-testid="card-resource-queue"
    onClick={event => { event.stopPropagation(); open(e); }}>
    {e.state === "acquired" ? <span className="rq-pulse-dot" aria-hidden="true" /> : <Mark size={11}/>}
    <span>{label}{entries.length > 1 ? " +" + (entries.length - 1) : ""}</span>
    {e.state === "offered" && e.expiresAt !== undefined && <Time entry={e} short />}
    <ChevronRight size={11} className="rq-chev" aria-hidden="true" />
  </button>;
}

export function QueueChip({ entry: e }: { entry: Entry }) {
  const Mark = marks[e.state];
  const label = e.state === "acquired" ? runningLabel(e) : e.state === "offered" ? "唤醒中" : e.state === "queued" ? `排队第 ${e.position} 位` : "排队异常";
  return <span className="rq-chip rq-chip-static" data-state={e.state} data-testid="focus-queue-chip"
    title={e.projectName + " · " + queueLabel(e)}>
    {e.state !== "acquired" && <Mark size={11}/>}
    <span>{label}</span>
    {e.state === "offered" && e.expiresAt !== undefined && <Time entry={e} short />}
  </span>;
}

export function QueueCount({ entries, open }: { entries: Entry[]; open: Open }) {
  const first = entries[0];
  if (!first) return null;
  const waking = entries.filter(e => e.state === "offered").length;
  const mixed = waking > 0 && waking < entries.length;
  const title = waking ? `唤醒中 ${waking}，排队 ${entries.length - waking}` : `排队 ${entries.length}`;
  return <button type="button" className="rq-count rq-link" aria-haspopup="dialog"
    data-testid="board-resource-count" title={title + "，查看队列详情"} onClick={() => open(first)}>
    {mixed && <span className="rq-waking"><Zap size={12}/>{waking}</span>}
    {waking === entries.length ? `唤醒中 ${waking}` : `${entries.length - waking} 项排队`}
    <ChevronRight size={12}/>
  </button>;
}

export function queueLane(rows: Entry[], target: Entry) {
  return rows.filter(r => r.provider === target.provider && r.resourceId === target.resourceId && r.state !== "failed")
    .sort((a,b) => rank[a.state] - rank[b.state] || (a.position ?? 0) - (b.position ?? 0));
}

export function QueueDialog({ target, entries, link, close, reload, onOpenTask }: {
  target: Entry; entries: Entry[]; link: HostLink; close(): void; reload(): void; onOpenTask?: (entry: Entry) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selectedGroup, setSelectedGroup] = useState(() => JSON.stringify([target.provider, target.resourceId]));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const groups = new Map<string, Entry>();
  for (const e of entries) {
    const key = JSON.stringify([e.provider, e.resourceId]);
    if (!groups.has(key)) groups.set(key, e);
  }
  const targetKey = JSON.stringify([target.provider, target.resourceId]);
  if (!groups.has(targetKey)) groups.set(targetKey, target);
  const activeKey = groups.has(selectedGroup) ? selectedGroup : targetKey;
  const activeSample = groups.get(activeKey)!;
  // Keep the provider and resource ID internal, even when project names collide.
  const choices = [...groups].sort(([a, x], [b, y]) => x.projectName.localeCompare(y.projectName) || a.localeCompare(b));
  const projectLabel = (name: string, index: number) => {
    const current = choices[index]![1];
    if (choices.some(([, e]) => e.projectName === name && activityName(e) !== activityName(current)) &&
        choices.filter(([, e]) => e.projectName === name && activityName(e) === activityName(current)).length === 1) return name + " · " + activityName(current);
    const first = choices.findIndex(([, e]) => e.projectName === name);
    return first < index || choices[index + 1]?.[1].projectName === name ? `${name} · 队列 ${index - first + 1}` : name;
  };
  const sameGroup = (e: Entry) => e.provider === activeSample.provider && e.resourceId === activeSample.resourceId;
  const lane = queueLane(entries, activeSample);
  const failures = entries.filter(e => sameGroup(e) && e.failure);
  const rows = [...lane, ...failures];
  const runningCount = lane.filter(e => e.state === "acquired" || e.state === "offered").length;
  const queuedCount = lane.filter(e => e.state === "queued").length;
  const title = activityName(activeSample) + "队列";
  const summary = [
    runningCount && `${runningCount} 项${runningLabel(activeSample)}`,
    queuedCount && `${queuedCount} 项排队`,
    failures.length && `${failures.length} 项异常`,
  ].filter(Boolean).join(" · ") || "当前队列已空闲";
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const retry = async (e: Entry) => {
    if (!e.failure || busyId) return;
    setBusyId(e.failure.id);
    setError("");
    try {
      await call(link, "POST /api/resource-queues/:provider/retry", { provider: e.provider }, { failureId: e.failure.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : "重新排队失败");
    } finally { reload(); setBusyId(null); }
  };
  const stateTag = (e: Entry) => e.state === "acquired" ? runningLabel(e) : e.state === "offered" ? "唤醒中" : e.state === "queued" ? `第 ${e.position} 位` : "排队异常";
  const isTarget = (e: Entry) => e.provider === target.provider && e.resourceId === target.resourceId && e.sessionId === target.sessionId;
  return <dialog ref={ref} className="rq-dialog" aria-label={title} data-testid="resource-dialog"
    onCancel={close} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="rq-modal">
      <div className="rq-heading">
        <div className="rq-head-text">
          <div className="rq-head-title">
            <Box size={18}/>
            <strong>{title}</strong>
            {choices.length === 1 && <span className="rq-head-tag">{activeSample.projectName}</span>}
          </div>
          <small>{summary}</small>
        </div>
        <button type="button" onClick={close} aria-label="关闭队列详情"><X size={16}/></button>
      </div>
      {choices.length > 1 && <div className="rq-tabs" role="tablist" aria-label="切换队列">
        {choices.map(([key, e], index) => {
          const count = entries.filter(r => r.provider === e.provider && r.resourceId === e.resourceId).length;
          return <button type="button" role="tab" key={key} className="rq-tab" aria-selected={key === activeKey}
            onClick={() => { setSelectedGroup(key); setError(""); }}>
            <span>{projectLabel(e.projectName, index)}</span>
            <span className="rq-tab-count">{count}</span>
          </button>;
        })}
      </div>}
      <div className="rq-lane">
        {rows.length === 0 ? <div className="rq-empty">这项排队已结束。</div> : rows.map(e => {
          const Mark = marks[e.state];
          const retrying = busyId === e.failure?.id;
          return <div key={JSON.stringify([activeKey, e.sessionId, e.failure?.id])} data-state={e.state} className={"rq-row" + (isTarget(e) ? " is-target" : "")}>
            <span className="rq-icon">{e.state === "queued" ? e.position : <Mark size={14}/>}</span>
            <div className="rq-row-main">
              <div className="rq-row-title">
                <strong>{e.taskTitle}</strong>
                <span className="rq-state-tag">{stateTag(e)}</span>
              </div>
              <small className={e.failure ? "rq-row-err" : undefined}>
                {e.failure ? `${e.failure.reason} · 重新排队会加入队尾` : e.state === "offered" ? <>已通知会话确认{e.expiresAt !== undefined && <> · <Time entry={e}/></>}</> : <>{e.since !== undefined ? <Time entry={e}/> : queueLabel(e)}</>}
              </small>
            </div>
            <div className="rq-row-actions">
              {e.failure && <button type="button" className="rq-btn-primary" disabled={!!busyId} onClick={() => void retry(e)}>
                <RotateCcw size={13}/>{retrying ? "正在排队…" : "重新排队"}
              </button>}
              {onOpenTask && <button type="button" className="rq-btn-ghost" onClick={() => { close(); onOpenTask(e); }}>打开任务</button>}
            </div>
          </div>;
        })}
      </div>
      <div className="rq-note">
        <span>{error ? <span role="alert">{error}</span> : "当前任务结束后会自动唤醒下一位，无需手动操作。"}</span>
        <button type="button" className="rq-btn-ghost" onClick={close}>关闭</button>
      </div>
    </div>
  </dialog>;
}
