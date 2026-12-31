import { useId, useState, type ReactNode } from "react";
import { ChevronDown, Zap } from "lucide-react";
import type { ModelProfile, Session, Task } from "@amo-studio/protocol";
import { HostApiError, type HostLink } from "../host/client.js";
import { openMarks } from "../marks/open.js";
import { CopyId } from "../lib/CopyId.js";
import type { TaskModelBadge } from "../lib/task-models.js";
import { openInEditor, revealInExplorer } from "../lib/openin.js";
import { useVsCode } from "../files/FileLinks.js";
import { Mark } from "../chat/pickers.js";
import { ArchiveIcon, formatDay } from "./Archived.js";
import { COLUMN_NAMES, SESSION_LOOK } from "../lib/status.js";
import { EditableName } from "./EditableName.js";
import { PopMenu, STATUS_DOT, below, type Anchor } from "./TaskHead.js";
import { SessionSwitcher } from "./SessionSwitcher.js";
import { sessionSurface } from "../board/botMaterials.js";
import { ChatDeadline } from "../bots/BotChatHeader.js";

// The bar over a session's conversation and the banners under it (stage 16 split out of TaskPage.tsx).

const WRITER = {
  workbench: { label: "仅工作台", color: "var(--text-dim)" },
  "terminal-shared": { label: "终端已接入 · 共享", color: "var(--running-text)" },
  "terminal-handoff": { label: "已交给终端 · 只读", color: "var(--attention)" },
  archived: { label: "已归档 · 只读", color: "var(--text-dim)" },
} as const;

interface StatusPicker {
  open: boolean;
  disabled: boolean;
  toggle(trigger: HTMLButtonElement): void;
}

function SessionState({ task, session, picker }: { task: Task; session: Session; picker: StatusPicker }) {
  const look = SESSION_LOOK[session.status];
  const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const handover = task.holderSwitch && task.holderSwitch.state !== "failed" || term?.state === "handing-off";
  const resting = session.status === "idle" || session.status === "completed";
  if (task.archivedAt || session.archivedAt) return <span className="capsule-session-state" role="status">已归档</span>;
  const column = COLUMN_NAMES[task.column];
  const live = handover ? "交接中" : !resting ? look.label :
    task.column === "review" && task.managerTaskId ? "等主控验收" : term?.runState === "paused" ? "已暂停" : look.label;
  // The board column is editable. Moving a running card must not imply its session stopped.
  const label = task.column === "doing" && session.status === "running" && !handover ? live : column;
  const showLive = live !== label && (handover || !resting || live !== look.label);
  const description = `任务：${column}，会话：${live}`;
  return <>
    <button type="button" className="thread-status-picker" data-testid="thread-task-status" data-column={task.column}
      aria-label={picker.disabled ? description : `修改任务状态，${description}`} aria-haspopup="menu" aria-expanded={picker.open}
      title={picker.disabled ? description : `${description}。点击修改任务状态`} disabled={picker.disabled}
      onClick={(e) => picker.toggle(e.currentTarget)}>
      <span className="meta-dot" style={{ background: STATUS_DOT[task.column] }} aria-hidden="true" />
      {label}
      <ChevronDown size={12} aria-hidden="true" />
    </button>
    {showLive && <span className="capsule-session-state" role="status" data-waiting={session.status.startsWith("awaiting-") || undefined}
      style={{ color: handover ? "var(--attention)" : look.text }}>{live}</span>}
  </>;
}

/**
 * The session's name and model, who writes to it, and its actions: 追踪, 分支, and ⋯ (VS Code, 资源管理器, 在终端打开,
 * 书签, 绑定到待办).
 */
export function SessionHead({
  link,
  task,
  session,
  sessions,
  profiles,
  topicId,
  model,
  badge,
  workdir,
  worktreeBar,
  busy,
  tracked,
  onTrack,
  onRename,
  onSelectSession,
  onNewSession,
  rightPanel,
  statusPicker,
  responsibility,
  leadProgress,
  onTerminal,
  onFork,
  onError,
  onBindTodo,
}: {
  link: HostLink;
  task: Task;
  session: Session;
  /** All sessions of this task, for the compact dropdown switcher (1B layout). */
  sessions?: readonly Session[];
  profiles?: readonly ModelProfile[];
  /** The task's topic: where 书签 opens. */
  topicId?: string | null;
  /** The model as shown ("Opus 5.5 · 高"). */
  model: string;
  badge?: TaskModelBadge;
  /** The folder the session works in. */
  workdir: string | undefined;
  worktreeBar?: ReactNode;
  busy: boolean;
  /** 追踪 (2026-11-03, 问题 #15): the task is pinned in Focus (focus/pins.ts), the same list Focus's own 置顶 keeps. */
  tracked?: boolean;
  /** Absent where Focus would not show the task (an archived one). */
  onTrack?(): void;
  onRename(title: string): void;
  onSelectSession?(id: string): void;
  onNewSession?(): void;
  /** Restore the right task hub sidebar when folded. */
  rightPanel?: { open: boolean; count: number; toggle(): void };
  statusPicker?: StatusPicker;
  responsibility?: ReactNode;
  /** Compact root-lead subordinate progress capsule + popover (Scheme B, 2026-12-27). */
  leadProgress?: ReactNode;
  onTerminal?(): void;
  onFork?(): void;
  onError(text: string): void;
  /** 绑定到待办 (问题 #10): absent where it cannot be done (a plain browser, a remote task's copy). */
  onBindTodo?(): void;
}) {
  const [sessionMenu, setSessionMenu] = useState<Anchor | null>(null);
  const [switcherMenu, setSwitcherMenu] = useState<{ at: Anchor; trigger: HTMLButtonElement } | null>(null);
  // Runtime subagents are opened from their parent’s work records or the session tree.
  const switchableSessions = (sessions ?? []).filter((s) => !s.archivedAt && s.kind !== "sub");
  const currentProfile = profiles?.find((p) => p.id === session.profileId);
  const writer = WRITER[session.writer];
  // 远程 (step 2): a copy of another computer's session — its folder, terminal and branches are there
  const remote = session.runtime === "remote";
  const compact = !!worktreeBar && !remote;
  const modelInfo = useId();
  const vscode = useVsCode(link);
  const fail = (err: unknown) => onError(err instanceof HostApiError ? err.message : String(err));
  const dir = remote ? undefined : workdir;
  // DSH sessions (stage 17) have no terminal of their own to hand to, and no fork.
  const terminal = onTerminal && !session.archivedAt && !remote && session.writer !== "terminal-handoff" && (session.runtime === "codex" || (session.runtime === "claude" && session.kind !== "sub")) ? onTerminal : undefined;
  const pick = (f: () => void) => () => {
    setSessionMenu(null);
    f();
  };
  const showSwitcher = !!(onSelectSession && switchableSessions.length > 0);
  const showFork = !!(onFork && !session.archivedAt && !remote && (session.runtime === "codex" || (session.runtime === "claude" && session.kind !== "sub")));
  return (
    <div className="thread-head thread-head-islands" data-testid="thread-head">
      <div className="thread-island thread-island-left">
        {showSwitcher && (
          <button
            type="button"
            className="thread-session-picker"
            aria-label={`切换会话（共 ${switchableSessions.length} 个）`}
            aria-haspopup="menu"
            aria-expanded={!!switcherMenu}
            title={`切换会话（共 ${switchableSessions.length} 个）`}
            onClick={(e) => setSwitcherMenu(switcherMenu ? null : { at: below(e.currentTarget), trigger: e.currentTarget })}
            data-testid="session-switcher"
          >
            {currentProfile && <Mark profile={currentProfile} small />}
            <span className="thread-session-count">{switchableSessions.length}</span>
            <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
          </button>
        )}
        <span className="thread-title" {...sessionSurface(session, model)}>
          <EditableName
            value={session.title}
            placeholder="新会话"
            label="会话名"
            disabled={!!session.archivedAt}
            onSave={onRename}
          />
        </span>
        <span className="thread-dot" aria-hidden="true" />
        <button type="button" className="thread-model" title={badge?.title} popoverTarget={modelInfo} aria-haspopup="dialog">
          <Mark profile={badge?.profile ?? currentProfile} small />
          <span className="thread-model-name" data-testid="thread-model">{model}</span>
          <span className="thread-model-chip thread-model-effort"><span className="thread-model-key">思考 </span>{badge?.effort ?? "未知"}</span>
          {badge && (!compact || badge.fast === "开") && <span className="thread-model-chip thread-model-fast" data-fast={badge.fast}><Zap size={11} aria-hidden="true" />{badge.fast}</span>}
        </button>
        <div key={session.id} id={modelInfo} className="thread-model-info" popover="auto" role="dialog" aria-label="会话信息">
          <div><Mark profile={badge?.profile ?? currentProfile} small />{model}</div>
          <div>思考 {badge?.effort ?? "未知"} · 快速模式 {badge?.fast ?? "未知"}</div>
          <div>会话编号 <CopyId id={session.id} label="会话" className="thread-id" {...(compact ? { testId: "session-id" } : {})} /></div>
        </div>
        {!compact && <CopyId id={session.id} label="会话" className="thread-id" testId="session-id" />}
        {/* 仅工作台 is the usual case and says nothing; the other writers matter. */}
        {writer && !session.archivedAt && session.writer !== "workbench" && (
          <span className="writer" style={{ color: writer.color }} data-testid="writer">
            {writer.label}
          </span>
        )}
        {worktreeBar}
      </div>
      <span className="spacer" />
      <div className="thread-island thread-island-right">
        {statusPicker && <SessionState task={task} session={session} picker={statusPicker} />}
        {responsibility}
        {leadProgress && (
          <>
            {leadProgress}
            {(onTrack || showFork) && <span className="head-sep" aria-hidden="true" />}
          </>
        )}
        {/* 追踪 (2026-11-03, 问题 #15): the same as 置顶 in Focus — the task stays on top there; the button shows whether it
            is. VS Code, 资源管理器 and 在终端打开 went into ⋯ to make room (the user's call, same issue). */}
        {onTrack && (
          <button
            type="button"
            className={tracked ? "bar-btn labeled track on" : "bar-btn labeled track"}
            aria-pressed={!!tracked}
            aria-label="在 Focus 里追踪"
            title={tracked ? "追踪中：这个任务置顶在 Focus 最上面。点一下取消" : "追踪：把这个任务置顶在 Focus 最上面（和在 Focus 里点置顶一样）"}
            onClick={onTrack}
            data-testid="session-track"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="5.6" />
              <circle cx="8" cy="8" r="2.1" className={tracked ? "dot on" : "dot"} />
              <path d="M8 .9v2.2M8 12.9v2.2M.9 8h2.2M12.9 8h2.2" />
            </svg>
            <span className="bar-label">{tracked ? "追踪中" : "追踪"}</span>
          </button>
        )}
        {onTrack && showFork && <span className="head-sep" aria-hidden="true" />}
        {showFork && (
          <button type="button" className="bar-btn labeled" aria-label="分支" title="分支：从这里分出一个新会话，原会话不受影响" disabled={busy || !session.runtimeRef} onClick={onFork} data-testid="session-fork">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="4.5" cy="3.5" r="1.7" />
              <circle cx="4.5" cy="12.5" r="1.7" />
              <circle cx="11.5" cy="5" r="1.7" />
              <path d="M4.5 5.2v5.6M11.5 6.7c0 2.8-3.4 2.9-6.2 4.3" />
            </svg>
            <span className="bar-label">分支</span>
          </button>
        )}
        <button
          type="button"
          className="bar-btn"
          aria-label="会话的更多操作"
          title={["更多", [dir && vscode && "VS Code", dir && "资源管理器", terminal && "在终端打开", "书签", onBindTodo && "绑定到待办"].filter(Boolean).join("、")].join("：")}
          onClick={(e) => setSessionMenu(below(e.currentTarget))}
          data-testid="session-more"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" className="filled">
            <circle cx="3.5" cy="8" r="1.3" />
            <circle cx="8" cy="8" r="1.3" />
            <circle cx="12.5" cy="8" r="1.3" />
          </svg>
        </button>
        {rightPanel && !rightPanel.open && (
          <>
            <span className="head-sep" aria-hidden="true" />
            <button
              type="button"
              className="bar-btn labeled"
              aria-pressed={false}
              title="展开右侧任务中枢"
              onClick={rightPanel.toggle}
              data-testid="sidebar-toggle"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1" /><path d="M10 2.5v11" /></svg>
              <span className="bar-label">任务</span>
              {rightPanel.count > 0 && <span className="sidebar-count">{rightPanel.count}</span>}
            </button>
          </>
        )}
      </div>
      {switcherMenu && onSelectSession && session.taskId && (
        <SessionSwitcher
          key={session.taskId}
          {...switcherMenu}
          link={link}
          taskId={session.taskId}
          currentId={session.id}
          sessions={switchableSessions}
          profiles={profiles ?? []}
          onClose={() => setSwitcherMenu(null)}
          onSelect={onSelectSession}
          {...(onNewSession ? { onNewSession } : {})}
        />
      )}
      {sessionMenu && (
        <PopMenu at={sessionMenu} label="会话" onClose={() => setSessionMenu(null)} testId="session-menu">
          {/* Where the session works, opened outside Studio (on the bar until 2026-11-03, 问题 #15). */}
          {dir && vscode && (
            <button type="button" role="menuitem" title={`VS Code 打开文件夹：${dir}`} onClick={pick(() => void openInEditor(link, { path: dir }).catch(fail))} data-testid="session-vscode">
              VS Code 打开文件夹
            </button>
          )}
          {dir && (
            <button type="button" role="menuitem" title={`在资源管理器中显示：${dir}`} onClick={pick(() => void revealInExplorer(link, { path: dir }).catch(fail))} data-testid="session-explorer">
              在资源管理器中显示
            </button>
          )}
          {terminal && (
            <button
              type="button"
              role="menuitem"
              title={session.runtime === "claude" ? "交给终端里的 Claude 继续，工作台暂时只读" : "终端接入同一会话，两边都能输入"}
              disabled={busy || !session.runtimeRef || (session.runtime === "claude" && session.status === "running")}
              onClick={pick(terminal)}
              data-testid="session-terminal"
            >
              在终端打开
            </button>
          )}
          {(!!dir || terminal) && <div className="menu-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            title="书签：这个专题记下的文件和对话片段，可以拖进输入框"
            onClick={pick(() => openMarks({ topicId: topicId ?? "none", workspaceId: session.workspaceId, ...(session.taskId ? { taskId: session.taskId } : {}) }))}
            data-testid="session-marks"
          >
            书签
          </button>
          {onBindTodo && (
            <button type="button" role="menuitem" title="选一条便签里的待办绑定到这个会话：在待办里点它就回到这里" onClick={pick(onBindTodo)} data-testid="session-bind-todo">
              绑定到待办…
            </button>
          )}
        </PopMenu>
      )}
    </div>
  );
}

/** Under the bar: an archived session (restore it), or one handed to a terminal (take it back). */
export function SessionBanners({ session, taskArchived, busy, onRestore, onReclaim }: { session: Session; taskArchived: boolean; busy: boolean; onRestore(): void; onReclaim(): void }) {
  return (
    <>
      {!taskArchived && !session.archivedAt && session.writer === "terminal-shared" && session.runtime === "codex" && (
        <div className="handoff-banner"><span>关闭终端后可恢复为仅工作台。</span><button type="button" className="btn-outline-attention" disabled={busy} onClick={onReclaim}>恢复为仅工作台</button></div>
      )}
      {session.archivedAt && !taskArchived && (
        <div className="archived-banner" role="status" data-testid="session-archived-banner">
          <ArchiveIcon />
          {/* Bot 持卡 step 3 (2026-12-11): a session archived by a holder switch spoke for the old holder; the Host refuses restoring it. */}
          <span className="archived-banner-text">
            <b>已归档 · 只读</b>
            {!session.holderRetired && <ChatDeadline sessionId={session.id} />}
            <span>{session.holderRetired ? `${formatDay(session.archivedAt)} 交接时归档。它是原负责机器人的会话，只能查看，不能恢复。` : `${formatDay(session.archivedAt)} 归档。这个会话只能查看，恢复后才能继续。`}</span>
          </span>
          {!session.holderRetired && (
            <button type="button" className="btn-primary small" disabled={busy} onClick={onRestore} data-testid="session-unarchive">
              恢复会话
            </button>
          )}
        </div>
      )}
      {session.writer === "terminal-handoff" && (
        <div className="handoff-banner" role="status" data-testid="handoff-banner">
          <span>
            这个会话正在终端里的 Claude 中继续。为避免两边同时写入丢失内容，工作台暂时只读；关闭终端后会自动收回，并带回终端里的新内容。
          </span>
          <button type="button" className="btn-outline-attention" disabled={busy} onClick={onReclaim}>
            立即收回
          </button>
        </div>
      )}
    </>
  );
}
