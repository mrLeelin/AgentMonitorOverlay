import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { projectWorkspaces, taskWhere, type CanvasDoc, type CanvasItem, type Id, type ModelProfile, type ProfileChoices, type Rect, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { COLUMN_NAMES, taskSessionLook, taskSessions } from "../lib/status.js";
import { placeBeside, updateGroup } from "./geometry.js";
import { DeleteButton } from "./DeleteButton.js";
import { TaskContext } from "../task/TaskContext.js";
import { TaskModels } from "../lib/TaskModels.js";
import { latestMainSession } from "../gitreview/logic.js";
import type { HostLink } from "../host/client.js";

export type CanvasSelection = { kind: "node"; id: Id } | { kind: "group"; id: Id } | null;

export interface DetailPrimaryStatus {
  label: string;
  tone: "ok" | "attention" | "error" | "running" | "idle";
  pulse?: boolean;
}

export interface DetailProps {
  link: HostLink;
  doc: CanvasDoc;
  selection: NonNullable<CanvasSelection>;
  tasks: readonly Task[];
  dependencyCandidates: readonly Task[];
  /** Every task and topic, for reference cards. */
  allTasks?: readonly Task[];
  topics?: readonly Topic[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  profiles?: readonly ModelProfile[];
  choices?: ReadonlyMap<string, ProfileChoices | null>;
  primaryStatus?: DetailPrimaryStatus;
  onChange(next: CanvasDoc): void;
  /** A change made on the canvas as it is when it lands (typed text saved late must not undo a move made meanwhile). */
  onEdit(apply: (doc: CanvasDoc) => CanvasDoc): void;
  onClearSelection(): void;
  /** 删除分组…: asks first whether its cards go too (an empty group goes at once). */
  onDeleteGroup(groupId: Id): void;
  onOpenTask(taskId: Id, sessionId?: Id): void;
  onLocateTask?(taskId: Id): void;
  keepTaskCard?: boolean;
  onFold?: (() => void) | undefined;
  folded?: boolean;
  renderWorkflow?: ReactNode;
  stacked?: boolean;
  focusDetail?: boolean;
  /** Write a task's description (the dialog). */
  onDescribe?(taskId: Id): void;
  newId(prefix: string): string;
  /** 详情 of a review item. */
  renderItem?(item: CanvasItem): ReactNode;
}

/** The box's width; less on a narrow canvas. */
const BOX_W = 324;
/** Kept clear of the tool row at the top and the zoom bar at the bottom of the canvas. */
const MARGIN = { side: 10, top: 52, bottom: 56 };

/**
 * 详情框 (2026-10-29, the user: the details in the sidebar were uncomfortable; a box beside the selected card, like a
 * design tool's properties): floats beside the selected card, group or review item and follows it as the canvas pans and
 * zooms. Not modal — no backdrop, the canvas stays live around it. `anchor` is the selection's box in the viewport's
 * pixels, `avoid` the other cards' (of the sides with room, it takes the one covering least of them); `hidden` while resizing or multi-selecting. Moving a card clears its details until the next click. Closed by its ×, Esc or a click on the
 * canvas's empty space (CanvasPage).
 */
export function CanvasDetail({ anchor, avoid, area, hidden, onClose, stacked, focusDetail, ...props }: DetailProps & { anchor: Rect | null; avoid: readonly Rect[]; area: { w: number; h: number }; hidden: boolean; onClose(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(160);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && el.offsetHeight && el.offsetHeight !== h) setH(el.offsetHeight);
  });
  const w = Math.min(BOX_W, Math.max(200, area.w - 2 * MARGIN.side));
  const place = anchor ? placeBeside(anchor, { w, h }, area, 12, MARGIN, avoid) : null;
  const off = hidden || (!stacked && !place);
  useEffect(() => {
    if (off || !focusDetail) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected && document.activeElement === document.body) before.focus({ preventScroll: true });
    };
  }, [off, focusDetail, props.selection.id]);
  return (
    <div
      ref={box}
      className="canvas-detail"
      role="region"
      aria-label="详情框"
      tabIndex={-1}
      data-side={place?.side}
      data-testid="canvas-detail"
      // Kept while out of sight (a field being typed in keeps its text), but takes no clicks.
      style={{ left: stacked ? 8 : place?.x ?? 0, top: stacked ? 48 : place?.y ?? 0, width: stacked ? Math.max(0, area.w - 16) : w, maxHeight: Math.max(160, area.h - MARGIN.top - MARGIN.bottom), visibility: off ? "hidden" : undefined }}
      aria-hidden={off || undefined}
      // The canvas below must not pan, open its menu or zoom from here.
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <button type="button" className="canvas-detail-x" aria-label="关闭详情" title="关闭（Esc）" onClick={onClose} data-testid="canvas-detail-close">
        ×
      </button>
      <DetailContent {...props} />
    </div>
  );
}

function DetailContent({ link, doc, selection, tasks, allTasks = tasks, topics = [], sessions, workspaces, profiles = [], choices = new Map(), primaryStatus, onChange, onEdit, onClearSelection, onDeleteGroup, onOpenTask, onLocateTask, keepTaskCard, onFold, folded, renderWorkflow, onDescribe, renderItem }: DetailProps) {
  const [contextTaskId, setContextTaskId] = useState<Id>();
  if (selection.kind === "group") {
    const group = doc.groups.find((g) => g.id === selection.id);
    if (!group) return null;
    return (
      <div className="side-section" role="group" aria-label="分组设置">
        <span className="side-heading">分组</span>
        <label className="stack-field">
          名称
          <KeptInput
            key={group.id + group.title}
            value={group.title}
            label="分组名称"
            onKeep={(text) => {
              const title = text.trim();
              if (title) onEdit((d) => (d.groups.find((g) => g.id === group.id)?.title === title ? d : updateGroup(d, group.id, { title })));
            }}
          />
        </label>
        <label className="stack-field">
          绑定项目
          <select value={group.workspaceId ?? ""} onChange={(e) => onChange(updateGroup(doc, group.id, { workspaceId: e.target.value || null }))}>
            <option value="">不绑定</option>
            {projectWorkspaces(workspaces).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <span className="side-note">{doc.nodes.filter((n) => n.groupId === group.id).length} 张卡片在组内</span>
        <DeleteButton title="删除分组：可以选卡片留下还是一起删" onClick={() => onDeleteGroup(group.id)} testId="side-delete-group">
          删除分组…
        </DeleteButton>
      </div>
    );
  }

  const node = doc.nodes.find((n) => n.id === selection.id);
  if (!node) return null;

  if (node.kind === "note") {
    return (
      <div className="side-section" role="group" aria-label="便签">
        <span className="side-heading">便签</span>
        <KeptInput
          key={node.id}
          multiline
          value={node.text}
          label="便签内容"
          onKeep={(text) =>
            onEdit((d) => (d.nodes.some((n) => n.id === node.id && n.kind === "note" && n.text !== text) ? { ...d, nodes: d.nodes.map((n) => (n.id === node.id ? { ...n, text } : n)) } : d))
          }
        />
        <DeleteButton
          onClick={() => {
            onChange({ ...doc, nodes: doc.nodes.filter((n) => n.id !== node.id) });
            onClearSelection();
          }}
        >
          删除便签
        </DeleteButton>
      </div>
    );
  }

  if (node.kind === "ref") {
    const target = allTasks.find((t) => t.id === node.taskId);
    const refLook = target && !target.archivedAt ? taskSessionLook(taskSessions(target, sessions)) : null;
    return (
      <div className="side-section" role="group" aria-label="引用卡片">
        <span className="side-heading">{target ? target.title || "未命名任务" : "任务不存在"}</span>
        {target ? (
          <span className="side-note">
            引用 · {target.archivedAt ? "任务已归档" : (
              <>{refLook?.label !== COLUMN_NAMES[target.column] && `${COLUMN_NAMES[target.column]} · `}<span style={{ color: refLook?.text }}>{refLook?.label ?? "未开始"}</span></>
            )} · 专题{" "}
            {topics.find((t) => t.id === target.topicId)?.title ?? "（无）"} · {taskWhere(target, workspaces)}
          </span>
        ) : (
          <span className="side-note">引用的任务已经不在了。</span>
        )}
        <span className="side-note">引用卡片只是指向任务：任务的项目和专题不变，删掉卡片也不影响任务。</span>
        {target && !target.archivedAt && <TaskDescription task={target} onDescribe={onDescribe} />}
        {target && (
          <button type="button" className="btn-ghost small" onClick={() => onOpenTask(target.id)}>
            打开任务
          </button>
        )}
        <DeleteButton
          onClick={() => {
            onChange({ ...doc, nodes: doc.nodes.filter((n) => n.id !== node.id) });
            onClearSelection();
          }}
        >
          删除引用卡片（任务不变）
        </DeleteButton>
      </div>
    );
  }

  if (node.kind === "item") return <>{renderItem?.(node)}</>;

  const task = tasks.find((t) => t.id === node.taskId);
  const archived = task ? undefined : allTasks.find((t) => t.id === node.taskId && t.archivedAt);
  if (archived) {
    return (
      <div className="side-section" role="group" aria-label="任务详情">
        <span className="side-heading">{archived.title || "未命名任务"}</span>
        <span className="side-note">已归档 · 只读 · {taskWhere(archived, workspaces)}</span>
        {archived.description && <p className="side-desc-text">{archived.description}</p>}
        <button type="button" className="btn-ghost small" onClick={() => onOpenTask(archived.id)}>
          打开任务（只读）
        </button>
        <DeleteButton
          icon="off"
          title="只拿掉卡片：任务仍是归档状态"
          onClick={() => {
            onChange({ ...doc, nodes: doc.nodes.filter((n) => n.id !== node.id) });
            onClearSelection();
          }}
        >
          从画布上拿掉
        </DeleteButton>
      </div>
    );
  }
  if (!task) return null;
  const ownSessions = taskSessions(task, sessions);
  const look = taskSessionLook(ownSessions);
  const statusPill: DetailPrimaryStatus = primaryStatus ?? (look
    ? { label: look.label, tone: look.label === "出错" || look.label === "被中断" ? "error" : look.label === "运行中" ? "running" : look.label === "待批准" || look.label === "等你回答" || look.label === "待审阅" ? "attention" : "idle", pulse: look.label === "运行中" }
    : { label: COLUMN_NAMES[task.column], tone: task.column === "done" ? "ok" : task.column === "review" ? "attention" : "idle" });
  const title = (id: Id) => allTasks.find((t) => t.id === id)?.title || "未命名任务";
  const before = doc.edges.filter((e) => e.to === task.id);
  const manager = task.managerTaskId ? allTasks.find((t) => t.id === task.managerTaskId) : undefined;
  const waitingSessions = !task.remote ? ownSessions.filter((item) => !item.archivedAt && (item.status === "awaiting-approval" || item.status === "awaiting-answer")) : [];
  const hasContext = !task.remote && !!(task.lead || task.contextHint || task.managerTaskId);
  // Keep the entry visible; the same save guard explains duplicates and the exact cycle path.

  return (
    <div className="side-section canvas-detail-task" role="group" aria-label="任务详情">
      <div className="canvas-detail-head">
        <span className="side-heading">{task.title || "未命名任务"}</span>
        <div className="canvas-detail-status-row">
          <span className="canvas-detail-status-pill" data-tone={statusPill.tone} data-pulse={statusPill.pulse ? "true" : undefined}>
            <span className="canvas-detail-status-dot" aria-hidden="true" />
            {statusPill.label}
          </span>
          <span className="canvas-detail-where" title={taskWhere(task, workspaces)}>{taskWhere(task, workspaces)}</span>
        </div>
        {!renderWorkflow && profiles.length > 0 && (
          <div className="canvas-detail-models">
            <TaskModels sessions={ownSessions} profiles={profiles} choices={task.remote ? new Map() : choices} planned={task.plannedModel} />
          </div>
        )}
        <div className="canvas-detail-meta-row">
          <TaskDescription task={task} onDescribe={onDescribe} />
          {hasContext && (
            <button type="button" className="link-btn canvas-detail-context-btn" aria-expanded={contextTaskId === task.id} onClick={() => setContextTaskId(contextTaskId === task.id ? undefined : task.id)}>
              共同需求详情
            </button>
          )}
        </div>
        {contextTaskId === task.id && <TaskContext link={link} task={task} tasks={allTasks} session={latestMainSession(sessions, task.id) ?? null} onDismiss={() => setContextTaskId(undefined)} />}
      </div>

      <div className="canvas-detail-body">
        {waitingSessions.map((item) => (
          <button key={item.id} type="button" className="canvas-detail-action-banner" data-tone="attention" onClick={() => onOpenTask(task.id, item.id)}>
            <span className="canvas-detail-action-main">
              <strong>{item.status === "awaiting-approval" ? "处理原生审批" : "回答会话问题"}</strong>
              <span className="canvas-detail-action-sub">{item.title || "原会话"} · 去任务页处理</span>
            </span>
            <span className="canvas-detail-action-arrow" aria-hidden="true">→</span>
          </button>
        ))}

        {renderWorkflow}

        {/* 画布详情框里的归属只做只读显示，不提供下拉编辑（2026-12-25 用户定）；改归属统一在任务页进行。 */}
        {task.managerTaskId && (
          <div className="canvas-detail-manager" data-testid="task-management">
            <span className="canvas-detail-manager-label">上级主控</span>
            {manager ? (
              <button type="button" className="link-btn canvas-detail-manager-link" onClick={() => (onLocateTask ? onLocateTask(manager.id) : onOpenTask(manager.id))}>
                {manager.title || "未命名主控"}
              </button>
            ) : (
              <span className="side-note">主控不可用</span>
            )}
          </div>
        )}

        {/* 画布详情框里的前置任务只做只读展示，不允许手动增删（2026-12-25 用户定）。 */}
        {before.length > 0 && (
          <div className="canvas-detail-deps">
            <span className="side-subheading">前置任务</span>
            {before.map((e) => (
              <div key={e.id} className="dep-row" data-testid="dependency">
                {onLocateTask ? <button type="button" className="link-btn name" onClick={() => onLocateTask(e.from)}>{title(e.from)}</button> : <span className="name">{title(e.from)}</span>}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="canvas-detail-foot">
        <button type="button" className="btn-ghost small canvas-detail-foot-primary" onClick={() => onOpenTask(task.id)}>
          打开任务
        </button>
        {keepTaskCard ? (
          <button type="button" className="btn-ghost small" onClick={onFold ?? (() => onOpenTask(task.id))}>
            {onFold ? folded ? "展开分支" : "收起分支" : "打开任务处理归属或归档"}
          </button>
        ) : (
          <DeleteButton
            icon="off"
            title="只拿掉卡片：任务仍在专题里，依赖也保留；在任务页可以再放回来"
            onClick={() => {
              onChange({ ...doc, nodes: doc.nodes.filter((n) => n.id !== node.id) });
              onClearSelection();
            }}
          >
            从画布上拿掉（任务不变）
          </DeleteButton>
        )}
      </div>
    </div>
  );
}

/** The task's description, and the way to write it. */
function TaskDescription({ task, onDescribe }: { task: Task; onDescribe?: ((taskId: Id) => void) | undefined }) {
  return (
    <div className="side-desc" data-testid="side-description">
      {task.description ? <p className="side-desc-text" title={task.description}>{task.description}</p> : !onDescribe && <span className="side-note">还没有说明。</span>}
      {onDescribe && (
        <button type="button" className="link-btn" onClick={() => onDescribe(task.id)}>
          {task.description ? "编辑说明" : "添加说明"}
        </button>
      )}
    </div>
  );
}

/**
 * A field whose text is kept as it is typed (2026-10-15: a note typed in the sidebar was lost when the next click on the
 * canvas swapped the sidebar before the field lost focus): a note while typing pauses, and on blur or when the field
 * goes away; a single line (a group's name) on blur, Enter, or going away. Esc in the 详情框 leaves the field (kept, as a
 * click elsewhere would) before a second Esc closes the box.
 */
function KeptInput({ value, label, multiline, onKeep }: { value: string; label: string; multiline?: boolean; onKeep(text: string): void }) {
  const pending = useRef<string | null>(null);
  const timer = useRef(0);
  const keep = useRef(onKeep);
  keep.current = onKeep;
  const flush = () => {
    window.clearTimeout(timer.current);
    const text = pending.current;
    pending.current = null;
    if (text !== null && text !== value) keep.current(text);
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => flushRef.current(), []);
  const change = (text: string) => {
    pending.current = text;
    window.clearTimeout(timer.current);
    if (multiline) timer.current = window.setTimeout(() => flushRef.current(), 500);
  };
  return multiline ? (
    <textarea className="side-textarea" aria-label={label} defaultValue={value} rows={6} onChange={(e) => change(e.target.value)} onBlur={flush} />
  ) : (
    <input className="field" aria-label={label} defaultValue={value} onChange={(e) => change(e.target.value)} onBlur={flush} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
  );
}
