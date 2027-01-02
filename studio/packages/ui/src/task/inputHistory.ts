import { splitHandoffContext, type BotRecipient, type SessionItem } from "@amo-studio/protocol";
import { editedPicks, type MentionPick } from "../attach/mentions.js";
import { historyText } from "./historyText.js";

type UserRow = Extract<SessionItem, { type: "user" }>;
export interface BotRouting { recipients: BotRecipient[]; delegated: boolean }
interface SavedInput {
  sessionId: string;
  at: number;
  draft: string;
  picks: [string, MentionPick][];
  routing?: BotRouting;
  sent?: string;
  previous?: string;
}

// Keep the editor state across a renderer reload without creating a permanent second transcript.
const KEY = "amo.inputHistory.v1";

// Older versions could resend a recalled message as plain text. Only reuse passive
// references from the same body, never Bot destinations, commit actions or routing choices.
export function repeatedReferences(text: string, entries: ReturnType<typeof inputHistory>, before = entries.length) {
  const picks = new Map<string, MentionPick>();
  if (!text.includes("@")) return picks;
  const ambiguous = new Set<string>();
  // Chromium can turn consecutive spaces into non-breaking spaces in contenteditable.
  const comparable = (value: string) => value.trim().replace(/[ \u00a0]+/g, " ");
  const body = comparable(text);
  for (let i = before - 1; i >= 0; --i) {
    const entry = entries[i]!;
    if ("draft" in entry ? !entry.picks.length : entry.botLetter || !entry.text.includes("：AMO ")) continue;
    const source = "draft" in entry ? { text: entry.draft, picks: entry.picks } : historyText(entry.text);
    if (!source || comparable(source.text) !== body) continue;
    for (const [name, pick] of source.picks) {
      if (ambiguous.has(name) || !(pick.kind === "project" || pick.kind === "topic" || pick.kind === "task" || pick.kind === "session")) continue;
      const previous = picks.get(name);
      if (!previous) picks.set(name, pick);
      else if (previous.kind !== pick.kind || !("id" in previous) || previous.id !== pick.id) {
        ambiguous.add(name);
        picks.delete(name);
      }
    }
  }
  return picks;
}

let recent: SavedInput[] | undefined;
function read(): SavedInput[] {
  if (recent) return recent;
  try {
    const data = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(data)) return recent = data.filter(row => typeof row?.draft === "string" && typeof row.at === "number" &&
      Array.isArray(row.picks) && row.picks.every((p: unknown) => Array.isArray(p) && typeof p[0] === "string" && typeof p[1]?.kind === "string" && p[1].kind !== "subsession"));
  } catch { /* Storage unavailable. */ }
  return recent = [];
}

export function rememberInput(sessionId: string, draft: string, picks: ReadonlyMap<string, MentionPick>, options: Pick<SavedInput, "at" | "sent" | "previous" | "routing">) {
  if (!draft.trim()) return;
  const selected = [...editedPicks(draft, draft, picks)].filter(([, pick]) => !pick.binding?.recalled);
  const row = { sessionId, draft, picks: selected, ...options };
  const rows = read();
  rows.push(row);
  rows.sort((a, b) => a.at - b.at);
  let size = 0;
  for (let i = rows.length - 1; i >= 0; --i) {
    size += JSON.stringify(rows[i]).length;
    if (rows.length - i > 300 || size > 1_000_000) { rows.splice(0, i + 1); break; }
  }
  try { sessionStorage.setItem(KEY, JSON.stringify(rows)); } catch { /* Keep the in-memory copy. */ }
}

// Pair each send with at most one echo. Direct Bot requests and local commands have no echo.
export function inputHistory(sessionId: string, items: readonly SessionItem[], manual: boolean): (SavedInput | UserRow)[] {
  const users = items.filter((item): item is UserRow => item.sessionId === sessionId && item.type === "user");
  const opening = manual ? users[0] : undefined;
  const entries: { at: number; entry: SavedInput | UserRow }[] = [];
  const matched = new Set<UserRow>();
  const positions = new Map(users.map((row, i) => [row.id, i]));
  for (const saved of read()) {
    if (saved.sessionId !== sessionId) continue;
    const start = saved.previous ? (positions.get(saved.previous) ?? -1) + 1 : 0;
    if (saved.sent !== undefined) {
      const echo = users.find((row, i) => {
        if (i < start || matched.has(row) || (!row.fromPerson && row !== opening)) return false;
        const text = row.botLetter?.kind === "mention" ? row.botLetter.text : splitHandoffContext(row.text).text;
        return text === saved.sent || text.startsWith(saved.sent + "\n\n");
      });
      if (echo) {
        matched.add(echo);
        if (echo.queueCancelled || echo.delivery === "expired") continue;
      }
    }
    entries.push({ at: saved.at, entry: saved });
  }
  for (const row of users) {
    if (matched.has(row) || !(row.fromPerson || (row === opening && row.raw?.method !== "user/inbox")) ||
        row.delegationReport || (row.botLetter && row.botLetter.kind !== "mention") || row.relayFromSessionId || row.answersDecisionId ||
        row.queuedFromDevice || row.messagePurpose === "notification" || row.queueCancelled || row.delivery === "expired") continue;
    entries.push({ at: Date.parse(row.createdAt), entry: row });
  }
  return entries.sort((a, b) => a.at - b.at).map(row => row.entry);
}
