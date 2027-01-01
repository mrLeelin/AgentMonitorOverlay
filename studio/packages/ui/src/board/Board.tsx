import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { AppWindow, Users, Zap } from "lucide-react";
import { GorillaCardDialog } from "../teamtasks/GorillaCardDialog.js";
import { QueueCount, QueueDialog, QueueStatus, useQueuePopup, useResourceQueues } from "../resources/ResourceQueue.js";
import { useWorkbenchEntry } from "../lib/features.js";
import type { ResourceQueueEntry } from "@amo-studio/protocol";
import { TASK_COLUMNS, taskProject, type GorillaBoardReference, type ModelProfile, type ProfileChoices, type Session, type StudioBot, type Task, type TaskColumn, type Topic, type Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { copyStatus, type CopyStatus } from "../remote/remote.js";
import { COLUMN_NAMES, relativeTime, SESSION_LOOK, taskSessions, taskStatus } from "../lib/status.js";
import { ArchiveIcon } from "../task/Archived.js";
import { ArchivedTasks } from "./ArchivedTasks.js";
import { RecoveryCenter } from "./RecoveryCenter.js";
import { Outcomes } from "../bots/Outcomes.js";
import { ProjectOutcomes } from "../bots/OutcomeLibrary.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useBots } from "../bots/roster.js";
import { KindIcon } from "./KindIcon.js";
import { setFoldLeadTrees, setGroupByTopic, useFoldLeadTrees, useGroupByTopic } from "./prefs.js";
import { dutyOfTask, useDuty } from "../duty/duty.js";
import { useBoardSelection } from "./useBoardSelection.js";
import { useMarkReviewSeen, useReviewUnseen } from "./reviewSeen.js";
import { TaskRunner } from "./TaskRunner.js";
import { useChoicesFor } from "../lib/choices.js";
import { taskModelSource } from "../lib/task-models.js";
import { TaskModels } from "../lib/TaskModels.js";
import { Mark } from "../chat/pickers.js";
import { boardCardSessions, boardProgressLook, boardSessionCapsules, boardStatusSummary } from "./cardSessions.js";
import { showToast } from "../lib/toast.js";
import { RootDeliveryReviewDialog, useRootDelivery } from "../task/RootDeliveryReview.js";
import { useStoredIds } from "../lib/storedIds.js";
import { usePrerequisites, waitingTitles, WAITING_HINT } from "../task/prerequisites.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { buildRootLeadSummaries, type RootLeadSummary } from "./leadTree.js";
import { LeadCommandModal, LeadSegBar } from "./LeadCommandModal.js";
import { rectFromDom, type RectBox } from "./leadCardMotion.js";
import { taskSurface, topicSurface } from "./botMaterials.js";

/** What the board shows: everything, one topic's tasks, or one project's. Archived tasks are never on the board. */
export type Scope = { kind: "all" } | { kind: "topic"; id: string } | { kind: "workspace"; id: string };

export function inScope(task: Task, scope: Scope): boolean {
  if (task.archivedAt) return false;
  if (scope.kind === "all") return true;
  if (scope.kind === "topic") return task.topicId === scope.id;
  return task.workspaceId === scope.id;
}

/** A column's cards under their topics (2026-10-19, 按专题分组): topics in the order their newest card comes, none last. */
export function topicGroups(cards: readonly Task[], topics: readonly Topic[]): Array<{ topic: Topic | null; tasks: Task[] }> {
  const groups = new Map<string, { topic: Topic | null; tasks: Task[] }>();
  const none: Task[] = [];
  for (const task of cards) {
    const topic = task.topicId ? topics.find((t) => t.id === task.topicId) : undefined;
    if (!topic) {
      none.push(task);
      continue;
    }
    const g = groups.get(topic.id);
    if (g) g.tasks.push(task);
    else groups.set(topic.id, { topic, tasks: [task] });
  }
  return [...groups.values(), ...(none.length ? [{ topic: null, tasks: none }] : [])];
}

interface BoardProps {
  botsEnabled: boolean;
  teamTasksEnabled?: boolean;
  tasks: readonly Task[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  profiles: readonly ModelProfile[];
  scope: Scope;
  onOpen(task: Task, sessionId?: string): void;
  onOpenCanvas?(task: Task): void;
  onNew?(column: "todo" | "doing"): void;
  /** A card dropped on another column (the person moves cards; agents never do). */
  onMove?(task: Task, column: TaskColumn): Promise<Task>;
  /** Unread mail and open decisions per task id. */
  mail?: ReadonlyMap<string, number>;
  decisions?: ReadonlyMap<string, number>;
  /** Checklist progress per task id (tasks made from a pack template). */
  checklist?: ReadonlyMap<string, { done: number; total: number }>;
  /** 归档已完成: 归档 at the right of the 完成 column's head archives its cards, the one on a topic group's head that group's (2026-10-28; a right-click menu before). */
  onArchive?(tasks: readonly Task[]): void;
  link: HostLink;
}

type CardMove = { column: TaskColumn; updatedAt: string; saved?: Task };

const topicGroupKey = (column: TaskColumn, topicId?: string | null) => `${column}:${topicId ?? ""}`;

/** Four columns; the person moves cards (drag a card onto another column), agents never do. */
export function Board({ tasks, sessions, workspaces, topics, profiles, botsEnabled, teamTasksEnabled = false, scope, onOpen, onOpenCanvas, onNew, onMove, mail, decisions, checklist, onArchive, link }: BoardProps) {
  const bots = useBots(link, botsEnabled);
  const botsById = useMemo(() => new Map(bots.map(bot => [bot.id, bot])), [bots]);
  const [gorillaRefs, setGorillaRefs] = useState<Record<string, GorillaBoardReference>>({});
  const [original, setOriginal] = useState<GorillaBoardReference | null>(null);
  useEffect(() => {
    if (!teamTasksEnabled) { setGorillaRefs({}); setOriginal(null); return; }
    let live = true;
    void call(link, "GET /api/team-board/local/references").then(
      (value) => { if (live) setGorillaRefs(value); },
      () => undefined,
    );
    return () => { live = false; };
  }, [link, teamTasksEnabled, tasks.length]);
  const prerequisites = usePrerequisites(link);
  const unity = useWorkbenchEntry("unity");
  const queues = useResourceQueues(link, unity);
  const popup = useQueuePopup();
  const [moves, setMoves] = useState<ReadonlyMap<string, CardMove>>(new Map());
  // The PATCH response and the live task update travel separately. Keep the saved position until the board catches up.
  useEffect(() => {
    if (!moves.size) return;
    const caughtUp = [...moves].filter(([id, move]) => {
      const task = tasks.find((t) => t.id === id);
      return !task || task.archivedAt || (move.saved && task.updatedAt >= move.saved.updatedAt);
    });
    if (!caughtUp.length) return;
    setMoves((current) => {
      const next = new Map(current);
      for (const [id, move] of caughtUp) if (next.get(id) === move) next.delete(id);
      return next;
    });
  }, [moves, tasks]);
  const visible = tasks.filter((t) => inScope(t, scope)).map((task) => {
    const move = moves.get(task.id);
    if (!move) return task;
    if (!move.saved) return { ...task, column: move.column, updatedAt: move.updatedAt };
    if (task.updatedAt >= move.saved.updatedAt) return task;
    return { ...task, column: move.saved.column, updatedAt: move.saved.updatedAt, reviewEnteredAt: move.saved.reviewEnteredAt };
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // 按专题分组: wherever the board holds more than one topic's tasks (not in a topic's own board).
  const groupOn = useGroupByTopic();
  const canGroup = scope.kind !== "topic";
  const grouped = canGroup && groupOn;
  // 收拢主控下辖卡 (2026-12-14): fold managed sub-leads and execution cards under their root lead card.
  const foldLeads = useFoldLeadTrees();
  const { summaries: leadSummaries, foldedIds } = useMemo(
    () => buildRootLeadSummaries(visible, tasks, sessions, decisions, mail),
    [visible, tasks, sessions, decisions, mail],
  );
  const hasFoldableLeads = foldedIds.size > 0;
  const boardVisible = foldLeads && hasFoldableLeads ? visible.filter((t) => !foldedIds.has(t.id)) : visible;
  const [leadModal, setLeadModal] = useState<{ id: string; sourceRect: RectBox | null; seq: number } | null>(null);
  const leadModalRef = useRef(leadModal);
  leadModalRef.current = leadModal;
  const [recalledLeadId, setRecalledLeadId] = useState<string | null>(null);
  const recallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (recallTimerRef.current) clearTimeout(recallTimerRef.current);
  }, []);
  const openLeadModal = useCallback((taskId: string, sourceRect: RectBox | null) => {
    setRecalledLeadId((cur) => (cur === taskId ? null : cur));
    setLeadModal((cur) => ({ id: taskId, sourceRect, seq: (cur?.seq ?? 0) + 1 }));
  }, []);
  const activeLeadSeq = leadModal?.seq ?? 0;
  // Esc 也会清空看板选区，保持回调稳定，避免在同一次按键中重新绑定指挥舱的监听器。
  const closeLeadModal = useCallback((recalled = false) => {
    const cur = leadModalRef.current;
    if (!cur || cur.seq !== activeLeadSeq) return;
    setLeadModal(null);
    if (recalled) {
      const closedId = cur.id;
      setRecalledLeadId(closedId);
      if (recallTimerRef.current) clearTimeout(recallTimerRef.current);
      recallTimerRef.current = setTimeout(() => {
        setRecalledLeadId((id) => (id === closedId ? null : id));
      }, 280);
    }
  }, [activeLeadSeq]);
  const activeLeadSummary = leadModal ? leadSummaries.get(leadModal.id) : null;
  const waitingByTask = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!activeLeadSummary) return map;
    for (const item of activeLeadSummary.items) {
      if (item.task.column === "todo") {
        const titles = waitingTitles(prerequisites, item.task.id, tasks);
        if (titles.length) map.set(item.task.id, titles);
      }
    }
    return map;
  }, [activeLeadSummary, prerequisites, tasks]);
  const collapsedGroups = useStoredIds("amo.boardCollapsedTopicGroups");
  const topicIds = new Set(topics.map((topic) => topic.id));
  const shown = grouped && collapsedGroups.ids.length ? boardVisible.filter((task) => {
    const topicId = task.topicId && topicIds.has(task.topicId) ? task.topicId : null;
    return !collapsedGroups.has(topicGroupKey(task.column, topicId));
  }) : boardVisible;
  const choiceTasks = activeLeadSummary ? [...shown, ...activeLeadSummary.items.map((i) => i.task)] : shown;
  const choices = useChoicesFor(link, choiceTasks.filter((t) => !t.remote).flatMap((t) => {
    const own = taskSessions(t, sessions);
    const visible = boardCardSessions(own);
    if (visible.length) return visible.map(s => s.profileId);
    const source = taskModelSource(own, t.plannedModel);
    return source ? [source.profileId] : [];
  }));
  const [dragging, setDragging] = useState<readonly Task[]>([]);
  const [reviewId, setReviewId] = useState<string>();
  const reviewTask = tasks.find(t => t.id === reviewId && !t.archivedAt && !t.remote && t.finalDelivery);
  const [over, setOver] = useState<TaskColumn | null>(null);
  const selection = useBoardSelection(`${scope.kind}:${"id" in scope ? scope.id : ""}`, onMove ? shown.filter((t) => !t.remote).map((t) => t.id) : []);
  const canMove = (task: Task) => !!onMove && !task.remote && !moves.has(task.id);
  const moveCards = (cards: readonly Task[], column: TaskColumn) => {
    if (!onMove || !cards.length) return;
    if (column === "done") {
      const strict = cards.filter(t => t.finalDelivery && (t.finalDelivery.pendingId || t.finalDelivery.reopenedId));
      if (strict.length) {
        if (cards.length === 1) return setReviewId(strict[0]!.id);
        showToast({ key: "board-strict-review", text: `${strict.length} 项交付需要逐项验收，已保留在待审阅。` });
        cards = cards.filter(t => !strict.includes(t));
        if (!cards.length) return;
      }
    }
    const move: CardMove = { column, updatedAt: new Date().toISOString() };
    setMoves((current) => {
      const next = new Map(current);
      for (const task of cards) next.set(task.id, move);
      return next;
    });
    const settle = (id: string, saved?: Task) => setMoves((current) => {
      if (current.get(id) !== move) return current;
      const next = new Map(current);
      if (saved) next.set(id, { ...move, saved });
      else next.delete(id);
      return next;
    });
    for (const task of cards) {
      void onMove(task, column).then((saved) => settle(task.id, saved), (error: unknown) => {
        settle(task.id);
        const text = error instanceof HostApiError ? error.message : "移动任务失败，请重试。";
        showToast({ key: "board-move:" + text, text, error: true });
      });
    }
  };
  const archive = (list: readonly Task[]) => {
    if (list.length) onArchive?.(list);
  };
  const card = (task: Task) => {
    const leadSummary = foldLeads ? (leadSummaries.get(task.id) ?? null) : null;
    const content = <TaskCard
      key={task.id}
      resources={queues.entries.filter(e => e.taskId === task.id || leadSummary?.hiddenIds.has(e.taskId))}
      onQueue={popup.open}
      task={task}
      botsById={botsById}
      sessions={taskSessions(task, sessions)}
      profiles={profiles}
      choices={task.remote ? new Map() : choices}
      waitingOn={task.column === "todo" ? waitingTitles(prerequisites, task.id, tasks) : []}
      scope={scope}
      grouped={grouped}
      workspaces={workspaces}
      topics={topics}
      selected={selection.selected.has(task.id)}
      leadSummary={leadSummary}
      onReview={() => setReviewId(task.id)}
      onOpenLeadModal={(sourceRect) => openLeadModal(task.id, sourceRect)}
      onOpen={(t, event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) {
          if (!onMove || t.remote) return;
          const next = new Set(selection.selected);
          if (next.has(t.id)) next.delete(t.id);
          else next.add(t.id);
          selection.setSelected(next);
        } else onOpen(t);
      }}
      // A copy of a remote task has the column its own computer gives it.
      draggable={canMove(task)}
      onDragStart={(event) => {
        const moving = selection.selected.has(task.id) ? shown.filter((t) => selection.selected.has(t.id) && canMove(t)) : [task];
        selection.setSelected(new Set(moving.map((t) => t.id)));
        setDragging(moving);
        if (moving.length > 1) {
          const badge = document.createElement("div");
          badge.className = "board-drag-badge";
          badge.textContent = `移动 ${moving.length} 个任务`;
          document.body.append(badge);
          event.dataTransfer.setDragImage(badge, 16, 16);
          requestAnimationFrame(() => badge.remove());
        }
      }}
      onDragEnd={() => {
        setDragging([]);
        setOver(null);
      }}
      mail={mail?.get(task.id) ?? 0}
      decisions={decisions?.get(task.id) ?? 0}
      {...(checklist?.get(task.id) ? { checklist: checklist.get(task.id)! } : {})}
      gorillaRef={teamTasksEnabled && !task.remote ? gorillaRefs[task.id] : undefined}
      onOpenGorillaOriginal={setOriginal}
    />;
    const isCommandOpen = leadModal?.id === task.id;
    const isCommandRecalled = recalledLeadId === task.id;
    const wrapped = leadSummary ? <div key={task.id} className={`lead-deck-wrap${isCommandOpen ? " is-command-open" : ""}${isCommandRecalled ? " is-command-recalled" : ""}`}>{content}</div> : content;
    return onOpenCanvas && task.topicId && !task.remote && (task.botLead?.kind === "appointed" || task.managerTaskId) ?
      <div key={task.id} className="board-topic-card">
        {wrapped}
        <button type="button" className="link-btn" aria-label={`在专题画布定位 ${task.title || "未命名任务"}`} onClick={() => onOpenCanvas(task)}>在专题画布定位</button>
      </div> : wrapped;
  };

  return (<>
    <section ref={selection.board} className="board with-tools" aria-label="看板" onPointerDown={selection.onPointerDown} onPointerMove={selection.onPointerMove} onPointerUp={selection.onPointerUp} onPointerCancel={selection.onLostPointerCapture} onLostPointerCapture={selection.onLostPointerCapture}>
      {selection.box && <div className="board-selection-box" data-testid="board-selection-box" style={{ left: selection.box.x, top: selection.box.y, width: selection.box.width, height: selection.box.height }} />}
        <div className="board-tools">
          <RecoveryCenter link={link} tasks={tasks} workspaces={workspaces} onOpen={onOpen} />
          {scope.kind === "workspace" && <div key={scope.id} className="board-outcomes">
            <ProjectOutcomes link={link} workspaceId={scope.id} workspaces={workspaces} boardSessions={sessions}
              onOpenTask={(id, sessionId) => { const task = tasks.find(t => t.id === id); if (task) onOpen(task, sessionId); }}/>
            <Outcomes link={link} workspaceId={scope.id}/>
          </div>}
          {hasFoldableLeads && (
            <label className="board-toggle" title="把二级主控和执行卡收拢到总主控卡里。点击卡片进入总主控任务，点击「打开指挥舱」查看下辖卡。">
              <input type="checkbox" checked={foldLeads} onChange={(e) => setFoldLeadTrees(e.target.checked)} data-testid="board-fold-leads" />
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h10M18 11v7M15 15l3 3 3-3" /></svg>
              收拢主控下辖卡
            </label>
          )}
          {canGroup && (
            <label className="board-toggle" title="每一列里，任务按专题分组排列；没归专题的排在最后">
              <input type="checkbox" checked={groupOn} onChange={(e) => setGroupByTopic(e.target.checked)} data-testid="board-group-topics" />
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>
              按专题分组
            </label>
          )}
        </div>
      {TASK_COLUMNS.map((col) => {
        const cards = boardVisible.filter((t) => t.column === col);
        const archivable = col === "done" && !!onArchive;
        return (
          <div
            className={`column${over === col && dragging.some((t) => t.column !== col) ? " drop" : ""}`}
            key={col}
            data-column={col}
            data-testid={`column-${col}`}
            onDragOver={(e) => {
              if (!dragging.length || !onMove) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (over !== col) setOver(col);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setOver((o) => (o === col ? null : o));
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              // A replacement report arriving mid-drag must not be completed by the original gesture.
              const targets = new Set(shown.filter(t => canMove(t) && t.column !== col).map(t => t.id));
              moveCards(dragging.filter(t => targets.has(t.id)), col);
              setDragging([]);
              setOver(null);
            }}
          >
            <div className="column-head">
              <span className="column-name">{COLUMN_NAMES[col]}</span>
              <span className="column-count">{cards.length}</span>
              {col === "doing" && <QueueCount entries={queues.waiting.filter(e => visible.some(t => t.column === col && t.id === e.taskId))} open={popup.open}/>}
              {onNew && (col === "todo" || col === "doing") && (
                <button type="button" className="bar-btn column-new" aria-label={`${COLUMN_NAMES[col]}：新建任务`} title="新建任务" onClick={() => onNew(col)}>
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
                </button>
              )}
              {archivable && cards.length > 0 && (
                <button type="button" className="bar-btn labeled soft-danger column-archive" title={`归档全部已完成（${cards.length}）：任务和它们的会话一起归档；在「已归档」里能打开、恢复`} disabled={cards.some((task) => moves.has(task.id))} onClick={() => archive(cards)} data-testid="archive-done-all">
                  <ArchiveIcon size={14} />
                  全部归档
                </button>
              )}
            </div>
            {grouped
              ? topicGroups(cards, topics).map((g, i) => {
                const key = topicGroupKey(col, g.topic?.id);
                const collapsed = collapsedGroups.has(key);
                const title = g.topic?.title ?? "未归专题";
                return (
                  <div className="topic-group" key={key} data-testid="topic-group" data-topic={g.topic?.title ?? ""} data-group-index={i}>
                    <div className={g.topic ? "topic-group-head" : "topic-group-head none"}>
                      <button type="button" className="topic-group-toggle" {...(g.topic && topicSurface(g.topic, tasks))} aria-expanded={!collapsed} title={`${collapsed ? "展开" : "折叠"}「${title}」`} onClick={() => {
                        if (!collapsed) selection.setSelected((selected) => {
                          const next = new Set(selected);
                          for (const task of g.tasks) next.delete(task.id);
                          return next;
                        });
                        collapsedGroups.toggle(key);
                      }}>
                        {collapsed ? <IconChevronRight /> : <IconChevronDown />}
                        <KindIcon kind="topic" />
                        <span className="topic-group-name">{title}</span>
                        <span className="topic-group-count">{g.tasks.length}</span>
                        <span className="topic-group-rule" aria-hidden="true" />
                      </button>
                      {archivable && (
                        <button type="button" className="bar-btn soft-danger group-archive" aria-label={`归档「${title}」这一组`} title={`归档「${title}」这一组（${g.tasks.length}）：任务和它们的会话一起归档`} disabled={g.tasks.some((task) => moves.has(task.id))} onClick={() => archive(g.tasks)} data-testid="archive-done-group">
                          <ArchiveIcon size={13} />
                        </button>
                      )}
                    </div>
                    {!collapsed && g.tasks.map(card)}
                  </div>
                );
              })
              : cards.map(card)}
            {cards.length === 0 && <div className="empty-col">空</div>}
            {/* Archived tasks leave the board; the last column offers them. */}
            {col === TASK_COLUMNS[TASK_COLUMNS.length - 1] && <ArchivedTasks tasks={tasks} workspaces={workspaces} topics={topics} scope={scope} onOpen={onOpen} />}
          </div>
        );
      })}
      {popup.target && (unity || popup.target.provider !== "unity-editor") && <QueueDialog target={popup.target} entries={queues.entries} link={link} close={popup.close} reload={queues.reload} onOpenTask={e => { const t = tasks.find(x => x.id === e.taskId); if (t) onOpen(t); }}/>}
      {reviewTask && <BoardDelivery key={reviewTask.id} profiles={profiles} workspaces={workspaces} link={link} task={reviewTask} tasks={tasks} onOpen={onOpen} onClose={() => setReviewId(undefined)} />}
    </section>
    {/* 指挥舱独立于看板框选区域，避免标题和边缘拖动时指针被看板捕获。 */}
    {activeLeadSummary && leadModal && (
      <LeadCommandModal
        key={`${activeLeadSummary.root.id}:${leadModal.seq}`}
        summary={activeLeadSummary}
        sourceRect={leadModal.sourceRect}
        profiles={profiles}
        choices={choices}
        waitingByTask={waitingByTask}
        onOpenTask={onOpen}
        {...(onOpenCanvas ? { onOpenCanvas } : {})}
        onClose={closeLeadModal}
      />
    )}
    {teamTasksEnabled && original && <GorillaCardDialog target={original} onClose={() => setOriginal(null)} />}
  </>);
}

function BoardDelivery({ link, task, tasks, profiles, workspaces, onOpen, onClose }: Pick<BoardProps, "link" | "tasks" | "onOpen" | "profiles" | "workspaces"> & { task: Task; onClose(): void }) {
  useMarkReviewSeen(task);
  const delivery = useRootDelivery(link, task, tasks, true, true);
  return <RootDeliveryReviewDialog link={link} task={task} tasks={tasks} delivery={delivery} workspaceName={workspaces.find(w => w.id === task.workspaceId)?.name} profiles={profiles} onClose={onClose}
    onOpenTask={(id, sessionId) => { const target = tasks.find(t => t.id === id); if (target) onOpen(target, sessionId); }} />;
}

function cardBots(task: Task, botsById: ReadonlyMap<string, StudioBot>) {
  // 只显示当前持卡人和成员。交接目标尚未接手，历史贡献也不代表仍在参与。
  if (task.remote || (!task.holderBot && !task.capabilityBots?.length)) return null;
  const holder = task.holderBot;
  const owner = holder && (botsById.get(holder.id) ?? holder);
  const members: Pick<StudioBot, "id" | "name" | "avatar">[] = task.capabilityBots?.filter(ref => ref.id !== holder?.id).map(ref => botsById.get(ref.id) ?? ref) ?? [];
  const primary = owner ?? members[0];
  if (!primary) return null;
  const role = owner ? "负责" : "协作";
  const removed = !!owner && !!task.holderRemoved;
  const detail = [owner && `${removed ? "原负责人" : role}：${owner.name}`, members.length > 0 && `协作：${members.map(bot => bot.name).join("、")}`].filter(Boolean).join("\n");
  return { owner, primary, role, members, detail, removed } as const;
}

type CardTeam = NonNullable<ReturnType<typeof cardBots>>;

// 两处入口共享原生浮层。点击只打开，避免鼠标悬停刚展开就被同一次点击关掉。
function rosterTrigger(panelId: string) {
  return {
    interestfor: panelId, popoverTarget: panelId, popoverTargetAction: "show",
    onClick: (event: MouseEvent<HTMLButtonElement>) => event.stopPropagation(),
  } as const;
}

function BotRoleIcon({ role }: { role: CardTeam["role"] }) {
  const Icon = role === "负责" ? Zap : Users;
  return <span className="card-bot-role" data-role={role} aria-hidden="true"><Icon size={11} strokeWidth={2.2} /></span>;
}

function CardBots({ team, panelId }: { team: CardTeam; panelId: string }) {
  const { owner, primary, role, members, detail } = team;
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="card-bots" data-role={role} data-testid="card-bots" {...rosterTrigger(panelId)}
      aria-label={`查看任务机器人，${detail}`}>
      <BotAvatar botId={team.removed ? null : primary.id} name={primary.name} avatar={primary.avatar} size={16} />
      <span className="card-bot-name">{primary.name}</span>
      {!owner && members.length > 1 && <span className="card-bot-more">+{members.length - 1}</span>}
      <BotRoleIcon role={role} />
    </button>
    <span id={panelId} popover="auto" className="card-bot-list" role="region" aria-label="任务机器人"
      onToggle={event => setOpen(event.newState === "open")} onClick={event => event.stopPropagation()}>
      {open && (owner ? [owner, ...members] : members).map(bot => {
        const memberRole = bot.id === primary.id ? role : "协作";
        return <span key={bot.id} className="card-bot-row">
          <BotAvatar botId={team.removed && bot === owner ? null : bot.id} name={bot.name} avatar={bot.avatar} size={24} />
          <span>{bot.name}</span>
          <span><BotRoleIcon role={memberRole} />{team.removed && bot === owner ? "原负责人" : memberRole}</span>
        </span>;
      })}
    </span>
  </>;
}

function TaskCard({
  resources, onQueue,
  task,
  botsById,
  sessions,
  profiles,
  choices,
  scope,
  grouped = false,
  workspaces,
  topics,
  onOpen,
  selected = false,
  draggable = false,
  onDragStart,
  onDragEnd,
  mail = 0,
  decisions = 0,
  checklist,
  waitingOn = [],
  leadSummary = null,
  onReview,
  onOpenLeadModal,
  gorillaRef,
  onOpenGorillaOriginal,
}: {
  resources: ResourceQueueEntry[];
  onQueue(entry: ResourceQueueEntry): void;
  task: Task;
  botsById: ReadonlyMap<string, StudioBot>;
  sessions: Session[];
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
  scope: Scope;
  /** Under its topic's group head: the card does not name the topic again. */
  grouped?: boolean;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  onOpen(t: Task, event: MouseEvent<HTMLElement>): void;
  selected?: boolean;
  draggable?: boolean;
  onDragStart?(event: DragEvent<HTMLElement>): void;
  onDragEnd?(): void;
  mail?: number;
  decisions?: number;
  checklist?: { done: number; total: number };
  /** Not started, its prerequisites not finished (2026-11-17, plans/done/task-dependencies.md): their titles. */
  waitingOn?: string[];
  /** Aggregated management-tree summary when this card is a root lead with folded descendants (2026-12-14). */
  leadSummary?: RootLeadSummary | null;
  onReview(): void;
  onOpenLeadModal(sourceRect: RectBox | null): void;
  gorillaRef?: GorillaBoardReference;
  onOpenGorillaOriginal(reference: GorillaBoardReference): void;
}) {
  const status = taskStatus(sessions);
  const unseen = useReviewUnseen(task);
  const progress = boardProgressLook(task.column, status);
  const look = progress ?? (status ? SESSION_LOOK[status] : null);
  // 值守 (2026-10-31): items on that open sessions in this task.
  const duty = dutyOfTask(useDuty(), task.id);
  const copy: CopyStatus | null = copyStatus(task);
  const off = !!copy && (copy.state === "offline" || copy.state === "revoked");
  const live = sessions.filter((s) => !s.archivedAt);
  const mains = live.filter((s) => s.kind === "main");
  const branches = live.length - mains.length;
  // 多会话看板卡片 (2026-12-07, 版本 B): 2+ 主会话（或无主会话时 2+ 分支）用状态汇总 + 一会话一胶囊，方便一眼扫状态。
  const orderedSessions = boardCardSessions(sessions);
  const isMulti = orderedSessions.length > 1;
  const multiSummary = isMulti ? boardStatusSummary(orderedSessions) : null;
  const multiCapsules = isMulti ? boardSessionCapsules(orderedSessions, profiles, choices) : null;
  const hasRunning = orderedSessions.some((s) => s.status === "running");

  // 归属行 (2026-10-19): 「专题 › 项目」 above the title, naming only what the scope (or the topic group) does not
  // already say. In 全部任务 a task in no topic says so; a task in the common space names no project.
  const project = scope.kind === "workspace" || copy ? null : (taskProject(task, workspaces)?.name ?? null);
  const showTopic = scope.kind !== "topic" && !grouped;
  const topic = showTopic && task.topicId ? (topics.find((t) => t.id === task.topicId)?.title ?? null) : null;
  const noTopic = showTopic && !topic && scope.kind === "all";
  const meta = [mains.length ? `${mains.length} 个会话` : task.firstMessage ? "还没有会话 · 第一句话已写好" : "还没有会话", branches ? `${branches} 个分支` : "", checklist ? `清单 ${checklist.done}/${checklist.total}` : ""].filter(Boolean).join(" · ");
  // Collaboration hints are counts in the meta line, not a second status: the dot keeps one status per card.
  const asks = [decisions ? `${decisions} 个待决策` : "", mail ? `${mail} 条留言` : ""].filter(Boolean).join(" · ");

  const team = cardBots(task, botsById);
  const panelId = useId();
  const inlineModel = team && !leadSummary && !isMulti;
  const model = <TaskModels sessions={sessions} profiles={profiles} choices={choices} planned={task.plannedModel} />;
  // 名单和指挥舱有各自的按钮，避免把按钮嵌进整张卡的打开按钮。
  const pendingReport = task.column === "review" && (task.finalDelivery?.pendingId || task.finalDelivery?.reopenedId);
  const Card = leadSummary || team || pendingReport || resources.length || gorillaRef ? "div" : "button";
  const Title = Card === "div" ? "button" : "span";
  const taskButton = { type: "button", "aria-pressed": selected } as const;
  const title = (
    <Title className="card-title" {...(Title === "button" ? taskButton : {})}>
      {task.lead && (
        <span className={`lead-badge${!task.managerTaskId ? " root-lead-badge" : ""}`} title={!task.managerTaskId ? "总主控：管理树的最顶层主控，汇总下辖任务的交付" : "主控：管理明确归属的下辖任务"} data-testid="lead-badge">
          {task.managerTaskId ? "主控" : "总主控"}
        </span>
      )}
      {duty.length > 0 && (
        <span className="duty-chip" title={`值守开着：${duty.map((i) => i.title).join("、")}。到点（检查到有事）会在这个任务里开会话`} data-testid="card-duty">
          值守
        </span>
      )}
      {task.title || "未命名任务"}
    </Title>
  );
  return (
    <Card
      {...(Card === "button" ? taskButton : {})}
      {...taskSurface(task, [look?.label, meta, asks].filter(Boolean).join(" · "))}
      className={`card${off ? " remote-off" : ""}${selected ? " selected" : ""}${unseen ? " review-unseen" : ""}${leadSummary ? " is-root-lead" : ""}${leadSummary && leadSummary.counts.blocked > 0 ? " has-lead-alert" : ""}`}
      onClick={(event) => onOpen(task, event)}
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", task.id);
        onDragStart?.(e);
      }}
      onDragEnd={onDragEnd}
      data-testid="task-card"
      data-task-id={task.id}
      {...(copy ? { "data-remote": copy.state } : {})}
    >
      {copy && (
        <span className="card-where card-remote" data-testid="card-remote" title={`在 ${copy.name}（${task.remote!.account}）上运行：模型调用和命令都在那台电脑上`}>
          <span className="remote-badge">远程</span>
          <span className="card-remote-where">{off ? copy.label : `在 ${copy.name} 上`}</span>
        </span>
      )}
      {(topic || noTopic || project) && !copy && (
        <span className="card-where" data-testid="card-where">
          {topic && (
            <span className="card-topic" title={`专题：${topic}`}>
              <KindIcon kind="topic" />
              {topic}
            </span>
          )}
          {noTopic && <span className="card-topic none">未归专题</span>}
          {(topic || noTopic) && project && (
            <span className="card-where-sep" aria-hidden="true">
              ›
            </span>
          )}
          {project && (
            <span className="card-project" title={`项目：${project}`}>
              <KindIcon kind="workspace" />
              <span className="card-project-name">{project}</span>
            </span>
          )}
        </span>
      )}
      {title}
      <span className="card-status">
        {task.holderRemoved && task.column !== "done" ? (
          <span className="holder-mark" title="原负责人已删除，任务和历史记录已保留">{task.column === "review" ? "待验收 · 原负责人已删除" : "待接手"}</span>
        ) : leadSummary ? (
          <>
            <span className={`dot lead-tone-${leadSummary.headline.tone}${leadSummary.headline.pulse ? " is-running" : ""}`} aria-hidden="true" />
            <span className={`lead-headline-text tone-${leadSummary.headline.tone}`}>{leadSummary.headline.text}</span>
            {leadSummary.headline.pulse && <TaskRunner sessions={sessions} />}
          </>
        ) : isMulti && multiSummary && !(progress && multiSummary.quietLabel) ? (
          multiSummary.quietLabel ? (
            <>
              <span className="dot" style={{ background: "var(--muted-dot)" }} />
              <span>{multiSummary.quietLabel}</span>
            </>
          ) : (
            <>
              <span className="card-status-parts">
                {multiSummary.items.slice(0, 3).map((item, idx) => (
                  <span key={item.status} className="card-status-part">
                    {idx > 0 && <span className="card-status-sep" aria-hidden="true">·</span>}
                    <span style={{ color: item.look.text }}>{item.look.label} {item.count}</span>
                  </span>
                ))}
              </span>
              {hasRunning && <TaskRunner sessions={sessions} />}
            </>
          )
        ) : look ? (
          <>
            <span className="dot" style={{ background: look.dot }} />
            <span style={{ color: look.text }}>{look.label}</span>
            {status === "running" && <TaskRunner sessions={sessions} />}
          </>
        ) : (
          <>
            <span className="dot" style={{ background: "var(--muted-dot)" }} />
            <span>未开始</span>
          </>
        )}
        <span className="spacer" />
        <span>{relativeTime(task.updatedAt)}</span>
      </span>
      {!inlineModel && model}
      {isMulti && multiCapsules && (
        <span className="card-sessions" data-testid="card-sessions" aria-label={`${orderedSessions.length} 个会话`}>
          {multiCapsules.visible.map((c) => (
            <span key={c.id} className="card-session-capsule" data-testid="card-session-capsule" data-status={c.tone} data-runtime={c.runtime} title={c.tooltip} aria-label={c.tooltip}>
              <span className={`dot${c.status === "running" ? " is-running" : ""}`} style={{ background: c.look.dot }} aria-hidden="true" />
              {c.profile ? <Mark profile={c.profile} small /> : <span className="task-model-letter" aria-hidden="true">{c.letter}</span>}
            </span>
          ))}
          {multiCapsules.overflow.length > 0 && (
            <span className="card-session-more" data-testid="card-session-more" title={multiCapsules.overflowTooltip}>
              +{multiCapsules.overflow.length}
            </span>
          )}
        </span>
      )}
      {leadSummary && (
        <>
          <LeadSegBar counts={leadSummary.counts} height={6} />
          <span className="lead-agg-pills" data-testid="lead-agg-pills">
            <span className="lead-agg-pill">
              <strong>{leadSummary.counts.done}/{leadSummary.counts.total}</strong> 执行卡已完成
            </span>
            {leadSummary.counts.doing > 0 && (
              <span className="lead-agg-pill doing">
                <span className={`dot${leadSummary.counts.activeRunning > 0 ? " is-running" : ""}`} aria-hidden="true" />
                {leadSummary.counts.doing} 运行中
              </span>
            )}
            {leadSummary.counts.blocked > 0 && (
              <span className="lead-agg-pill blocked" data-testid="lead-pill-blocked">
                <span className="dot" aria-hidden="true" />
                {leadSummary.counts.blocked} 阻塞
              </span>
            )}
            {leadSummary.counts.review > 0 && (
              <span className="lead-agg-pill review">
                {leadSummary.counts.review} 待审
              </span>
            )}
            {leadSummary.counts.todo > 0 && (
              <span className="lead-agg-pill">
                {leadSummary.counts.todo} 待办
              </span>
            )}
          </span>
        </>
      )}
      {pendingReport && <span className="card-delivery-actions" onClick={event => event.stopPropagation()}>
        <button type="button" className="link-btn" onClick={onReview}>{task.finalDelivery?.reopenedId ? "查看上次交付" : "验收交付"}</button>
      </span>}
      {task.finalDelivery?.manual && !leadSummary && <span className="dim">用户手动完成</span>}
      <span className="card-footer">
        {inlineModel && model}
        {(!leadSummary || !pendingReport) && <span className="card-meta">{leadSummary ? `挂靠 ${leadSummary.counts.total} 张执行卡` : meta}</span>}
        {unseen && <span className="card-review-unseen" data-testid="card-review-unseen" title="进入待审阅后还未打开过，点击任务查看后消失"><span className="dot" aria-hidden="true" />未查看</span>}
        {gorillaRef && (
          <button
            type="button"
            className="card-gorilla-link"
            data-testid="card-gorilla-link"
            aria-haspopup="dialog"
            title={`打开猩球原单 ${gorillaRef.key} ${gorillaRef.title}`.trim()}
            onClick={(event) => {
              event.stopPropagation();
              onOpenGorillaOriginal(gorillaRef);
            }}
          >
            <AppWindow size={12} aria-hidden="true" />
            <span>猩球{gorillaRef.key ? ` ${gorillaRef.key}` : "原单"}</span>
          </button>
        )}
        {leadSummary && (
          <button type="button" className="lead-open-hint" aria-haspopup="dialog" onClick={(event) => {
            event.stopPropagation();
            const cardEl = event.currentTarget.closest('[data-testid="task-card"]');
            onOpenLeadModal(rectFromDom(cardEl));
          }}>打开指挥舱 <span aria-hidden="true">→</span></button>
        )}
        {team && <CardBots team={team} panelId={panelId} />}
        {team?.owner && team.members.length > 0 && (
          <button type="button" className="card-participants" data-testid="card-participants" {...rosterTrigger(panelId)}
            aria-label={`查看 ${team.members.length} 位协作机器人`}>
            <BotRoleIcon role="协作" />
            <span className="card-bot-stack">
              {team.members.slice(0, 3).map(bot => <BotAvatar botId={bot.id} key={bot.id} name={bot.name} avatar={bot.avatar} size={16} />)}
              {team.members.length > 3 && <span className="card-bot-more">+{team.members.length - 3}</span>}
            </span>
          </button>
        )}
        {resources.length > 0 && <QueueStatus entries={resources} open={onQueue}/>}
      </span>
      {asks && (
        <span className="card-asks" data-testid="card-asks">
          {asks}
        </span>
      )}
      {waitingOn.length > 0 && (
        <span className="card-waiting" data-testid="card-waiting" title={WAITING_HINT}>
          等待前置：{waitingOn.join("、")}
        </span>
      )}
    </Card>
  );
}
