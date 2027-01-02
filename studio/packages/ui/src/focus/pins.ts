import type { Session, Task } from "@amo-studio/protocol";
import { needsPerson } from "../lib/status.js";
import { hangsUnderOf } from "../lib/sessionSeen.js";

// Persist task ids so existing pins can follow their current contact without rewriting user preferences.
export const PINNED_KEY = "amo.focusPinned";
/**
 * 「我也关心」 (2026-11-02, 问题 #8): tasks granted to a paired device that this computer's Focus still lists as usual
 * while that device holds them (protocol remoteHeldTasks). Off by default: the device that sent the work watches it.
 */
export const ALSO_MINE_KEY = "amo.focusAlsoMine";

/**
 * The session a pinned task shows, of its live ones that are not subagents: one waiting for the person (an approval, a
 * question, a plan) first, then one that runs, then the latest (10-22: the task's other sessions are not listed apart).
 */
export function pinnedSession(task: Pick<Task, "id">, sessions: readonly Session[]): Session | undefined {
  const rank = (s: Session) => (needsPerson(s.status) ? 0 : s.status === "running" ? 1 : 2);
  const under = hangsUnderOf(sessions);
  return sessions
    .filter((s) => s.taskId === task.id && s.kind !== "sub" && !under(s) && !s.archivedAt)
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** 「已跑 5 分钟」: how long a subagent has been running, from when it started. */
export function ranFor(since: string, now: number): string {
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (s < 60) return `已跑 ${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `已跑 ${m} 分钟`;
  return `已跑 ${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
