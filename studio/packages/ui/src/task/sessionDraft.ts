import { readStoredJson, writeStoredJson } from "../lib/stored.js";

// What is being written in a session's composer, kept per session across switching sessions and restarts (2026-10-15:
// a restart emptied the box). One map in storage; an emptied box drops its entry, and only the most recent drafts stay.

const KEY = "amo.sessionDrafts";
const MAX = 50;

type Drafts = Record<string, { text: string; at: number; goal?: boolean; goalBudget?: string }>;

function readAll(): Drafts {
  const v = readStoredJson(KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Drafts) : {};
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
export function writeSessionDraft(sessionId: string | null | undefined, text: string, now = Date.now(), goal = false, goalBudget = ""): void {
  if (!sessionId) return;
  try {
    const all = readAll();
    if (text.trim() || goal) all[sessionId] = { text, at: now, ...(goal ? { goal, goalBudget } : {}) };
    else if (sessionId in all) delete all[sessionId];
    else return;
    const kept = Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX);
    writeStoredJson(KEY, Object.fromEntries(kept));
  } catch {
    // an entry from an older version that does not sort: not kept this time
  }
}
