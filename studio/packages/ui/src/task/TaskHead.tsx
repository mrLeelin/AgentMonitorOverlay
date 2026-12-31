import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isCommon, TASK_COLUMNS, type RoutingGroup, type Task, type TaskColumn, type Topic, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { COLUMN_NAMES } from "../lib/status.js";
import { CopyId } from "../lib/CopyId.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { dutyOfTask, openDuty, useDuty } from "../duty/duty.js";
import { taskInfoSurface, topicSurface } from "../board/botMaterials.js";

// The task page's head (2026-10-14, 方案 A): the title, and under it one quiet line of what the task is — status,
// project, branch, topic — each a word that opens its own small picker. No boxes until hovered.

/** The status colours of the line under the title (the board's columns). */
export const STATUS_DOT: Record<TaskColumn, string> = { todo: "var(--muted-dot)", doing: "var(--running)", review: "var(--attention)", done: "var(--text-dim)" };

/** The current branch of a git project, asked again when the window comes back (it changes outside Studio). */
export function useGitBranch(link: HostLink, workspaceId: string | null | undefined): string | null {
  const [state, setState] = useState<{ workspaceId: string; branch: string | null } | null>(null);
  useEffect(() => {
    setState(null);
    if (!workspaceId || !link.url) return;
    let live = true;
    const load = () =>
      void call(link, "GET /api/workspaces/:id/git/status", { id: workspaceId })
        .then((s) => live && setState({ workspaceId, branch: s.repo ? (s.branch ?? (s.head ? `${s.head.slice(0, 7)}（分离）` : null)) : null }))
        .catch(() => undefined);
    load();
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
    };
  }, [link, workspaceId]);
  return state && state.workspaceId === workspaceId ? state.branch : null;
}

/** Where a popover opens: under the element that opened it. */
export type Anchor = { x: number; y: number };
export const below = (el: HTMLElement): Anchor => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 4 };
};

/** A small menu under its button (⋯ menus of the task and the session); closed as every menu is (lib/ContextMenu.tsx). */
export function PopMenu({ at, label, onClose, children, testId }: { at: Anchor; label: string; onClose(): void; children: ReactNode; testId?: string }) {
  return (
    <ContextMenu at={at} label={label} onClose={onClose} {...(testId ? { testId } : {})}>
      {children}
    </ContextMenu>
  );
}

/** 改状态: the four columns, also by 1–4 while open. */
export function StatusMenu({
  at,
  trigger,
  value,
  extraAction,
  onPick,
  onClose,
}: {
  at: Anchor;
  trigger?: HTMLElement;
  value: TaskColumn;
  extraAction?: { label: string; onClick(): void; testId?: string };
  onPick(c: TaskColumn): void;
  onClose(): void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const i = Number(e.key) - 1;
      if (i >= 0 && i < TASK_COLUMNS.length) {
        e.preventDefault();
        onPick(TASK_COLUMNS[i]!);
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onPick, onClose]);
  return (
    <ContextMenu at={at} trigger={trigger} label="任务状态" onClose={onClose} className="status-menu" testId="status-menu"
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:enabled"));
        const current = items.indexOf(event.target as HTMLElement);
        const offset = event.key === "ArrowDown" ? 1 : -1;
        items[(current + offset + items.length) % items.length]?.focus();
      }}>
      {TASK_COLUMNS.map((c, i) => (
        <button
          key={c}
          type="button"
          role="menuitemradio"
          aria-checked={c === value}
          autoFocus={c === value}
          onClick={() => {
            onPick(c);
            onClose();
          }}
          data-testid={`status-${c}`}
        >
          <span className="meta-dot" style={{ background: STATUS_DOT[c] }} />
          {COLUMN_NAMES[c]}
          <kbd>{i + 1}</kbd>
        </button>
      ))}
      {extraAction && (
        <>
          <hr className="menu-rule" />
          <button
            type="button"
            role="menuitem"
            className="status-menu-review"
            onClick={() => {
              onClose();
              extraAction.onClick();
            }}
            data-testid={extraAction.testId}
          >
            {extraAction.label}
          </button>
        </>
      )}
    </ContextMenu>
  );
}

/** 换主控派工组: pick a group for this lead task, or clear the override to follow the Bot / global default. */
export function LeadRoutingMenu({
  at,
  trigger,
  groups,
  explicitId,
  inherited,
  hasBotDefault,
  onPick,
  onClose,
}: {
  at: Anchor;
  trigger?: HTMLElement;
  groups: readonly RoutingGroup[];
  explicitId: string | null;
  inherited: RoutingGroup | null;
  hasBotDefault: boolean;
  onPick(id: string | null): void;
  onClose(): void;
}) {
  const defaultTitle = hasBotDefault ? "沿用机器人默认" : "沿用全局默认";
  return (
    <ContextMenu at={at} trigger={trigger} label="主控派工组" onClose={onClose} className="routing-menu" testId="routing-menu">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={explicitId === null}
        autoFocus={explicitId === null}
        title={inherited ? `${defaultTitle}（${inherited.name}）` : `${defaultTitle}（未配置）`}
        onClick={() => {
          onPick(null);
          onClose();
        }}
        data-testid="routing-option-default"
      >
        <span className="menu-check" aria-hidden="true">{explicitId === null ? "✓" : ""}</span>
        <span className="routing-menu-name">{defaultTitle}</span>
        <span className="routing-menu-tag">{inherited?.name ?? "未配置"}</span>
      </button>
      <hr className="menu-rule" />
      {groups.map((group) => {
        const checked = explicitId === group.id;
        return (
          <button
            key={group.id}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            autoFocus={checked}
            title={group.name}
            onClick={() => {
              onPick(group.id);
              onClose();
            }}
            data-testid={`routing-option-${group.id}`}
          >
            <span className="menu-check" aria-hidden="true">{checked ? "✓" : ""}</span>
            <span className="routing-menu-name">{group.name}</span>
            {inherited?.id === group.id && <span className="routing-menu-tag">默认</span>}
          </button>
        );
      })}
    </ContextMenu>
  );
}

/** 换专题: a search box over the topics (as 找文件); 「—」 takes the task out; a name that matches none makes a topic. */
export function TopicPicker({ topics, tasks, current, onPick, onCreate, onClose }: { topics: readonly Topic[]; tasks: readonly Task[]; current: string | null; onPick(id: string | null): void; onCreate(title: string): void; onClose(): void }) {
  const [query, setQuery] = useState("");
  const [hl, setHl] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  type Row = { kind: "none" } | { kind: "topic"; topic: Topic } | { kind: "new"; title: string };
  const rows = useMemo<Row[]>(() => {
    const live = topics.filter((t) => !t.archivedAt && (!q || t.title.toLowerCase().includes(q)));
    const out: Row[] = [];
    if (!q) out.push({ kind: "none" });
    out.push(...live.map((topic) => ({ kind: "topic" as const, topic })));
    if (q && !topics.some((t) => !t.archivedAt && t.title.toLowerCase() === q)) out.push({ kind: "new", title: query.trim() });
    return out;
  }, [topics, q, query]);
  useEffect(() => setHl(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${hl}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hl]);
  const choose = (r: Row | undefined) => {
    if (!r) return;
    if (r.kind === "none") onPick(null);
    else if (r.kind === "topic") onPick(r.topic.id);
    else onCreate(r.title);
    onClose();
  };
  const count = (id: string) => tasks.filter((t) => t.topicId === id && !t.archivedAt).length;
  return (
    <div className="file-picker-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="file-picker topic-picker" role="dialog" aria-label="选择专题" data-testid="topic-picker">
        <input
          className="file-picker-input"
          autoFocus
          value={query}
          placeholder="搜索专题，或输入新专题的名字"
          aria-label="搜索专题"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (rows.length) setHl((h) => (h + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              choose(rows[hl]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        />
        <div className="file-picker-list" role="listbox" aria-label="专题" ref={list}>
          {rows.map((r, i) => (
            <button
              key={r.kind === "topic" ? r.topic.id : r.kind}
              type="button"
              role="option"
              data-index={i}
              aria-selected={i === hl}
              className={i === hl ? "hl" : undefined}
              onMouseMove={() => setHl(i)}
              onClick={() => choose(r)}
              data-testid="topic-option"
            >
              {r.kind === "none" && (
                <>
                  <span className="topic-mark dim">—</span>
                  <span className="topic-name">不放进专题</span>
                  {current === null && <span className="file-row-meta">当前</span>}
                </>
              )}
              {r.kind === "topic" && (
                <>
                  <span className="topic-mark">#</span>
                  <span className="topic-name">{r.topic.title}</span>
                  <span className="file-row-meta">{r.topic.id === current ? "当前" : `${count(r.topic.id)} 个任务`}</span>
                </>
              )}
              {r.kind === "new" && (
                <>
                  <span className="topic-mark">+</span>
                  <span className="topic-name">新建专题「{r.title}」并放进去</span>
                </>
              )}
            </button>
          ))}
        </div>
        <div className="file-picker-foot">
          <span>↑↓ 选择 · 回车确定 · Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}

const Icon = {
  folder: (
    <svg className="meta-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 4.5h4l1.5 1.5H14v6.5H2z" />
    </svg>
  ),
  branch: (
    <svg className="meta-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="5" cy="4" r="1.6" />
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="11" cy="6" r="1.6" />
      <path d="M5 5.6v4.8M11 7.6c0 2-3 2-5.4 3" />
    </svg>
  ),
  topic: (
    <svg className="meta-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 5h10M3 8h10M3 11h6" />
    </svg>
  ),
};

/**
 * The line under the title (方案 A1): `● 进行中 · 📁 项目 · ⎇ 分支 · ☰ 专题 · #id`, separated by dots. Each part is a button
 * that looks like text until hovered.
 */
export function TaskMeta({
  task,
  tasks,
  workspace,
  topic,
  branch,
  disabled,
  workspaceDisabledReason,
  hideStatus = false,
  hideId = false,
  onStatus,
  onWorkspace,
  onTopic,
  onGitOpen,
}: {
  task: Task;
  tasks: readonly Task[];
  workspace: Workspace | undefined;
  topic: Topic | undefined;
  branch: string | null;
  disabled: boolean;
  workspaceDisabledReason?: string;
  hideStatus?: boolean;
  hideId?: boolean;
  onStatus(at: Anchor): void;
  onWorkspace(): void;
  onTopic(): void;
  onGitOpen(): void;
}) {
  const duty = dutyOfTask(useDuty(), task.id);
  const project = workspace && !isCommon(workspace) ? `AMO 项目 ${workspace.id} · ${workspace.name}\n${workspace.path}` : "未指定项目";
  const parts: ReactNode[] = hideStatus ? [] : [
    <button key="status" type="button" className="meta-item status" disabled={disabled} title="改状态" aria-label={`状态：${COLUMN_NAMES[task.column]}`} onClick={(e) => onStatus(below(e.currentTarget))} data-testid="task-status">
      <span className="meta-dot" style={{ background: STATUS_DOT[task.column] }} />
      {COLUMN_NAMES[task.column]}
    </button>,
  ];
  // 远程 (step 2): a copy runs in a project of another computer's, which this one does not show.
  if (task.remote)
    parts.push(
      <span key="project" className="meta-item static" title="模型调用和命令都在那台电脑上，用的是那边的项目文件夹" data-testid="task-remote-where">
        <span className="remote-badge">远程</span>在 {task.remote.name} 上（{task.remote.account}）
      </span>,
    );
  else
    parts.push(
      <button key="project" type="button" className="meta-item" disabled={disabled || !!workspaceDisabledReason} title={[workspaceDisabledReason ?? (task.archivedAt ? "请先恢复任务，再切换工作区" : "切换工作区"), workspace?.path, workspace?.description].filter(Boolean).join("\n")} aria-haspopup="dialog" onClick={onWorkspace} data-testid="task-project"
        {...taskInfoSurface(task, "任务项目", project, "松手引用项目信息 · 不切换")}>
        {Icon.folder}
        {workspace && !isCommon(workspace) ? workspace.name : "未指定项目"}
      </button>,
    );
  if (branch)
    parts.push(
      <button key="branch" type="button" className="meta-item mono" title="用 Git 编辑器打开仓库；在设置 → Git 编辑器中选择程序" aria-label={`用 Git 编辑器打开仓库，当前分支：${branch}`} onClick={onGitOpen} data-testid="task-branch"
        {...taskInfoSurface(task, "Git 分支", `${project}\n当前分支 · ${branch}`, `松手引用分支 · ${branch}`)}>
        {Icon.branch}
        {branch}
      </button>,
    );
  if (!task.remote) parts.push(
    <button key="topic" type="button" className="meta-item" disabled={disabled} aria-label={topic ? `专题：${topic.title}` : "专题：无"} title={topic ? [`专题：${topic.title}`, topic.description, "点击换专题；左栏右键专题可以改名字和说明"].filter(Boolean).join("\n") : "不在专题里；点击放进专题"} onClick={onTopic} data-testid="task-topic"
      {...(topic && !task.archivedAt && !task.botId ? topicSurface(topic, tasks) : taskInfoSurface(task, "所属专题", "任务未加入专题", "松手引用任务 · 未加入专题"))}>
      {Icon.topic}
      {topic ? topic.title : "—"}
    </button>,
  );
  if (duty.length)
    parts.push(
      <button key="duty" type="button" className="meta-item" title={`值守开着：${duty.map((i) => i.title).join("、")}。到点（检查到有事）会在这个任务里开会话。点击看值守`} onClick={openDuty} data-testid="task-duty"
        {...taskInfoSurface(task, "任务值守", duty.map(i => i.title).join("、"))}>
        <span className="duty-chip">值守</span>
        {duty.length > 1 ? `${duty.length} 项` : duty[0]!.title}
      </button>,
    );
  if (!hideId) parts.push(<CopyId key="id" id={task.id} label="任务" className="meta-item mono" testId="task-id" />);
  return (
    <div className="task-meta" data-testid="task-meta">
      {parts.flatMap((p, i) => (i ? [<span key={`sep${i}`} className="meta-sep" aria-hidden="true">·</span>, p] : [p]))}
    </div>
  );
}
