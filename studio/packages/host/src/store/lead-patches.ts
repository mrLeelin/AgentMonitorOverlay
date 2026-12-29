import type { Id, LeadPatch, SessionItem } from "@amo-studio/protocol";
import { toItem } from "./rows.js";
import type { Store } from "./store.js";

type PatchNotice = Extract<SessionItem, { type: "notice" }> & { leadPatch: LeadPatch };

/** Include older pages and prior sessions, without materializing unrelated transcripts. */
export function pendingLeadPatches(store: Store, taskId: Id): PatchNotice[] {
  const rows = store.db.prepare(`SELECT seq, body FROM items
    WHERE session_id IN (SELECT id FROM sessions WHERE task_id = ?)
      AND type = 'notice' AND json_extract(body, '$.leadPatch.state') = 'pending'
    ORDER BY session_id, seq`).all(taskId);
  return rows.map(toItem).filter((item): item is PatchNotice => item.type === "notice" && item.leadPatch?.taskId === taskId);
}

export function expireLeadPatch(store: Store, item: PatchNotice): SessionItem {
  const edit = item.leadPatch;
  return store.replaceItem({ ...item, level: "warning", message: "单次修改已失效 · " + edit.path,
    leadPatch: { ...edit, state: "expired", decidedAt: new Date().toISOString(), detail: "执行权限或主控的修改范围已变化，未修改文件。请重新提出修改。" } });
}

/** Run inside the policy change transaction. The caller can publish item.updated after commit. */
export function expireLeadPatches(store: Store, taskId: Id): SessionItem[] {
  return pendingLeadPatches(store, taskId).map(item => expireLeadPatch(store, item));
}
