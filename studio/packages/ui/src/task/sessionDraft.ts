import { boundMention, mentionPosition, type MentionBinding, type MentionPick } from "../attach/mentions.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { hasOutcomePins, savedOutcomeDraft } from "../bots/outcomeDraftPins.js";

// What is being written in a session's composer, kept per session across switching sessions and restarts (2026-10-15:
// a restart emptied the box). One map in storage; an emptied box drops its entry, and only the most recent drafts stay.

const KEY = "amo.sessionDrafts";
const MAX = 50;

type Drafts = Record<string, { text: string; at: number; goal?: boolean; goalBudget?: string; routing?: [string, string][]; bots?: [string,string,MentionBinding?][]; refs?: [string, MentionPick][] }>;

function readAll(): Drafts {
  const v = readStoredJson(KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Drafts) : {};
}

/** For legacy snapshots without insertion ids, prove absence without sending any draft text to the Host. */
export function noLocalOutcomeDraft(versionId: string, image?: string) {
  try {
    const drafts = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Drafts;
    return !!drafts && typeof drafts === "object" && !Array.isArray(drafts) && Object.values(drafts).every(d =>
      typeof d?.text === "string" && !d.text.includes("snapshot/" + versionId) && (!image || !d.text.includes("restored-" + image)));
  } catch { return false; }
}

/** Routing can change the model and cost. Restore only a saved ID, never guess by the display name. */
export function draftRoutingPicks(sessionId: string | null | undefined): Map<string, MentionPick> {
  const draft = sessionId && readAll()[sessionId];
  const picks = new Map<string, MentionPick>();
  if (draft && typeof draft.text === "string" && Array.isArray(draft.refs)) {
    for (const entry of draft.refs) {
      if (!Array.isArray(entry)) continue;
      const [name, ref] = entry;
      if (typeof name !== "string" || mentionPosition(draft.text, name) < 0 || !ref || typeof ref !== "object" || !("id" in ref) || typeof ref.id !== "string") continue;
      if (ref.kind === "topic" || ref.kind === "task" || (ref.kind === "project" && typeof ref.path === "string") ||
          (ref.kind === "session" && (ref.taskId === null || typeof ref.taskId === "string"))) picks.set(name, ref);
    }
  }
  if (draft && typeof draft.text === "string" && Array.isArray(draft.routing)) {
    for (const pair of draft.routing) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" && mentionPosition(draft.text, pair[0]) >= 0) picks.set(pair[0], { kind: "routing", id: pair[1] });
    }
  }
  if (draft && typeof draft.text === "string" && Array.isArray(draft.bots)) {
    for (const pair of draft.bots) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string") continue;
      const pick: MentionPick = { kind:"bot", id:pair[1], binding:pair[2] };
      if (boundMention(draft.text, pair[0], pick)) picks.set(pair[0], pick);
    }
  }
  return picks;
}

/** Keep the pending Goal marker separate from ordinary message text. */
export function readComposerDraft(sessionId: string | null | undefined) {
  const d = sessionId ? readAll()[sessionId] : undefined;
  return { id: sessionId, text: typeof d?.text === "string" ? d.text : "", goal: d?.goal === true, goalBudget: d?.goal === true && typeof d.goalBudget === "string" ? d.goalBudget : "" };
}

export function readSessionDraft(sessionId: string | null | undefined): string {
  return readComposerDraft(sessionId).text;
}

/** A bare /goal is a draft even before the objective is typed. */
export function writeSessionDraft(sessionId: string | null | undefined, text: string, now = Date.now(), goal = false, goalBudget = "", picks?: ReadonlyMap<string, MentionPick>): void {
  if (!sessionId) return;
  try {
    const all = readAll();
    const routing = picks ? [...picks].flatMap(([name, p]): [string, string][] => p.kind === "routing" && mentionPosition(text, name) >= 0 ? [[name, p.id]] : []) : [];
    const bots = picks ? [...picks].flatMap(([name, p]): [string, string, MentionBinding][] =>
      p.kind === "bot" && p.binding && !p.binding.recalled && boundMention(text, name, p) ? [[name, p.id, p.binding]] : []) : [];
    const refs = sessionId.startsWith("todo-supplement:") && picks ? [...picks].filter(([name, p]) => p.kind !== "routing" && p.kind !== "bot" && p.kind !== "commit" && mentionPosition(text, name) >= 0) : [];
    if (text.trim() || goal) all[sessionId] = { text, at: now, ...(routing.length ? { routing } : {}), ...(bots.length ? { bots } : {}), ...(refs.length ? { refs } : {}), ...(goal ? { goal, goalBudget } : {}) };
    else if (sessionId in all) delete all[sessionId];
    else {
      // An active composer can receive and erase a reference before the first debounced save.
      if (hasOutcomePins()) savedOutcomeDraft(sessionId, "");
      return;
    }
    const sorted = Object.entries(all).sort((a, b) => b[1].at - a[1].at);
    const kept = sorted.slice(0, MAX);
    writeStoredJson(KEY, Object.fromEntries(kept));
    if (!hasOutcomePins()) return;
    // A failed localStorage write leaves the old draft live. Never release its files in that case.
    const saved = readAll();
    if ((saved[sessionId]?.text ?? "") === (text.trim() || goal ? text : "")) savedOutcomeDraft(sessionId, text);
    for (const [id] of sorted.slice(MAX)) if (!saved[id]) savedOutcomeDraft(id, "");
  } catch {
    // an entry from an older version that does not sort: not kept this time
  }
}
