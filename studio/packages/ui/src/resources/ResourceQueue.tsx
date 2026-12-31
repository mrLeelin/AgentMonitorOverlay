import { useMovableRef } from "../lib/dialogMove.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Box, ChevronRight, Clock, Hourglass, Play, RotateCcw, X, Zap } from "lucide-react";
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
const runningLabel = (e: Entry) => e.operation === "compile" ? "编译中" : e.operation === "inspect" ? "核查中" : e.activity === "resource" ? "使用中" : activityName(e) + "中";

function waitInfo(e: Entry) {
  if (e.state !== "queued") return;
  switch (e.waitReason) {
    case "playing": return { label: "等待退出播放", hint: "Unity 正处于播放模式（含暂停），退出播放后将自动继续" };
    case "compiling": return { label: "等待编译完成", hint: "编辑器正在编译，完成后将自动继续" };
    case "refreshing": return { label: "等待资源刷新", hint: "编辑器正在刷新资源，完成后将自动继续" };
    case "unsaved": return { label: "等待处理未保存内容", hint: "原工程有未保存的场景或预制体。AMO 不会替你保存或丢弃改动。" };
    case "checking": return { label: "检查编辑器状态", hint: "正在确认编辑器是否空闲" };
    case "claimable": return { label: "等待领取", hint: "编辑器已空闲，等待会话重新申请" };
    case "unknown": return { label: "等待中", hint: "等待原因尚未确认" };
    // Occupied, reserved and legacy tickets retain the provider's queue position.
    default: return;
  }
}

export function queueLabel(e: Entry) {
  switch (e.state) {
    case "queued": return waitInfo(e)?.label ?? `排队第 ${e.position} 位`;
    case "offered": return "唤醒中";
    case "acquired": return runningLabel(e);
    case "failed": return "排队异常";
  }
}

function useClock(interval: number | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!interval) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval]);
  return now;
}

function useStatusTitle(e: Entry) {
  const wait = waitInfo(e);
  const now = useClock(wait && e.since !== undefined ? 10000 : undefined);
  if (!wait) return queueLabel(e);
  if (e.since === undefined) return wait.hint;
  const minutes = Math.floor((now - e.since) / 60000);
  return wait.hint + (minutes > 0 ? `，已等待 ${minutes} 分钟` : "，已等待不足 1 分钟");
}

function Time({ entry: e }: { entry: Entry }) {
  const now = useClock(e.state !== "failed" && (e.since !== undefined || e.expiresAt !== undefined) ? 1000 : undefined);
  if (e.state === "failed") return <>需处理</>;
  if (e.since === undefined && e.expiresAt === undefined) return null;
  const seconds = e.expiresAt ? Math.max(0, Math.ceil((e.expiresAt - now) / 1000)) : Math.max(0, Math.floor((now - (e.since ?? now)) / 1000));
  const min = Math.floor(seconds / 60);
  if (e.expiresAt) return <>剩余 {String(min).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</>;
  return <>{e.state === "queued" ? "已等" : "已用"} {(min ? min + " 分 " : "") + seconds % 60 + " 秒"}</>;
}

type Open = (e: Entry) => void;

export function QueueStatus({ entries, open }: { entries: Entry[]; open: Open }) {
  const e = [...entries].sort((a,b) => rank[a.state] - rank[b.state])[0]!;
  const wait = waitInfo(e);
  const Mark = wait ? Clock : marks[e.state];
  return <button type="button" className="rq-chip rq-card-chip" data-state={wait ? "waiting" : e.state} aria-haspopup="dialog"
    title={useStatusTitle(e) + "，查看详情"} data-testid="card-resource-queue"
    onClick={event => { event.stopPropagation(); open(e); }}>
    {e.state === "acquired" ? <span className="rq-pulse-dot" aria-hidden="true" /> : <Mark size={11}/>}
    <span>{queueLabel(e)}{entries.length > 1 ? " +" + (entries.length - 1) : ""}</span>
    {e.state === "offered" && e.expiresAt !== undefined && <Time entry={e} />}
    <ChevronRight size={11} className="rq-chev" aria-hidden="true" />
  </button>;
}

export function QueueChip({ entry: e }: { entry: Entry }) {
  const wait = waitInfo(e);
  const Mark = wait ? Clock : marks[e.state];
  return <span className="rq-chip" data-state={wait ? "waiting" : e.state} data-testid="focus-queue-chip"
    title={e.projectName + " · " + useStatusTitle(e)}>
    {e.state !== "acquired" && <Mark size={11}/>}
    <span>{queueLabel(e)}</span>
    {e.state === "offered" && e.expiresAt !== undefined && <Time entry={e} />}
  </span>;
}

function waitingSummary(entries: Entry[]) {
  const waking = entries.filter(e => e.state === "offered").length;
  const waiting = entries.filter(waitInfo).length;
  const queued = entries.filter(e => e.state === "queued").length - waiting;
  return [waiting && `${waiting} 项等待`, queued && `${queued} 项排队`, waking && `${waking} 项唤醒中`].filter(Boolean).join(" · ");
}

export function QueueCount({ entries, open }: { entries: Entry[]; open: Open }) {
  const first = entries[0];
  if (!first) return null;
  const title = waitingSummary(entries);
  return <button type="button" className="rq-count rq-link" aria-haspopup="dialog"
    data-testid="board-resource-count" title={title + "，查看详情"} onClick={() => open(first)}>
    <span>{title}</span>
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
  const movableRef = useMovableRef(ref);
  const [selectedGroup, setSelectedGroup] = useState(() => JSON.stringify([target.provider, target.resourceId]));
  const [busy, setBusy] = useState<{ id: string; action: "retry" | "cancel" } | null>(null);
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
  const running = lane.filter(e => e.state === "acquired");
  const wait = lane.find(waitInfo);
  const title = wait && lane.every(waitInfo) ? "等待详情" : activityName(activeSample) + "队列";
  const summary = [
    ...running.map(e => "1 项" + runningLabel(e)),
    waitingSummary(lane),
    failures.length && `${failures.length} 项异常`,
  ].filter(Boolean).join(" · ") || "当前队列已空闲";
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const resolveFailure = async (e: Entry, action: "retry" | "cancel") => {
    if (!e.failure || busy) return;
    setBusy({ id: e.failure.id, action });
    setError("");
    try {
      await call(link, `POST /api/resource-queues/:provider/${action}`, { provider: e.provider }, { failureId: e.failure.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : action === "retry" ? "重新排队失败" : "取消排队失败");
    } finally { reload(); setBusy(null); }
  };
  const isTarget = (e: Entry) => e.provider === target.provider && e.resourceId === target.resourceId && e.sessionId === target.sessionId;
  return <dialog ref={movableRef} className="rq-dialog" aria-label={title} data-testid="resource-dialog"
    onCancel={close} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="rq-modal">
      <div data-dialog-grip="" className="rq-heading">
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
        {rows.length === 0 ? <div className="rq-empty">当前已无任务等待或使用此资源。</div> : rows.map(e => {
          const info = waitInfo(e);
          const Mark = info ? Clock : marks[e.state];
          const pending = busy && busy.id === e.failure?.id ? busy.action : null;
          return <div key={JSON.stringify([activeKey, e.sessionId, e.failure?.id])} data-state={info ? "waiting" : e.state} className={"rq-row" + (isTarget(e) ? " is-target" : "")}>
            <span className="rq-icon">{e.state === "queued" && !info ? e.position : <Mark size={14}/>}</span>
            <div className="rq-row-main">
              <div className="rq-row-title">
                <strong>{e.taskTitle}</strong>
                <span className="rq-state-tag">{queueLabel(e)}</span>
              </div>
              <small className={e.failure ? "rq-row-err" : undefined}>
                {e.failure ? `${e.failure.reason} · 重新排队会加入队尾` : e.state === "offered" ? <>已通知会话确认{e.expiresAt !== undefined && <> · <Time entry={e}/></>}</> : <>
                  {info?.hint}{info && e.since !== undefined && <br/>}{e.since !== undefined && <Time entry={e}/>}
                </>}
              </small>
            </div>
            <div className="rq-row-actions">
              {e.failure && <button type="button" className="rq-btn-ghost" disabled={!!busy} title="移除本次异常提醒，保留任务和验证记录" onClick={() => void resolveFailure(e, "cancel")}>
                {pending === "cancel" ? "正在取消…" : "取消排队"}
              </button>}
              {e.failure && <button type="button" className="rq-btn-primary" disabled={!!busy} onClick={() => void resolveFailure(e, "retry")}>
                <RotateCcw size={13}/>{pending === "retry" ? "正在排队…" : "重新排队"}
              </button>}
              {onOpenTask && <button type="button" className="rq-btn-ghost" onClick={() => { close(); onOpenTask(e); }}>打开任务</button>}
            </div>
          </div>;
        })}
      </div>
      <div className="rq-note">
        <span>{error ? <span role="alert">{error}</span> : wait ? "等待期间，任务仍可处理不依赖编辑器的工作。" : lane.length > 1 ? "当前任务结束后会自动唤醒下一位。" : null}</span>
        <button type="button" className="rq-btn-ghost" onClick={close}>关闭</button>
      </div>
    </div>
  </dialog>;
}
