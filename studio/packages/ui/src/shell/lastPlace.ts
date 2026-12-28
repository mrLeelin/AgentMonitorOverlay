import type { Scope } from "../board/Board.js";
import type { View } from "./views.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

// Where the workbench was left (2026-10-15): the page (board, canvas, new task, or a task) and the left column's scope,
// and per task the session last looked at. A restart or reload comes back there. Kept in this window profile's storage.

const PLACE_KEY = "amo.lastPlace";
const SESSIONS_KEY = "amo.lastSessions";
const MAX_SESSIONS = 100;

type Back = Extract<View, { kind: "bots" | "canvas" }> | { kind: "board" | "team" | "panorama" };
type SavedView = Back | { kind: "new" } | { kind: "task"; taskId: string; back?: Back; botWorkspace?: string };

function backPlace(value: unknown): Back | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Back;
  if (v.kind === "bots") return { kind: "bots", ...(typeof v.botId === "string" ? { botId: v.botId } : {}), ...(typeof v.groupId === "string" ? { groupId: v.groupId } : {}) };
  if (v.kind === "canvas") return { kind: "canvas", ...(typeof v.topicId === "string" ? { topicId: v.topicId } : {}), ...(typeof v.referenceTaskId === "string" ? { referenceTaskId: v.referenceTaskId } : {}) };
  if (v.kind === "board" || v.kind === "team" || v.kind === "panorama") return { kind: v.kind };
  return undefined;
}

const readJson = readStoredJson;
const writeJson = writeStoredJson;

function scopeOf(v: unknown): Scope {
  const s = v as { kind?: unknown; id?: unknown } | null;
  if (s && (s.kind === "topic" || s.kind === "workspace") && typeof s.id === "string") return { kind: s.kind, id: s.id };
  return { kind: "all" };
}

function lastSessions(): Record<string, string> {
  const v = readJson(SESSIONS_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/** The place to open at: the page last left (a task with the session last looked at in it) and the scope. */
export function readPlace(): { view: View; scope: Scope } {
  const p = readJson(PLACE_KEY) as { view?: SavedView; scope?: unknown } | null | undefined;
  const scope = scopeOf(p?.scope);
  const v = p?.view;
  if (v?.kind === "task" && typeof v.taskId === "string") {
    const sessionId = lastSessions()[v.taskId];
    const back = backPlace(v.back);
    const botWorkspace = typeof v.botWorkspace === "string" ? v.botWorkspace : undefined;
    return { view: { kind: "task", taskId: v.taskId, ...(typeof sessionId === "string" ? { sessionId } : {}), ...(back ? { back } : {}), ...(botWorkspace ? { botWorkspace } : {}) }, scope };
  }
  return { view: v?.kind === "new" ? { kind: "new" } : backPlace(v) ?? { kind: "board" }, scope };
}

/** Keeps the page and scope in front (other pages come back as the board). */
export function savePlace(view: View, scope: Scope): void {
  const back = view.kind === "task" ? backPlace(view.back) : undefined;
  const saved: SavedView =
    view.kind === "task"
      ? { kind: "task", taskId: view.taskId, ...(back ? { back } : {}), ...(view.botWorkspace ? { botWorkspace: view.botWorkspace } : {}) }
      : view.kind === "new" ? { kind: "new" } : backPlace(view) ?? { kind: "board" };
  writeJson(PLACE_KEY, { view: saved, scope });
}

/** The session looked at in a task; the most recent tasks only. */
export function rememberSession(taskId: string, sessionId: string): void {
  const all = lastSessions();
  if (all[taskId] === sessionId) return;
  delete all[taskId];
  const kept = Object.entries(all).slice(-(MAX_SESSIONS - 1));
  writeJson(SESSIONS_KEY, Object.fromEntries([...kept, [taskId, sessionId]]));
}
