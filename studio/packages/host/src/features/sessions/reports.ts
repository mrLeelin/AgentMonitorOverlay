import { splitRoleUpdate, type Id, type Session, type SessionItem } from "@amo-studio/protocol";
import { isRemoteCopy } from "../../core/shared.js";
import { businessPreview, replyReadMethod } from "../../core/communication.js";
import type { Store } from "../../store/store.js";
import type { SessionInbox } from "./inbox.js";

export type ReportFallback = (from: Id, to: Id, text: string) => void;

/**
 * session_start's report (2026-10-22, after a session stopped by the person reported a half answer as done and its
 * real end went unreported): each turn of the session that ends is told to the one that started it, once — done
 * (its last reply, or only a line when it already left that session mail during the turn), stopped by the person
 * (no answer yet; the turn that finishes the work reports it), or failed (its error). A turn waiting for the person
 * has not ended. Which turn was told last is kept, so a restart neither repeats nor loses one.
 */
export function reportTurn(store: Store, inbox: Pick<SessionInbox, "put">, s: Session, fallback: ReportFallback): void {
  // A copy of a remote session (远程 step 2) is reported where it runs, never again from here.
  if (isRemoteCopy(s)) return;
  if (!s.reportTo || s.archivedAt || !(s.status === "idle" || s.status === "completed" || s.status === "interrupted" || s.status === "error")) return;
  const [turn] = store.findItems(s.id, "turn", {}, { newest: true, limit: 1 });
  if (!turn || turn.type !== "turn" || turn.state === "running") return;
  const key = `report-turn:${s.id}`;
  if (store.getKv(key)?.value === turn.id) return;
  const to = s.reportTo;
  const name = `「${s.title || "未命名会话"}」（${s.id}）`;
  let text: string;
  let replyItemId: Id | undefined;
  if (turn.state === "interrupted") text = `【你开的会话${name}被人停下了，还没有结论】它接着做完后，结果会再转给你。`;
  else if (turn.state === "failed") text = `【你开的会话${name}出错停下了】\n${reportExcerpt(turn.error ?? "（没有错误信息）", turn.id)}`;
  else {
    const mailed = store.listMail({ sessionId: to }).some((m) => m.fromSessionId === s.id && m.createdAt >= turn.startedAt);
    const [last] = store.findItems(s.id, "agent", {}, { newest: true, limit: 1 });
    const reply = last && last.type === "agent" && last.createdAt >= turn.startedAt ? last.markdown.trim() : "";
    const excerpt = last && reply ? reportExcerpt(reply, last.id) : "";
    if (!mailed && reply && last?.type === "agent" && !last.streaming && last.seq > turn.seq &&
        (!last.raw?.turnId || last.raw.turnId === turn.turnId)) replyItemId = last.id;
    text = mailed ? `【你开的会话${name}这一轮做完了，它已经用留言把结果发给你】` : `【你开的会话${name}这一轮做完了】\n${excerpt || "（它没有回复文字）"}`;
  }
  // Into the caller's inbox (2026-11-04): it goes in once the caller is free, rather than into its running turn.
  const outcome = turn.state === "failed" ? "failed" : turn.state === "interrupted" ? "interrupted" : "completed";
  const delivery = inbox.put(to, text, undefined, `i-delegation-report-${s.id}-${turn.turnId}`, { purpose: "notification", rebaseOnContextUpgrade: true, delegationReport: { childSessionId: s.id, turnId: turn.turnId, outcome, replyItemId } });
  store.setKv(key, turn.id);
  delivery.catch(() => {
    // The caller is gone or archived: it can still read it as mail.
    try {
      fallback(s.id, to, text);
    } catch {
      // Nowhere to report to.
    }
  });
}

type InboxRow = Extract<SessionItem, { type: "user" }>;
type ReadPage = { start: number; text: string; length: number };

/** Only successful tool results recorded before the caller's answer count. Never match arbitrary text in a tool log. */
export function readReports(store: Store, caller: Session, held: SessionItem[]): InboxRow[] {
  const reports = held.filter((row): row is InboxRow => row.type === "user" && !!row.delegationReport?.replyItemId &&
    row.delegationReport.outcome === "completed" && !row.delegationReport.manual && row.delivery === "held" && !row.replacesItemId &&
    !row.fromPerson && !splitRoleUpdate(row.text).update && !row.text.includes("[AMO_SHARED_CONTEXT:"));
  if (!reports.length || !caller.taskId || caller.writer !== "workbench" || (caller.status !== "idle" && caller.status !== "completed")) return [];
  // Managed workers need actual delivery before they can submit, even when they inspected the result in advance.
  const task = store.getTask(caller.taskId);
  if (!task || task.managerTaskId || task.archivedAt || task.remote) return [];
  // Some runtimes go straight from one turn to the next without an idle event. Each read belongs to one turn.
  const groups = new Map<Id, InboxRow[]>();
  for (const row of reports) {
    const id = row.raw?.turnId;
    if (!id) continue;
    const batch = groups.get(id) ?? [];
    batch.push(row);
    groups.set(id, batch);
  }
  return [...groups].flatMap(([turnId, batch]) => readInTurn(store, caller, turnId, batch));
}

export function finalReply(store: Store, turn: Extract<SessionItem, { type: "turn" }>): Extract<SessionItem, { type: "agent" }> | undefined {
  if (turn.state !== "completed") return;
  const [last] = store.findItems(turn.sessionId, "agent", { "raw.turnId": turn.turnId }, { afterSeq: turn.seq, newest: true, limit: 1 });
  if (last?.type !== "agent" || last.streaming || last.phase === "commentary" || !last.markdown.trim()) return;
  // Without an explicit final-answer marker, a message followed by more work may only be progress.
  if (!last.phase && store.pendingOrLaterTool(turn.sessionId, turn.turnId, turn.seq, last.seq)) return;
  return last;
}

function readInTurn(store: Store, caller: Session, turnId: Id, reports: InboxRow[]): InboxRow[] {
  const [turn] = store.findItems(caller.id, "turn", { turnId }, { newest: true, limit: 1 });
  if (turn?.type !== "turn") return [];
  const last = finalReply(store, turn);
  if (!last) return [];
  const scope = { "raw.turnId": turn.turnId };
  const pages = new Map<Id, ReadPage[]>(), previews = new Map<Id, { sessionId: Id; turnId: Id; preview: string }>();
  for (const tool of store.findItems(caller.id, "tool", { ...scope, kind: "mcp" }, { afterSeq: turn.seq })) {
    if (tool.type !== "tool") continue;
    const method = replyReadMethod(tool);
    if (!method) continue;
    if (tool.status !== "completed" || !tool.detail || (tool.completedAfterSeq ?? tool.seq) >= last.seq) {
      if (!last.phase) return [];
      continue;
    }
    try {
      // The direct runtime returns the MCP text block inside its result envelope.
      let result = JSON.parse(tool.detail);
      if (result.isError) {
        if (!last.phase) return [];
        continue;
      }
      if (result.content?.length === 1 && result.content[0]?.type === "text") result = JSON.parse(result.content[0].text);
      if (method === "session_wait") {
        if (Array.isArray(result.sessions)) for (const s of result.sessions) {
          if (s?.done === true && s.outcome === "completed" && s.truncated === false && s.itemId) previews.set(s.itemId, s);
        }
      } else {
        const input = JSON.parse(tool.input ?? ""), start = input.offset ?? 0;
        if (!input.itemId || input.part || !Number.isSafeInteger(start) || start < 0 || typeof result.text !== "string" || !result.text) continue;
        const list = pages.get(input.itemId) ?? [];
        list.push({ start, text: result.text, length: result.length });
        pages.set(input.itemId, list);
      }
    } catch {
      // A truncated tool log cannot establish that unlabelled text is a final reply.
      if (!last.phase) return [];
    }
  }
  return reports.filter(row => {
    const { childSessionId, turnId, replyItemId } = row.delegationReport!;
    if (!replyItemId || row.seq <= turn.seq || row.id !== `i-delegation-report-${childSessionId}-${turnId}`) return false;
    const child = store.getSession(childSessionId), reply = store.getItem(replyItemId);
    if (!child || child.reportTo !== caller.id || child.startedBy !== caller.id || child.taskId !== caller.taskId ||
        reply?.type !== "agent" || reply.sessionId !== childSessionId || reply.streaming || reply.phase === "commentary" || !reply.markdown.trim() ||
        reply.raw?.turnId && reply.raw.turnId !== turnId) return false;
    const preview = previews.get(replyItemId);
    if (preview?.sessionId === childSessionId && preview.turnId === turnId && preview.preview === reply.markdown.trim()) return true;
    // Concurrent reads may settle out of order. A final page alone is never sufficient.
    let through = 0;
    for (const page of pages.get(replyItemId)?.sort((a, b) => a.start - b.start) ?? []) {
      if (page.start > through) break;
      if (page.length === reply.markdown.length && reply.markdown.startsWith(page.text, page.start)) through = Math.max(through, page.start + page.text.length);
    }
    return through === reply.markdown.length;
  });
}

/** How much of the new session's reply a report carries. */
function reportExcerpt(body: string, itemId: Id): string {
  const preview = businessPreview(body, 180);
  return preview === body ? body : `${preview}\n完整记录见 task_read_reply({itemId:"${itemId}"})。`;
}
