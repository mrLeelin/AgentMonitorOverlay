import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { Session } from "@amo-studio/protocol";
import { worktreePathKey } from "../core/worktree-path.js";
import type { Store } from "./store.js";

// Reserve before turn/start. The request can finish after turn/completed, or lose its reply.
// A lost reply is not proof of revocation: keep the reservation until the same thread confirms idle.
const prefix = "codex-lead-turn:";
type Reservation = { thread: string; path: string; turn?: string; finished?: boolean; full?: boolean };
function current(store: Store, id: string): Reservation | undefined {
  const row = store.getKv(prefix + id);
  return row && JSON.parse(row.value);
}
export function leadTurnReserved(store: Store, session: Session) {
  const r = current(store, session.id);
  return !!r && !r.finished && r.thread === session.runtimeRef;
}
export function leadTurnFull(store: Store, session: Session) {
  const r = current(store, session.id);
  return !!r?.full && !r.finished && r.thread === session.runtimeRef;
}
export function reserveLeadTurn(store: Store, session: Session, cwd: string, full = false) {
  store.setKv(prefix + session.id, JSON.stringify({ thread: session.runtimeRef, path: worktreePathKey(cwd), full }));
}
export function startLeadTurn(store: Store, session: Session, turn: string) {
  const r = current(store, session.id);
  if (r && !r.turn && !r.finished && r.thread === session.runtimeRef) store.setKv(prefix + session.id, JSON.stringify({ ...r, turn }));
}
function background(store: Store, id: string) {
  return store.db.prepare("SELECT 1 FROM items WHERE session_id=? AND type='background' AND json_extract(body,'$.state') IN ('pending','running') LIMIT 1").get(id);
}
export function endLeadTurn(store: Store, session: Session, turn?: string) {
  const r = current(store, session.id);
  if (!r || r.thread !== session.runtimeRef || (turn && r.turn !== turn)) return;
  if (background(store, session.id)) store.setKv(prefix + session.id, JSON.stringify({ ...r, finished: true }));
  else store.deleteKv(prefix + session.id);
}
export function leadTurnBusy(store: Store, path: string) {
  const rows = store.listKv(prefix);
  if (!rows.length) return false;
  let home: string;
  try { home = worktreePathKey(realpathSync.native(path)); } catch { return true; }
  for (const { key, value } of rows) {
    const r = JSON.parse(value) as Reservation;
    if (r.finished && !background(store, key.slice(prefix.length))) { store.deleteKv(key); continue; }
    if (!r.path || home === r.path || home.startsWith(r.path + sep) || r.path.startsWith(home + sep)) return true;
  }
  return false;
}
