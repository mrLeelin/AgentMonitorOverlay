import type { Id, Session } from "@amo-studio/protocol";
import { isRemoteCopy } from "../../core/shared.js";
import { businessPreview } from "../../core/communication.js";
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
  if (turn.state === "interrupted") text = `【你开的会话${name}被人停下了，还没有结论】它接着做完后，结果会再转给你。`;
  else if (turn.state === "failed") text = `【你开的会话${name}出错停下了】\n${reportExcerpt(turn.error ?? "（没有错误信息）", turn.id)}`;
  else {
    const mailed = store.listMail({ sessionId: to }).some((m) => m.fromSessionId === s.id && m.createdAt >= turn.startedAt);
    const [last] = store.findItems(s.id, "agent", {}, { newest: true, limit: 1 });
    const reply = last && last.type === "agent" && last.createdAt >= turn.startedAt ? last.markdown.trim() : "";
    const excerpt = last && reply ? reportExcerpt(reply, last.id) : "";
    text = mailed ? `【你开的会话${name}这一轮做完了，它已经用留言把结果发给你】` : `【你开的会话${name}这一轮做完了】\n${excerpt || "（它没有回复文字）"}`;
  }
  // Into the caller's inbox (2026-11-04): it goes in once the caller is free, rather than into its running turn.
  const outcome = turn.state === "failed" ? "failed" : turn.state === "interrupted" ? "interrupted" : "completed";
  const delivery = inbox.put(to, text, undefined, `i-delegation-report-${s.id}-${turn.turnId}`, { purpose: "notification", rebaseOnContextUpgrade: true, delegationReport: { childSessionId: s.id, turnId: turn.turnId, outcome } });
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

/** How much of the new session's reply a report carries. */
function reportExcerpt(body: string, itemId: Id): string {
  const preview = businessPreview(body, 180);
  return preview === body ? body : `${preview}\n完整记录见 task_read_reply({itemId:"${itemId}"})。`;
}
