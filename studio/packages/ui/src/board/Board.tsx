import { useEffect, useState, type DragEvent, type MouseEvent } from "react";
import { TASK_COLUMNS, taskProject, type ModelProfile, type ProfileChoices, type RemoteState, type Session, type Task, type TaskColumn, type Topic, type Workspace } from "@amo-studio/protocol";
import { HostApiError, type HostLink } from "../host/client.js";
import { copyStatus, grantsOf, useRemote, type CopyStatus } from "../remote/remote.js";
import { takenText, teamTaken, teamWaits, useTeamThreads } from "../teamrelay/TeamRelay.js";
import { COLUMN_NAMES, relativeTime, SESSION_LOOK, taskSessions, taskStatus } from "../lib/status.js";
import { ArchiveIcon } from "../task/Archived.js";
import { ArchivedTasks } from "./ArchivedTasks.js";
import { KindIcon } from "./KindIcon.js";
import { setGroupByTopic, useGroupByTopic } from "./prefs.js";
import { dutyOfTask, useDuty } from "../duty/duty.js";
import { useBoardSelection } from "./useBoardSelection.js";
import { useReviewUnseen } from "./reviewSeen.js";
import { TaskRunner } from "./TaskRunner.js";
import { useChoicesFor } from "../lib/choices.js";
import { taskModelSessions } from "../lib/task-models.js";
import { TaskModels } from "../lib/TaskModels.js";
import { Mark } from "../chat/pickers.js";
import { boardCardSessions, boardSessionCapsules, boardStatusSummary } from "./cardSessions.js";
import { showError } from "../lib/toast.js";
import { useStoredIds } from "../lib/storedIds.js";
import { usePrerequisites, waitingTitles, WAITING_HINT } from "../task/prerequisites.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";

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
  tasks: readonly Task[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  profiles: readonly ModelProfile[];
  scope: Scope;
  onOpen(task: Task): void;
  onOpenCanvas?(task: Task): void;
  onNew?(): void;
  /** A card dropped on another column (the person moves cards; agents never do). */
  onMove?(task: Task, column: TaskColumn): Promise<Task>;
  /** Unread mail and open decisions per task id. */
  mail?: ReadonlyMap<string, number>;
  decisions?: ReadonlyMap<string, number>;
  /** Checklist progress per task id (tasks made from a pack template). */
  checklist?: ReadonlyMap<string, { done: number; total: number }>;
  /** 归档已完成: 归档 at the right of the 完成 column's head archives its cards, the one on a topic group's head that group's (2026-10-28; a right-click menu before). */
  onArchive?(tasks: readonly Task[]): void;
  /** 远程 (step 2): where copies of remote tasks run and whether they can be reached; what this computer granted. */
  link: HostLink;
}

type CardMove = { column: TaskColumn; updatedAt: string; saved?: Task };

const topicGroupKey = (column: TaskColumn, topicId?: string | null) => `${column}:${topicId ?? ""}`;

/** Four columns; the person moves cards (drag a card onto another column), agents never do. Cards carry no buttons. */
export function Board({ tasks, sessions, workspaces, topics, profiles, scope, onOpen, onOpenCanvas, onNew, onMove, mail, decisions, checklist, onArchive, link }: BoardProps) {
  const remote = useRemote(link ?? null);
  const teamThreads = useTeamThreads(link ?? null);
  const prerequisites = usePrerequisites(link);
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
  const collapsedGroups = useStoredIds("amo.boardCollapsedTopicGroups");
  const topicIds = new Set(topics.map((topic) => topic.id));
  const shown = grouped && collapsedGroups.ids.length ? visible.filter((task) => {
    const topicId = task.topicId && topicIds.has(task.topicId) ? task.topicId : null;
    return !collapsedGroups.has(topicGroupKey(task.column, topicId));
  }) : visible;
  const choices = useChoicesFor(link, shown.filter((t) => !t.remote).flatMap((t) => taskModelSessions(taskSessions(t, sessions)).map((s) => s.profileId)));
  const [dragging, setDragging] = useState<readonly Task[]>([]);
  const [over, setOver] = useState<TaskColumn | null>(null);
  const selection = useBoardSelection(`${scope.kind}:${"id" in scope ? scope.id : ""}`, onMove ? shown.filter((t) => !t.remote).map((t) => t.id) : []);
  const canMove = (task: Task) => !!onMove && !task.remote && !moves.has(task.id);
  const moveCards = (cards: readonly Task[], column: TaskColumn) => {
    if (!onMove || !cards.length) return;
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
        showError(error instanceof HostApiError ? error.message : "移动任务失败，请重试。");
      });
    }
  };
  const archive = (list: readonly Task[]) => {
    if (list.length) onArchive?.(list);
  };
  const card = (task: Task) => {
    const content = <TaskCard
      key={task.id}
      task={task}
      sessions={taskSessions(task, sessions)}
      profiles={profiles}
      choices={task.remote ? new Map() : choices}
      teamWaiting={[...teamWaits(teamThreads, taskSessions(task, sessions)), ...teamTaken(teamThreads, taskSessions(task, sessions)).map(takenText)]}
      waitingOn={task.column === "todo" ? waitingTitles(prerequisites, task.id, tasks) : []}
      scope={scope}
      grouped={grouped}
      workspaces={workspaces}
      topics={topics}
      selected={selection.selected.has(task.id)}
      onOpen={(t, event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) {
          if (!onMove || t.remote) return;
          const next = new Set(selection.selected);
          if (next.has(t.id)) next.delete(t.id);
          else next.add(t.id);
          selection.setSelected(next);
        } else onOpen(t);
      }}
      remote={remote}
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
    />;
    return onOpenCanvas && task.topicId && !task.remote && (task.botLead?.kind === "appointed" || task.managerTaskId) ?
      <div key={task.id} className="board-topic-card">
        {content}
        <button type="button" className="link-btn" aria-label={`在专题画布定位 ${task.title || "未命名任务"}`} onClick={() => onOpenCanvas(task)}>在专题画布定位</button>
      </div> : content;
  };

  return (
    <section ref={selection.board} className={canGroup ? "board with-tools" : "board"} aria-label="看板" onPointerDown={selection.onPointerDown} onPointerMove={selection.onPointerMove} onPointerUp={selection.onPointerUp} onPointerCancel={selection.onLostPointerCapture} onLostPointerCapture={selection.onLostPointerCapture}>
      {selection.box && <div className="board-selection-box" data-testid="board-selection-box" style={{ left: selection.box.x, top: selection.box.y, width: selection.box.width, height: selection.box.height }} />}
      {canGroup && (
        <div className="board-tools">
          <label className="board-toggle" title="每一列里，任务按专题分组排列；没归专题的排在最后">
            <input type="checkbox" checked={groupOn} onChange={(e) => setGroupByTopic(e.target.checked)} data-testid="board-group-topics" />
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>
            按专题分组
          </label>
        </div>
      )}
      {TASK_COLUMNS.map((col) => {
        const cards = visible.filter((t) => t.column === col);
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
              const draggedIds = new Set(dragging.map((t) => t.id));
              moveCards(shown.filter((t) => draggedIds.has(t.id) && canMove(t) && t.column !== col), col);
              setDragging([]);
              setOver(null);
            }}
          >
            <div className="column-head">
              <span className="column-name">{COLUMN_NAMES[col]}</span>
              <span className="column-count">{cards.length}</span>
              {onNew && (col === "todo" || col === "doing") && (
                <button type="button" className="bar-btn column-new" aria-label={`${COLUMN_NAMES[col]}：新建任务`} title="新建任务" onClick={onNew}>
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
                      <button type="button" className="topic-group-toggle" aria-expanded={!collapsed} title={`${collapsed ? "展开" : "折叠"}「${title}」`} onClick={() => {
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
    </section>
  );
}

function TaskCard({
  task,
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
  remote = null,
  teamWaiting = [],
  waitingOn = [],
}: {
  remote?: RemoteState | null;
  task: Task;
  sessions: Session[];
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
  scope: Scope;
  /** Under its topic's group head: the card does not name the topic again. */
  grouped?: boolean;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  onOpen(t: Task, event: MouseEvent<HTMLButtonElement>): void;
  selected?: boolean;
  draggable?: boolean;
  onDragStart?(event: DragEvent<HTMLButtonElement>): void;
  onDragEnd?(): void;
  mail?: number;
  decisions?: number;
  checklist?: { done: number; total: number };
  /** 会话里用中转 (2026-10-30): 「等 X 回复（中转）· 已等 …」, one per person its sessions wait on. */
  teamWaiting?: string[];
  /** Not started, its prerequisites not finished (2026-11-17, plans/done/task-dependencies.md): their titles. */
  waitingOn?: string[];
}) {
  const status = taskStatus(sessions);
  const unseen = useReviewUnseen(task);
  const look = status ? SESSION_LOOK[status] : null;
  // 值守 (2026-10-31): items on that open sessions in this task.
  const duty = dutyOfTask(useDuty(), task.id);
  // 远程 (step 2): a copy says where it runs and whether that computer can be reached; a task of this computer says
  // which devices it is granted to.
  const copy: CopyStatus | null = copyStatus(task, remote);
  const off = !!copy && (copy.state === "offline" || copy.state === "revoked");
  const granted = grantsOf(remote, task.id);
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

  return (
    <button
      type="button"
      className={`card${off ? " remote-off" : ""}${selected ? " selected" : ""}${unseen ? " review-unseen" : ""}`}
      aria-pressed={selected}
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
      <span className="card-title">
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
      </span>
      <span className="card-status">
        {isMulti && multiSummary ? (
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
      {isMulti && multiCapsules ? (
        <span className="card-sessions" data-testid="card-sessions" aria-label={`${orderedSessions.length} 个会话`}>
          {multiCapsules.visible.map((c) => (
            <span key={c.id} className="card-session-capsule" data-testid="card-session-capsule" data-status={c.tone} data-runtime={c.runtime} title={c.tooltip}>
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
      ) : (
        <TaskModels sessions={sessions} profiles={profiles} choices={choices} />
      )}
      <span className="card-footer">
        <span className="card-meta">{meta}</span>
        {unseen && <span className="card-review-unseen" data-testid="card-review-unseen" title="进入待审阅后还未打开过，点击任务查看后消失"><span className="dot" aria-hidden="true" />未查看</span>}
      </span>
      {asks && (
        <span className="card-asks" data-testid="card-asks">
          {asks}
        </span>
      )}
      {teamWaiting.map((w) => (
        <span key={w} className="card-asks card-team" data-testid="card-team-wait">
          {w}
        </span>
      ))}
      {waitingOn.length > 0 && (
        <span className="card-waiting" data-testid="card-waiting" title={WAITING_HINT}>
          等待前置：{waitingOn.join("、")}
        </span>
      )}
      {granted.length > 0 && (
        <span className="card-granted" data-testid="card-granted" title="这个任务授权给了你的其他设备远程使用（任务页的 ⋯ 或顶栏的「远程」里可以收回）">
          已授权给 {granted.map((g) => g.name).join("、")}
        </span>
      )}
    </button>
  );
}
