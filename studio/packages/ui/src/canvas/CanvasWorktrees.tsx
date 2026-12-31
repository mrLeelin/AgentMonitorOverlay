import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronDown, ChevronRight, Folder, GitFork, LocateFixed, RefreshCw, X } from "lucide-react";
import type { Id, Rect, SessionStatus, StudioBot, Task, TopicWorktree, Workspace } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { COLUMN_NAMES, SESSION_LOOK } from "../lib/status.js";
import type { RadarItem } from "./radar.js";
import "./canvas-worktrees.css";

interface Props {
  link: HostLink;
  topicId: Id;
  tasks: readonly Task[];
  bots: readonly StudioBot[];
  workspaces: readonly Workspace[];
  world: RefObject<HTMLDivElement | null>;
  cards: ReadonlyMap<Id, Rect>;
  scope?: ReadonlySet<Id>;
  radar: readonly RadarItem[];
  status: ReadonlyMap<Id, SessionStatus | null>;
  open: boolean;
  focus?: string;
  onOpen(open: boolean): void;
  onHover(ids: readonly Id[] | null): void;
  onLocate(ids: readonly Id[], label: string): void;
  onReturn(): void;
  onPanelBottom(value: number): void;
}

function responsible(task: Task, bots: ReadonlyMap<Id, StudioBot>) {
  const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const holder = term ? { id: term.botId, name: term.name, avatar: term.avatar } : task.holderBot ?? task.executorBot;
  const id = holder?.id ?? task.botId;
  return id ? bots.get(id) ?? holder : undefined;
}

export function CanvasWorktrees({ link, topicId, tasks, bots, workspaces, world, cards, scope, radar, status, open, focus, onOpen, onHover, onLocate, onReturn, onPanelBottom }: Props) {
  const [detail, setDetail] = useState<Id>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(tasks.filter(t => !t.archivedAt && !t.remote).map(t => [t.id, t])), [tasks]);
  const roster = useMemo(() => new Map(bots.map(b => [b.id, b])), [bots]);
  const target = open ? detail : undefined;
  const [data, , reload] = useLiveResource<TopicWorktree[] | null>({
    initial: null,
    load: () => call(link, "GET /api/topics/:id/worktrees", { id: topicId }, undefined, target ? { detail: target } : undefined),
    reloadOn: e => e.type === "task.upserted" ? e.task.topicId === topicId || byId.has(e.task.id)
      : e.type === "session.upserted" && !!e.session.taskId && byId.has(e.session.taskId),
    reloadDelay: 450,
    onLoading: setLoading,
    onError: () => { setError(true); onHover(null); },
  }, [link.url, link.token, topicId, open, target]);
  useEffect(() => { if (data) setError(false); }, [data]);

  useEffect(() => {
    if (!open) { setDetail(undefined); return; }
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Element && !panel.current?.contains(e.target) && !toggle.current?.contains(e.target) && !e.target.closest(".canvas-tree-tag")) onOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, onOpen]);
  useLayoutEffect(() => {
    const el = panel.current, viewport = el?.closest(".canvas-viewport");
    if (!open || !el || !viewport) return;
    const measure = () => onPanelBottom(el.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [open, onPanelBottom]);
  useEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [target]);
  const groups = useMemo(() => {
    let number = 0;
    return (data ?? []).flatMap(row => {
      const members = row.taskIds.flatMap(id => {
        const task = byId.get(id);
        if (!task) return [];
        const bot = responsible(task, roster);
        return [{ task, bot }];
      }).sort((a, b) => Number(!!b.task.lead) - Number(!!a.task.lead));
      if (!members.length) return [];
      const project = workspaces.find(w => w.id === row.workspaceId)?.name ?? "项目不可用";
      const title = row.kind === "tree" ? "工作树 " + String(++number).padStart(2, "0") :
        row.kind === "pending" ? "待建树" : row.kind === "project" ? "原目录" : "目录未核实";
      return [{ row, project, title, members, ids: members.map(m => m.task.id), alternate: row.kind === "tree" && number % 2 === 0 }];
    });
  }, [data, byId, roster, workspaces]);
  const count = groups.filter(g => g.row.kind === "tree").length;
  const members = groups.flatMap(g => g.members);
  const total = new Set(members.map(m => m.task.id)).size;
  const botCount = new Set(members.flatMap(m => m.bot ? [m.bot.id] : [])).size;
  const partial = groups.some(g => g.row.kind === "unavailable");
  const visible = groups.filter(g => !target || g.row.id === target);
  const back = () => { onHover(null); setDetail(undefined); };
  const locate = (ids: Id[], label: string) => { onHover(null); onLocate(ids, label); toggle.current?.focus({ preventScroll: true }); };
  const preview = (ids: Id[]) => ({
    onMouseEnter: () => onHover(ids), onMouseLeave: () => onHover(null),
    onFocus: () => onHover(ids), onBlur: () => onHover(null),
  });
  const summary = count + " 棵工作树 · " + botCount + " 个机器人 · " + total + " 个任务";
  // Labels live in world coordinates, outside the draggable card. Only the home checkout of a root gets a label.
  const labeled = new Set<Id>();
  const labels = !error && world.current && groups.map(({ row, title, members, ids, alternate }) => {
    if (row.kind !== "tree") return null;
    const root = members.find(({ task }) => task.lead && !task.managerTaskId && task.workspaceId === row.workspaceId)?.task;
    const rect = root && cards.get(root.id);
    if (!rect || !root || labeled.has(root.id)) return null;
    labeled.add(root.id);
    const people = new Set(members.flatMap(m => m.bot ? [m.bot.id] : [])).size;
    return <button type="button" key={row.id} className={"canvas-tree-tag" + (scope && !scope.has(root.id) ? " nebula-dimmed" : "")}
      style={{ left: rect.x + rect.w / 2, top: rect.y - 9, maxWidth: rect.w }} data-alt={alternate || undefined}
      title={"查看" + title + "详情"} onClick={() => { onHover(null); setDetail(row.id); onOpen(true); }}>
      <GitFork size={14} /><strong>{title}</strong><span>· {people ? people + " 个机器人" : ids.length + " 个任务"}</span><ChevronRight size={13} />
    </button>;
  });
  return <>
    {world.current && labels && createPortal(labels, world.current)}
    <button type="button" className={"canvas-radar-action canvas-tree-toggle" + (open || focus ? " is-active" : "")}
      ref={toggle} aria-expanded={open} data-testid="canvas-tree-toggle" title="查看本专题的执行目录和负责机器人" onClick={() => onOpen(!open)}>
      <GitFork aria-hidden />工作树 <b>{error ? "!" : !data ? "…" : count + (partial ? "+" : "")}</b><ChevronDown aria-hidden className={open ? "is-open" : undefined} />
    </button>
    {focus && !open && <button type="button" className="canvas-tree-return" onClick={onReturn} title="退出工作树聚光，恢复原视野（Esc）">
      <LocateFixed size={14} /><span>{focus}</span>返回原视野 <X size={13} />
    </button>}
    {open && <div className="canvas-radar-popover canvas-trees" ref={panel} role="region" aria-label="工作树总览" data-testid="canvas-trees"
      onMouseLeave={() => onHover(null)}>
      <div className="canvas-trees-head">
        {target && <button type="button" aria-label="返回工作树总览" onClick={back}><ArrowLeft size={16} /></button>}
        <strong>{target ? "执行目录详情" : "工作树总览"}</strong>
        <span title="按未归档的本地任务统计，机器人按当前负责人去重。原目录和待建树不计入工作树数。">{!error && data ? summary : ""}</span>
        <button type="button" aria-label="刷新工作树" disabled={loading} onClick={reload}><RefreshCw size={14} /></button>
        <button type="button" aria-label="关闭工作树总览" onClick={() => onOpen(false)}><X size={16} /></button>
      </div>
      {error ? <p role="alert">无法读取工作树，请刷新重试。</p> : !data ? <p>正在核对工作树…</p> :
        !visible.length ? <p>{target ? "这个目录已不在专题中。" : "专题里还没有本地任务。"}</p> : visible.map(({ row, title, project, members, ids, alternate }) => {
          const root = members.find(m => m.task.lead && !m.task.managerTaskId);
          const branch = row.branch ?? row.head?.slice(0, 9);
          const label = [title, project, branch].filter(Boolean).join(" · ");
          return <section key={row.id} data-kind={row.kind} data-alt={alternate || undefined}>
            <div className="canvas-tree-row">
              <button type="button" className="canvas-tree-name" {...preview(ids)} onClick={() => locate(ids, title + " · " + ids.length + " 个任务")} title={"定位 " + label}>
                {row.kind === "tree" ? <GitFork size={18} /> : <Folder size={18} />}
                <span><strong>{title}</strong><small>{branch || root?.task.title || project}</small></span>
                <LocateFixed size={14} />
              </button>
              <div className="canvas-tree-members">
                {members.map(({ task, bot }) => {
                  const activity = radar.find(item => item.taskId === task.id);
                  const s = status.get(task.id);
                  const text = activity?.subLabel || (s ? SESSION_LOOK[s].label : COLUMN_NAMES[task.column]);
                  const name = bot?.name || task.title || "未命名任务";
                  const role = task.lead ? task.managerTaskId ? "中控" : "总主控" : "";
                  return <button type="button" key={task.id} className="canvas-tree-member" {...preview([task.id])} data-activity={activity?.kind ?? s}
                    title={[bot?.name, task.title, role, text].filter(Boolean).join(" · ")} onClick={() => locate([task.id], task.title || title)}>
                    {bot && <BotAvatar botId={null} name={bot.name} avatar={bot.avatar} size={20} />}
                    <span>{name}</span>{role && <em>{role}</em>}<small>{text}</small>
                  </button>;
                })}
              </div>
              {!target && <button type="button" className="canvas-tree-more" onClick={() => { onHover(null); setDetail(row.id); }} aria-label={title + "详情"}>详情<ChevronRight size={14} /></button>}
            </div>
            {target && <div className="canvas-tree-detail">
              <div>{[project, row.branch || (row.head ? "分离 HEAD" : ""), row.head?.slice(0, 12), row.mode && (row.mode === "sparse" ? "按需检出" : "完整检出")].filter(Boolean).join(" · ")}</div>
              {row.path && <code>{row.path}</code>}
              {row.kind === "tree" && (loading ? <span>正在核对改动…</span> : row.changes ? <>
                <strong>{row.changes.total ? row.changes.total + " 个文件有改动" : "无未提交改动"} · {row.changes.conflicts} 个冲突</strong>
                {row.changes.files.map(path => <code key={path}>{path}</code>)}
                {row.changes.total > row.changes.files.length && <small>仅显示前 {row.changes.files.length} 个文件</small>}
              </> : <span>未能读取文件改动。</span>)}
              {row.kind === "pending" && <span>尚未检出，不计入工作树数量。</span>}
            </div>}
          </section>;
        })}
      {partial && !error && <p>部分目录无法核实，数量仅含已确认的工作树。</p>}
    </div>}
  </>;
}
