import type { OutcomeDraftPin } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";

// No draft text or credentials leave the renderer. The Host receives only the id it issued for this insertion.
const KEY = "amo.outcomeDraftPins";
type Pin = OutcomeDraftPin & { key: string; image?: string; finished?: "sent" | "discarded" };
const sending = new Set<string>();
const activeRequests = new Set<string>();
let host: HostLink | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;

export const hasOutcomePins = () => !!readStored(KEY);

function pins(): Pin[] {
  const raw = readStoredJson(KEY);
  return Array.isArray(raw) ? raw.filter(p => p && typeof p.id === "string" && typeof p.key === "string" && typeof p.versionId === "string") : [];
}

function save(rows: Pin[]) {
  if (rows.length) writeStoredJson(KEY, rows);
  else writeStored(KEY, null);
}

function contains(text: string, pin: Pin) {
  // An inline image can still be sent after the person removes the surrounding text.
  return text.includes("snapshot/" + pin.versionId) || !!pin.image && text.includes("restored-" + pin.image);
}

function sync() {
  if (!host) return;
  for (const row of pins()) {
    if (!row.finished || activeRequests.has(row.id)) continue;
    activeRequests.add(row.id);
    const { id, sourceTaskId, versionId, targetTaskId } = row;
    void call(host, "POST /api/outcomes/library/finish-draft", {}, {
      id, sourceTaskId, versionId, targetTaskId, sent: row.finished === "sent",
    }).then(() => {
      save(pins().filter(p => p.id !== id));
    }).catch(() => {
      // A late retry can only release its own insertion. Replay on reconnect after a window closes.
      if (host && !retry) retry = setTimeout(() => { retry = undefined; sync(); }, 5000);
    }).finally(() => activeRequests.delete(id));
  }
}

export function connectOutcomeDrafts(link: HostLink) {
  host = link;
  sync();
  return () => {
    if (host !== link) return;
    host = undefined;
    clearTimeout(retry);
    retry = undefined;
  };
}

export function registerOutcomePin(key: string, pin: OutcomeDraftPin, image?: string) {
  const rows = pins();
  if (rows.some(p => p.id === pin.id)) return;
  save([...rows, { ...pin, key, image }]);
  if (!pins().some(p => p.id === pin.id)) {
    if (host) void call(host, "POST /api/outcomes/library/finish-draft", {}, { ...pin, sent: false }).catch(() => undefined);
    throw new Error("无法保存产出引用，请检查本地存储。");
  }
}

export function moveOutcomePins(from: string, to: string) {
  const rows = pins();
  const moving = new Set(rows.filter(p => !p.finished && p.key === from).map(p => p.id));
  if (!moving.size) return;
  save(rows.map(p => moving.has(p.id) ? { ...p, key: to } : p));
  if (pins().some(p => moving.has(p.id) && p.key !== to)) throw new Error("未能移动草稿引用。");
  return () => save(pins().map(p => moving.has(p.id) && !p.finished ? { ...p, key: from } : p));
}

function finish(matches: (row: Pin) => boolean, sent: boolean) {
  const rows = pins();
  let changed = false;
  for (const row of rows) {
    if (!row.finished && matches(row)) {
      row.finished = sent ? "sent" : "discarded";
      changed = true;
    }
  }
  if (changed) { save(rows); sync(); }
}

/** Called after a successful draft write, including removal and eviction at the draft limit. */
export function savedOutcomeDraft(key: string, text: string) {
  finish(p => p.key === key && !sending.has(p.id) && !contains(text, p), false);
}

export function discardOutcomePin(id: string) {
  finish(p => p.id === id, false);
}

/** Sending clears the composer optimistically. Only a successful receipt turns its pins into permanent uses. */
export function beginOutcomeSend(key: string | null, text: string) {
  const ids = new Set(pins().filter(p => p.key === key && !p.finished && !sending.has(p.id) && contains(text, p)).map(p => p.id));
  for (const id of ids) sending.add(id);
  return (ok: boolean) => {
    for (const id of ids) sending.delete(id);
    if (ok && ids.size) finish(p => ids.has(p.id), true);
  };
}
