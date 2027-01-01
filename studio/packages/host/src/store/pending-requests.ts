import type { DecisionRequest, Id, ResponsibilityRequest, Session, SessionItem } from "@amo-studio/protocol";
import type { Store } from "./store.js";

function request(item: SessionItem): ResponsibilityRequest | undefined {
  if (item.type === "approval" && item.state === "pending") return { kind: "approval", item };
  if (item.type === "question" && item.state === "pending") return { kind: "question", item };
  if (item.type === "notice" && item.leadOperation?.state === "pending") return { kind: "operation", item };
}

/** Use the original pending items as the inbox. No copy of a command, response or question goes to the model or the group. */
export function pendingRequests(store: Store, sessions: Session[], decisions: DecisionRequest[]) {
  const bySession = new Map<Id, ResponsibilityRequest[]>();
  const add = (id: Id, req: ResponsibilityRequest) => {
    let items = bySession.get(id);
    if (!items) bySession.set(id, items = []);
    items.push(req);
  };
  const live = new Map(sessions.filter(s => s.writer !== "terminal-handoff" && !s.archivedAt && !s.holderRetired && s.writer !== "archived" && s.runtime !== "remote").map(s => [s.id, s]));
  if (!live.size) return bySession;
  // Restrict by session and type before inspecting JSON. A transcript may have thousands of unrelated tool outputs.
  const rows = store.db.prepare(`SELECT id FROM items WHERE session_id IN (SELECT value FROM json_each(?))
    AND (type='approval' OR type='question' OR type='notice') AND instr(body, 'pending') > 0 AND
    (CASE WHEN type='notice' THEN json_extract(body,'$.leadOperation.state')
      ELSE json_extract(body,'$.state') END)='pending' ORDER BY seq`).all(JSON.stringify([...live.keys()]));
  const seen = new Set<string>();
  for (const row of rows) {
    const item = store.getItem(String(row.id));
    if (!item) continue;
    const pending = request(item);
    if (!pending) continue;
    const key = JSON.stringify([item.sessionId, pending.kind, item.type === "approval" ? item.approvalId : item.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    add(item.sessionId, pending);
  }
  for (const d of decisions) {
    if (d.state !== "open" || d.routedToTaskId || d.audience === "plane-requester" || live.get(d.sessionId)?.taskId !== d.taskId ||
        !d.taskId || store.getTask(d.taskId)?.managerTaskId) continue;
    const { id, sessionId, question, options, detail, createdAt } = d;
    add(d.sessionId, { kind: "decision", decision: { id, sessionId, question, options, detail, createdAt } });
  }
  return bySession;
}
