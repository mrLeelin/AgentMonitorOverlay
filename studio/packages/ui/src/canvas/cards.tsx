import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { CARD_H_DESC, LAYOUT, managementHeight, taskCardSize, taskWhere, type CanvasNode, type ModelProfile, type ProfileChoices, type Session, type SessionStatus, type Task, type TaskColumn, type TaskWorkflowSummaryRow, type Topic, type Workspace } from "@amo-studio/protocol";
import { COLUMN_NAMES, needsPerson, relativeTime, SESSION_LOOK, taskSessionLook, taskSessions, taskStatus, type StatusLook } from "../lib/status.js";
import type { ContextHint } from "./useContextHints.js";
import { TaskRunner } from "../board/TaskRunner.js";
import { taskSurface } from "../board/botMaterials.js";
import { botSurface } from "../bots/botSurface.js";
import { TaskModels } from "../lib/TaskModels.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { HolderBadge, RouteDeclineMark } from "../task/HolderTag.js";
import { executionHolder } from "../task/holder.js";

// The canvas's cards (stage 16 split out of CanvasPage.tsx): a task of the topic, a reference to another topic's task,
// and a note. A task's description shows on its card (two lines); a colour mark is its outline (data-color).

export const CARD_W = LAYOUT.card.w;
export const CARD_H = LAYOUT.card.h;
export { CARD_H_DESC, managementHeight, taskCardSize };
export const NOTE_W = 180;
export const NOTE_H = 90;

export function refCardSize(node: CanvasNode, task: Task | undefined) {
  return { w: node.size?.w ?? CARD_W, h: Math.max(node.size?.h ?? (task?.description && !task.archivedAt ? CARD_H_DESC : CARD_H), CARD_H) };
}

/**
 * The smallest a card may be dragged to: a task or reference card keeps its title, status and model (the
 * description gives way first), a note at least two lines.
 */
export const CARD_MIN = { w: 140, h: CARD_H };
export const NOTE_MIN = { w: 120, h: 56 };
/** A description line on a task or reference card; CARD_H reserves its title, status and model. */
const DESC_LINE = 17;
/** A note's line when it has a size (its text is cut to the lines that fit, with an ellipsis). */
const NOTE_LINE = 18;

/** How many description lines fit a card dragged to `h` (2 at the card's own size); 0 hides the description. */
export const descLines = (h: number) => Math.max(0, Math.floor((h - CARD_H) / DESC_LINE));

interface CardEvents {
  selected: boolean;
  /** 画布审阅: the card has an open question or remark on it (highlighted). */
  flag?: "question" | "note";
  /** 连线's four side handles (2026-10-19). */
  handles?: ReactNode;
  onMouseDown(e: ReactMouseEvent): void;
  onContextMenu(e: ReactMouseEvent): void;
}

interface CardModels {
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
}

const COLUMN_LOOK: Partial<Record<TaskColumn, StatusLook>> = {
  todo: { ...SESSION_LOOK.idle, label: COLUMN_NAMES.todo },
  review: SESSION_LOOK["awaiting-review"],
  done: { label: COLUMN_NAMES.done, dot: "var(--nebula-accepted)", text: "var(--canvas-done-text)" },
};

function cardColumnLook(column: TaskColumn | undefined, status: SessionStatus | null) {
  if (column && (!status || status === "idle" || status === "completed")) return COLUMN_LOOK[column];
}

export function TaskCard({ node, task, sessions, profiles, choices, workspaces, selected, flag, linking, handles, onOpen, onDetails, onMouseDown, onContextMenu, onMouseEnter, onMouseLeave, manager, management, dimmed, hoverDimmed, hoverFocused, radarActive, pingKind, onLocateManager, contextHint, runLabel, deliveryLabel, waitingOn, blocker, branchProgress, flowState }: CardEvents & CardModels & { node: CanvasNode; task: Task; sessions: readonly Session[]; workspaces: readonly Workspace[]; linking: boolean; onOpen(): void; onDetails?(): void; onMouseEnter?(): void; onMouseLeave?(): void; manager?: Task; management?: { directLeadCount: number; workerCount: number; pending: number; toggle?: () => void; progress?: { done: number; total: number } }; dimmed?: boolean; hoverDimmed?: boolean; hoverFocused?: boolean; radarActive?: boolean; pingKind?: "running" | "review"; onLocateManager?(): void; contextHint?: ContextHint; runLabel?: string; deliveryLabel?: string; waitingOn?: string; blocker?: TaskWorkflowSummaryRow["checkBlocker"]; branchProgress?: TaskWorkflowSummaryRow["branchProgress"] & { running: number }; flowState?: string }) {
  const own = taskSessions(task, sessions);
  const status = taskStatus(own);
  const sessionLook = taskSessionLook(own, status);
  const branchIssue = !task.archivedAt && !deliveryLabel && !waitingOn && (!status || status === "idle" || status === "completed") ? branchProgress?.firstBlocker : undefined;
  const issue = blocker || branchIssue;
  const workflowLabel = issue ? "验收受阻" : waitingOn || deliveryLabel;
  const totals = branchProgress && `${branchProgress.accepted}/${branchProgress.total} 已验收 · ${branchProgress.running} 执行中`;
  const gaps = branchProgress?.blocked ? `${branchProgress.blocked} 受阻${branchProgress.unverified ? ` · ${branchProgress.unverified} 项未验证` : ""}` : "";
  const progressTitle = [runLabel, totals, gaps, branchProgress?.firstBlocker?.message, management?.pending && `${management.pending} 项待确认`].filter(Boolean).join("\n");
  const columnLook = workflowLabel ? undefined : cardColumnLook(task.column, status);
  const look = columnLook ?? sessionLook;
  const live = own.filter((s) => !s.archivedAt).length;
  const where = taskWhere(task, workspaces);
  // An archived task keeps its card (2026-10-22): greyed, marked 已归档, so its links and dependencies still make sense.
  const archived = !!task.archivedAt;
  const showHolder = !archived && (executionHolder(task) || task.holderSwitch);
  const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const size = taskCardSize(node, task);
  const lines = node.size ? descLines(size.h - managementHeight(task)) : 2;
  const role = archived ? undefined : task.lead ? (task.managerTaskId ? "lead" : "master") : "worker";
  const returned = !archived && flowState === "returned";
  const cardStatus = archived ? "archived"
    : status === "running" ? "running"
    : status === "error" || status === "interrupted" ? "error"
    : issue ? "blocked"
    : flowState === "submitted" || deliveryLabel?.includes("待验收") ? "submitted"
    : waitingOn || deliveryLabel === "待你验收" || needsPerson(status) ? "waiting"
    : returned ? "returned"
    : flowState === "accepted" || deliveryLabel === "已验收" || task.column === "done" ? "accepted"
    : columnLook && task.column === "review" ? "waiting" : "idle";
  return (
    <div
      className={`canvas-card${archived ? " is-archived" : ""}${selected ? " selected" : ""}${linking ? " link-target" : ""}${dimmed ? " management-dimmed" : ""}${hoverDimmed ? " nebula-dimmed" : ""}${hoverFocused ? " nebula-focused" : ""}`}
      style={{ left: node.pos.x, top: node.pos.y, width: size.w, height: size.h }}
      role="button"
      tabIndex={0}
      aria-label={task.title || "未命名任务"}
      data-testid="canvas-card"
      {...taskSurface(task, [where, workflowLabel || look?.label, management?.pending && `${management.pending} 项待确认`].filter(Boolean).join(" · "))}
      data-bot-lasso=""
      data-node-id={node.id}
      data-group-id={node.groupId ?? ""}
      data-color={node.color}
      data-callout={flag}
      data-role={role}
      data-folded={management?.progress ? "true" : undefined}
      data-status={cardStatus}
      data-radar-active={radarActive ? "true" : undefined}
      data-ping={pingKind}
      data-sessions-archived={!live && own.length > 0 ? "true" : undefined}
      data-returned={returned ? "true" : undefined}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onDoubleClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") onOpen();
        if (e.key === " " && onDetails) { e.preventDefault(); onDetails(); }
      }}
    >
      {!archived && <span className="canvas-card-beam" aria-hidden="true" />}
      {!archived && <span className="canvas-card-accent" aria-hidden="true" />}
      {management?.toggle && !archived && (
        <button type="button" className="canvas-fold" aria-expanded={!management.progress} title={management.progress ? "展开分支" : "收起分支"}
          onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); management.toggle?.(); }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d={management.progress ? "M3 6l5 5 5-5" : "M3 10l5-5 5 5"} /></svg>
        </button>
      )}
      <span className="canvas-card-title">
        {archived && (
          <span className="archived-mark" title="任务已归档：打开只能查看，在任务页「恢复任务」可放回看板" data-testid="canvas-card-archived">
            已归档
          </span>
        )}
        {task.lead && !archived && !term && (
          <span className={`lead-badge${!task.managerTaskId ? " root-lead-badge" : ""}`} title={!task.managerTaskId ? "总主控：管理树的最顶层主控，汇总下辖任务的交付" : "主控：管理明确归属的下辖任务"} data-testid="lead-badge">
            {task.managerTaskId ? "主控" : "总主控"}
          </span>
        )}
        {task.title || "未命名任务"}
      </span>
      <span className="canvas-card-meta" title={issue?.message || (showHolder ? where : undefined)}>
        {archived ? (
          <span>{[where, task.archivedAt ? `${relativeTime(task.archivedAt)}归档` : ""].filter(Boolean).join(" · ")}</span>
        ) : (
          <>
            <span className="dot" style={{ background: issue ? "var(--nebula-blocked)" : look?.dot ?? "var(--muted-dot)" }} />
            <span style={{ color: issue ? "var(--nebula-blocked)" : look?.text ?? "var(--text-dim)" }} title={issue?.message || workflowLabel || (columnLook ? sessionLook?.label : undefined)}>{term && task.holderRemoved && task.column !== "done" ? task.column === "review" ? "待验收" : "待接手" : workflowLabel || look?.label || "未开始"}</span>
            {status === "running" && <TaskRunner sessions={own} />}
            <RouteDeclineMark task={task} />
            {showHolder && <HolderBadge task={task} profiles={profiles} size={14} />}
            <span className="canvas-card-where" title={issue?.message || where}><span>· {issue?.criterion || [where, !term && live ? `${live} 个会话` : ""].filter(Boolean).join(" · ")}</span></span>
            {contextHint && <span className="canvas-context-hint" data-testid="canvas-context-hint" title={contextHint.detail}>{contextHint.label}</span>}
          </>
        )}
      </span>
      <TaskModels sessions={own} profiles={profiles} choices={task.remote ? new Map() : choices} planned={task.plannedModel} />
      {task.managerTaskId && <button type="button" className="link-btn canvas-manager" title="定位直属主控" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); onLocateManager?.(); }}>直属：{manager?.title || "主控不可用"}</button>}
      {task.lead && management && <span className="canvas-management-summary" data-testid="canvas-management-summary" title={progressTitle}>
        {term && <span className="canvas-lead-identity"><BotAvatar botId={task.holderRemoved ? null : term.botId} name={term.name} avatar={term.avatar} size={14} /><span title={term.name}>{task.holderRemoved && "原"}{task.managerTaskId ? "中控" : "总主控"} · {term.name}</span>{branchProgress && management.pending > 0 && <strong>{management.pending} 项待确认</strong>}</span>}
        {branchProgress && !archived ? <>
          <span className="canvas-branch-counts">{totals}{branchProgress.blocked > 0 && <span> · {branchProgress.blocked} 受阻</span>}</span>
          {!term && <span className="canvas-branch-detail">
            {management.progress && <progress aria-label="下辖任务验收进度" value={branchProgress.accepted} max={branchProgress.total} />}
            <span className="canvas-branch-counts">{branchProgress.unverified > 0 ? <span>{branchProgress.unverified} 项未验证 · </span> : runLabel ? `${runLabel} · ` : ""}{management.pending} 项待确认</span>
          </span>}
        </> : management.progress ? <span className="canvas-fold-progress">
          <progress aria-label="执行卡完成进度" value={management.progress.done} max={management.progress.total || 1} />
          {management.progress.done}/{management.progress.total} 执行卡完成 · {management.pending} 项待确认
        </span> : runLabel ? `${runLabel} · ${management.pending} 项待确认` : <>直属主控 {management.directLeadCount} · 下辖执行 {management.workerCount}<br />待确认 {management.pending} 项</>}
      </span>}
      {!management?.progress && task.description && lines > 0 && (
        <span className="canvas-card-desc" title={task.description} style={lines !== 2 ? { WebkitLineClamp: lines } : undefined} data-testid="canvas-card-desc">
          {task.description}
        </span>
      )}
      {status === "running" && !archived && <span className="canvas-card-wave" aria-hidden="true" />}
      {handles}
    </div>
  );
}

export function RefCard({ node, target, topics, sessions, profiles, choices, workspaces, selected, flag, handles, onOpen, onMouseDown, onContextMenu }: CardEvents & CardModels & { node: CanvasNode; target: Task | undefined; topics: readonly Topic[]; sessions: readonly Session[]; workspaces: readonly Workspace[]; onOpen(): void }) {
  const gone = !target ? "任务不存在" : target.archivedAt ? "任务已归档" : "";
  const own = target && !gone ? taskSessions(target, sessions) : [];
  const refStatus = taskStatus(own);
  const sessionLook = taskSessionLook(own, refStatus);
  const columnLook = cardColumnLook(target?.column, refStatus);
  const refLook = columnLook ?? sessionLook;
  const home = target ? `${topics.find((t) => t.id === target.topicId)?.title ?? "不在专题里"} / ${taskWhere(target, workspaces)}` : "";
  const described = !gone && target?.description;
  const size = refCardSize(node, target);
  const lines = node.size ? descLines(size.h) : 2;
  return (
    <div
      className={`canvas-card canvas-ref${gone ? " gone" : ""}${selected ? " selected" : ""}`}
      style={{ left: node.pos.x, top: node.pos.y, width: size.w, height: size.h }}
      role="button"
      tabIndex={0}
      aria-label={`引用 ${target?.title || "未命名任务"}`}
      title={gone ? "引用的任务已不在了；删掉这张卡片即可" : "引用卡片：任务属于别的专题，删掉卡片不影响任务"}
      data-testid="canvas-ref"
      {...(target && taskSurface(target, home))}
      data-bot-lasso=""
      data-node-id={node.id}
      data-group-id={node.groupId ?? ""}
      data-color={node.color}
      data-callout={flag}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
      onDoubleClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
    >
      <span className="canvas-card-title">
        <span className="ref-mark">引用</span>
        {gone && target ? `${gone} · ${target.title || "未命名任务"}` : gone || target?.title || "未命名任务"}
      </span>
      <span className="canvas-card-meta">
        {!gone && <span className="dot" style={{ background: refLook?.dot ?? "var(--muted-dot)" }} />}
        {!gone && <span style={{ color: refLook?.text ?? "var(--text-dim)" }} title={columnLook ? sessionLook?.label : undefined}>{refLook?.label ?? "未开始"}</span>}
        {refStatus === "running" && <TaskRunner sessions={own} />}
        <span className="ref-home">{gone ? "可以删掉这张卡片" : `· ${home}`}</span>
      </span>
      {!gone && <TaskModels sessions={own} profiles={profiles} choices={target?.remote ? new Map() : choices} planned={target?.plannedModel} />}
      {described && lines > 0 && (
        <span className="canvas-card-desc" title={target.description} style={lines !== 2 ? { WebkitLineClamp: lines } : undefined}>
          {target.description}
        </span>
      )}
      {handles}
    </div>
  );
}

export function NoteCard({ node, selected, flag, handles, onMouseDown, onContextMenu, onEdit }: CardEvents & { node: Extract<CanvasNode, { kind: "note" }>; onEdit(): void }) {
  // Its own size grows with the text; dragged to a size (2026-10-29), the text is cut to the lines that fit.
  const size = node.size;
  const lines = size ? Math.max(1, Math.floor((size.h - 20) / NOTE_LINE)) : null;
  return (
    <div
      className={`canvas-note${size ? " is-sized" : ""}${selected ? " selected" : ""}`}
      style={size ? { left: node.pos.x, top: node.pos.y, width: size.w, height: size.h } : { left: node.pos.x, top: node.pos.y, width: NOTE_W, minHeight: NOTE_H }}
      data-testid="canvas-note"
      {...(node.text.trim() && botSurface(() => ({ kind: "text", key: node.id, title: "画布便签", text: node.text, hint: "松手整理便签" })))}
      data-bot-lasso=""
      data-node-id={node.id}
      data-group-id={node.groupId ?? ""}
      data-color={node.color}
      data-callout={flag}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
      onDoubleClick={onEdit}
    >
      {lines ? (
        <span className="canvas-note-text" style={{ WebkitLineClamp: lines }} title={node.text || undefined}>
          {node.text || <span className="dim">空便签，双击或在侧栏编辑</span>}
        </span>
      ) : (
        node.text || <span className="dim">空便签，双击或在侧栏编辑</span>
      )}
      {handles}
    </div>
  );
}
