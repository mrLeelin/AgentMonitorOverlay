import { useEffect, useState } from "react";
import type { Session, SessionStatus, Task, Topic, Workspace } from "@amo-studio/protocol";
import { SESSION_LOOK, needsPerson } from "../lib/status.js";
import { readStored, writeStored } from "../lib/stored.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";

/** User preference for collapsing active/running sessions into a dedicated sidebar group (T3 Code style). */
const PREF_KEY = "amo.sidebarRunningGroup";
const PREF_EVENT = "amo:sidebarRunningGroup";
const FOLD_KEY = "amo.sidebarRunningFolded";

export function runningGroupEnabled(): boolean {
  const v = readStored(PREF_KEY);
  return v !== "0";
}

export function setRunningGroupEnabled(on: boolean): void {
  writeStored(PREF_KEY, on ? "1" : "0");
  window.dispatchEvent(new Event(PREF_EVENT));
}

export function useRunningGroupPref(): boolean {
  const [on, setOn] = useState(runningGroupEnabled);
  useEffect(() => {
    const sync = () => setOn(runningGroupEnabled());
    const onStorage = (e: StorageEvent) => {
      if (e.key === PREF_KEY || e.key === null) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(PREF_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(PREF_EVENT, sync);
    };
  }, []);
  return on;
}

export interface ActiveSessionNavProps {
  sessions: readonly Session[];
  tasks: readonly Task[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  currentSessionId?: string;
  currentTaskId?: string;
  onOpen(session: Session): void;
}

interface InboxEntry {
  session: Session;
  title: string;
  subtitle: string;
  urgent: boolean;
}

const INBOX_PRIORITY: Record<SessionStatus, number> = {
  "awaiting-approval": 0,
  "awaiting-answer": 1,
  "awaiting-review": 2,
  error: 3,
  interrupted: 4,
  running: 5,
  idle: 6,
  completed: 7,
};

const isUrgent = (status: SessionStatus) => needsPerson(status) || status === "error" || status === "interrupted";

/**
 * Multi-agent attention triage in the left sidebar:
 * - Sessions needing human action (approval / answer / review / error) float to the top "收件箱".
 * - Autonomously running sessions collapse into a quiet "运行中" group so parallel agents do not add noise.
 * - Hidden completely when there are no active or attention-needing sessions.
 */
export function AgentInboxNav({ sessions, tasks, workspaces, topics, currentSessionId, currentTaskId, onOpen }: ActiveSessionNavProps) {
  const enabled = useRunningGroupPref();
  const [runningFolded, setRunningFolded] = useState(() => readStored(FOLD_KEY) !== "0");
  if (!enabled) return null;

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const topicById = new Map(topics.map((t) => [t.id, t]));

  const inbox: InboxEntry[] = [];
  const running: InboxEntry[] = [];

  for (const s of sessions) {
    if (s.archivedAt) continue;
    const urgent = isUrgent(s.status);
    const isRunning = s.status === "running";
    if (!urgent && !isRunning) continue;

    const task = s.taskId ? taskById.get(s.taskId) : undefined;
    if (task?.archivedAt || task?.botId) continue;

    const topic = s.topicId ? topicById.get(s.topicId) : task?.topicId ? topicById.get(task.topicId) : undefined;
    const ws = task ? wsById.get(task.workspaceId) : undefined;
    const title = task?.title || s.title || "未命名会话";
    const subtitle = topic?.title || ws?.name || "";

    const entry: InboxEntry = { session: s, title, subtitle, urgent };
    if (urgent) inbox.push(entry);
    else running.push(entry);
  }

  if (inbox.length === 0 && running.length === 0) return null;

  inbox.sort((a, b) => {
    const p = INBOX_PRIORITY[a.session.status] - INBOX_PRIORITY[b.session.status];
    if (p !== 0) return p;
    return (b.session.updatedAt ?? "").localeCompare(a.session.updatedAt ?? "");
  });
  running.sort((a, b) => (b.session.updatedAt ?? "").localeCompare(a.session.updatedAt ?? ""));

  const toggleRunning = () => {
    setRunningFolded((f) => {
      const next = !f;
      writeStored(FOLD_KEY, next ? "1" : "0");
      return next;
    });
  };

  const renderEntry = ({ session, title, subtitle }: InboxEntry) => {
    const look = SESSION_LOOK[session.status];
    const active = currentSessionId ? currentSessionId === session.id : !!(currentTaskId && session.taskId === currentTaskId);
    return (
      <button
        key={session.id}
        type="button"
        className="nav-row nav-agent-row"
        data-testid={`nav-agent-${session.id}`}
        data-status={session.status}
        aria-current={active || undefined}
        title={`${title}${subtitle ? ` · ${subtitle}` : ""}（${look.label}）`}
        onClick={() => onOpen(session)}
      >
        <span
          className={session.status === "running" ? "nav-agent-dot running" : "nav-agent-dot"}
          style={{ background: look.dot }}
          aria-hidden="true"
        />
        <span className="nav-agent-text">
          <span className="name">{title}</span>
          {subtitle && <span className="nav-agent-sub">{subtitle}</span>}
        </span>
        <span className="nav-agent-tag" style={{ color: look.text }}>{look.label}</span>
      </button>
    );
  };

  return (
    <section className="nav-section-box nav-agent-triage" aria-label="会话收件箱与运行中" data-testid="nav-agent-triage">
      {inbox.length > 0 && (
        <div className="nav-agent-block" data-testid="nav-agent-inbox">
          <div className="nav-head">
            <span className="nav-fold nav-agent-label">
              <span>收件箱</span>
              <span className="nav-agent-badge attention">{inbox.length}</span>
            </span>
            <span className="nav-rule" />
          </div>
          <div className="nav-agent-list">{inbox.map(renderEntry)}</div>
        </div>
      )}
      {running.length > 0 && (
        <div className="nav-agent-block" data-testid="nav-agent-running">
          <div className="nav-head">
            <button
              type="button"
              className="nav-fold"
              aria-expanded={!runningFolded}
              onClick={toggleRunning}
              data-testid="nav-agent-running-toggle"
            >
              {runningFolded ? <IconChevronRight /> : <IconChevronDown />}
              <span className="nav-agent-dot running" aria-hidden="true" />
              <span>运行中</span>
              <span className="nav-total">{running.length}</span>
            </button>
            <span className="nav-rule" />
          </div>
          {!runningFolded && <div className="nav-agent-list">{running.map(renderEntry)}</div>}
        </div>
      )}
    </section>
  );
}
