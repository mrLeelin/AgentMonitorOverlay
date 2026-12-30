import { useEffect, useRef, useState } from "react";
import { managementRoot, type Session, type SessionStatus, type Task } from "@amo-studio/protocol";
import { readStored, writeStored } from "./stored.js";
import { showToast } from "./toast.js";
import { needsPerson } from "./status.js";
import { viewingResponsibility } from "../task/responsibilityNavigation.js";

const IN_APP_KEY = "amo.notifyInApp";
const SOUND_KEY = "amo.notifySound";
const NOTIFY_EVENT = "amo:notifyPrefs";

export interface NotifyPrefs {
  inApp: boolean;
  sound: boolean;
}

export function readNotifyPrefs(): NotifyPrefs {
  return {
    inApp: readStored(IN_APP_KEY) !== "0",
    sound: readStored(SOUND_KEY) !== "0",
  };
}

export function setNotifyPref(key: keyof NotifyPrefs, on: boolean): void {
  writeStored(key === "inApp" ? IN_APP_KEY : SOUND_KEY, on ? "1" : "0");
  window.dispatchEvent(new Event(NOTIFY_EVENT));
}

export function useNotifyPrefs(): NotifyPrefs {
  const [prefs, setPrefs] = useState(readNotifyPrefs);
  useEffect(() => {
    const sync = () => setPrefs(readNotifyPrefs());
    const onStorage = (e: StorageEvent) => {
      if (e.key === IN_APP_KEY || e.key === SOUND_KEY || e.key === null) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(NOTIFY_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(NOTIFY_EVENT, sync);
    };
  }, []);
  return prefs;
}

/** Soft synthesized chime using Web Audio API (no external audio assets needed). */
function playSoftChime(kind: "done" | "attention" | "error"): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = kind === "done" ? [587.33, 880] : kind === "error" ? [392, 311.13] : [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.0001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.06, now + i * 0.11 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.11 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.24);
    });
    setTimeout(() => void ctx.close().catch(() => undefined), 700);
  } catch {
    // Ignore autoplay / audio device restrictions silently.
  }
}

const REASON_TEXT: Partial<Record<SessionStatus, string>> = {
  "awaiting-approval": "等待你批准操作",
  "awaiting-answer": "正在等你回答",
  "awaiting-review": "等待你审阅",
  error: "执行出错",
  interrupted: "被中断",
};

/**
 * Watches background session status transitions and surfaces an actionable in-app toast + optional soft chime
 * whenever another session finishes, fails, or needs human input.
 */
export function useSessionNotifications(
  sessions: readonly Session[] | undefined,
  tasks: readonly Task[] | undefined,
  activeSessionId: string | undefined,
  activeTaskId: string | undefined,
  onOpen: (session: Session) => void,
  computer?: string,
): void {
  const prevRef = useRef<Map<string, SessionStatus> | null>(null);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;

  useEffect(() => {
    if (!sessions) return;
    const prev = prevRef.current;
    const next = new Map<string, SessionStatus>();
    for (const s of sessions) next.set(s.id, s.status);
    prevRef.current = next;
    // Skip the very first snapshot so opening the window never replays old alerts.
    if (!prev) return;

    const prefs = readNotifyPrefs();
    if (!prefs.inApp && !prefs.sound) return;

    const taskById = new Map((tasks ?? []).map((t) => [t.id, t]));
    let soundKind: "done" | "attention" | "error" | null = null;

    for (const s of sessions) {
      if (s.archivedAt) continue;
      const oldStatus = prev.get(s.id);
      if (!oldStatus || oldStatus === s.status) continue;
      // Do not notify for the session the user is actively looking at.
      if (activeSessionId ? s.id === activeSessionId : !!(activeTaskId && s.taskId === activeTaskId)) continue;

      const task = s.taskId ? taskById.get(s.taskId) : undefined;
      if (task?.archivedAt || task?.botId || task && viewingResponsibility(task.id)) continue;
      const root = task?.managerTaskId ? managementRoot(id => taskById.get(id), task.id) : null;
      const name = root?.title || task?.title || s.title || "会话";

      const becameAttention = needsPerson(s.status);
      const becameError = s.status === "error" || s.status === "interrupted";
      const becameDone = oldStatus === "running" && (s.status === "idle" || s.status === "completed");

      // Independent work and Bot leads report their delivery separately. An idle turn can just mean waiting on a child.
      if (becameDone && (root || task?.lead || (task?.commissionedWork && !task.commissionedReviewDisabled))) continue;
      if (!becameAttention && !becameError && !becameDone) continue;

      if (prefs.inApp) {
        const reason = becameDone ? "本轮已完成" : REASON_TEXT[s.status] ?? "需要关注";
        showToast({
          key: root || task?.responsibilityLinked ? "responsibility:" + (root?.id ?? task?.id) : `session-notify:${s.id}`,
          text: (computer ? computer + " · " : "") + `「${name}」${reason}`,
          error: becameError,
          action: { label: computer ? "在本机处理" : "前往处理", onClick: () => openRef.current(s) },
        });
      }
      if (prefs.sound) {
        soundKind = becameError ? "error" : becameAttention ? "attention" : soundKind ?? "done";
      }
    }

    if (soundKind) playSoftChime(soundKind);
  }, [sessions, tasks, activeSessionId, activeTaskId, computer]);
}
