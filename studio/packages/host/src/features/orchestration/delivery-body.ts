import type { TaskResult } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

// Older writers put the document in chat and submit only an abstract. Never tie the
// latest chat reply to a previous version. Require the tool's exact submission receipt.
export function originalDeliveryReply(store: Store, result: TaskResult): string | undefined {
  const basis = result.submissionBasis;
  if (result.deliveryBody || result.managerTaskId || basis?.source !== "agent" || !basis.turnItemId) return;
  const session = store.getSession(result.sessionId);
  const turn = store.getItem(basis.turnItemId);
  if (!session || session.taskId !== result.taskId || session.workspaceId !== basis.workspaceId || session.runtime === "remote" ||
      turn?.type !== "turn" || turn.sessionId !== session.id || turn.state !== "completed") return;

  // Only inspect the indicated turn. Do not materialise reasoning or unrelated tool output.
  const rows = store.db.prepare(`SELECT id, type FROM items WHERE session_id = ? AND seq > ?
    AND type IN ('turn','agent','tool','user') ORDER BY seq`).iterate(session.id, turn.seq);
  let candidate: string | undefined;
  for (const row of rows) {
    if (row.type === "turn") break;
    if (row.type === "agent") {
      candidate = String(row.id);
      continue;
    }
    if (!candidate) continue;
    const previous = candidate;
    candidate = undefined;
    if (row.type !== "tool") continue;
    const tool = store.getItem(String(row.id));
    if (tool?.type !== "tool" || tool.status !== "completed" || !tool.detail || !/(?:^|[._])task_submit_result$/.test(tool.name)) continue;
    try {
      const receipt = JSON.parse(tool.detail);
      if (receipt?.id !== result.id || receipt.taskId !== result.taskId || receipt.sessionId !== session.id) continue;
    } catch { continue; }
    const reply = store.getItem(previous);
    if (reply?.type !== "agent" || reply.streaming || reply.createdAt > result.createdAt) return;
    const text = reply.markdown.trim();
    if (text && !result.summary.includes(text) && !text.startsWith("```amo-plan")) return reply.markdown;
    return;
  }
}
