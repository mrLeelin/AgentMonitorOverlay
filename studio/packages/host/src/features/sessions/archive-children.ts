import type { Session } from "@amo-studio/protocol";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import { isBotHome } from "../botdata/data.js";
import type { SessionsFeature } from "./service.js";

export function childSelection(value: unknown): Map<string, string> {
  const selected = new Map<string, string>();
  if (!Array.isArray(value) || !value.length) throw new HostError("bad_request", "请先选择子会话。");
  for (const row of value) {
    if (!row || typeof row.id !== "string" || typeof row.updatedAt !== "string" || selected.has(row.id)) throw new HostError("bad_request", "子会话列表无效。");
    selected.set(row.id, row.updatedAt);
  }
  return selected;
}

export function eligibleChildren(feature: SessionsFeature, taskId: string, days: number): Session[] {
  const { store, runtime } = feature;
  const all = store.listSessions({ taskId });
  const byId = new Map(all.map((s) => [s.id, s]));
  const parents = new Set(all.map((s) => s.parentId ?? s.startedBy));
  const pending = new Set(store.listDecisions({ state: "open" }).map((d) => d.sessionId));
  const cutoff = Date.now() - days * 86400000;
  return all.filter((s) => {
    // Native children and session_start delegations only. Forks and independent conversations stay put.
    const owner = s.kind === "sub" ? s.parentId : s.kind === "main" && !s.parentId ? s.startedBy : null;
    const parent = owner && byId.get(owner);
    if (!parent || parent.archivedAt || parents.has(s.id) || s.archivedAt || s.writer !== "workbench" || isRemoteCopy(s) ||
        s.botLeadTerm || s.holderRetired || s.botConversation || isBotHome(store, s.id)) return false;
    if (s.status !== "completed" && !(s.status === "idle" && s.endedAt)) return false;
    if (s.reportTo) {
      const [turn] = store.findItems(s.id, "turn", {}, { newest: true, limit: 1 });
      if (turn?.type !== "turn" || turn.state !== "completed" || store.getKv(`report-turn:${s.id}`)?.value !== turn.id) return false;
      const report = store.getItem(`i-delegation-report-${s.id}-${turn.turnId}`);
      if (report?.type !== "user" || report.delivery) return false;
    }
    if (Date.parse(s.updatedAt) > cutoff || s.wake || s.pendingHandoff || (s.goal && s.goal.status !== "complete") || pending.has(s.id)) return false;
    if (runtime.hasPendingDispatch?.(s.id) || runtime.hasBackgroundWork?.(s.id, s.runtime) ||
        feature.isInterrupting(s.id) || feature.inbox.isDispatching(s.id) || store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + s.id)) return false;
    return !store.listUnfinishedItems(s.id).length && !store.findItems(s.id, "user", { delivery: "held" }, { limit: 1 }).length &&
      !store.findItems(s.id, "user", { delivery: "unsent" }, { limit: 1 }).length;
  });
}
