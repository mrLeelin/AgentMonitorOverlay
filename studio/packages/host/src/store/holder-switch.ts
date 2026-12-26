import type { Id, TaskHolderSwitch } from "@amo-studio/protocol";
import type { Store } from "./store.js";

// Bot 持卡 step 2 (2026-12-11): 换持卡人 on an execution card. One record per card, kept after the switch: pending is
// the change not done yet (cleared once done); generation counts the card's switches even after the Bot is taken off;
// retired lists the sessions archived by a switch, which may not be restored or forked (they spoke for an earlier
// holder). No migration: a card without a record has generation 1 and no retired sessions.
export const HOLDER_SWITCH_PREFIX = "bots.holderSwitch:";

/** Approval is bound to the local work the assignment may start, including queued starts. */
export interface GorillaAssignment {
  receiptKey: string;
  workspaceId: Id;
  execution: { profileId: Id; permission: string; networkAccess: boolean } | null;
}

export interface HolderSwitchPending extends TaskHolderSwitch {
  /** A restart must never interpret idle as acknowledgement of a pending interrupt. */
  stoppingTurn?: Id;
  /** Both takeover paths keep the grants and checkout. Only an explicit appointment changes the assignee. */
  refresh?: { from: Id; planHash: string; termId: Id; networkAccess?: boolean; appointed?: boolean };
  botId: Id | null;
  summary?: string;
  /** Set once switched: the handoff the new holder's first session starts with. */
  handoff?: string;
  /** Same frozen handoff without the verbose Git listing. */
  handoffBrief?: string;
  /** Direct worktrees belong to the original session, outside the dispatch queue's checkout registry. */
  cwd?: string | null;
  sessionId?: Id;
  managerTaskId?: Id;
  gorilla?: GorillaAssignment;
}

export interface HolderSwitchRecord {
  taskId: Id;
  generation: number;
  retired: Id[];
  pending?: HolderSwitchPending;
  /** The last switch that finished: a retry of it gets the current view instead of a second switch. */
  done?: Id;
}

export function holderSwitch(store: Store, taskId: Id): HolderSwitchRecord | undefined {
  const saved = store.getKv(HOLDER_SWITCH_PREFIX + taskId)?.value;
  if (!saved) return undefined;
  try { return JSON.parse(saved) as HolderSwitchRecord; } catch { return undefined; }
}

export function saveHolderSwitch(store: Store, record: HolderSwitchRecord): void {
  store.setKv(HOLDER_SWITCH_PREFIX + record.taskId, JSON.stringify(record));
}

export function pendingHolderSwitches(store: Store): HolderSwitchRecord[] {
  return store.listKv(HOLDER_SWITCH_PREFIX).flatMap((row) => {
    try {
      const record = JSON.parse(row.value) as HolderSwitchRecord;
      return record.pending ? [record] : [];
    } catch { return []; }
  });
}

/** A session a switch archived: it worked for an earlier holder of its card. */
export function retiredHolderSession(store: Store, taskId: Id | null, sessionId: Id): boolean {
  return !!taskId && !!holderSwitch(store, taskId)?.retired.includes(sessionId);
}

/** What the Task shows of a pending switch. */
export function holderSwitchView(pending: HolderSwitchPending): TaskHolderSwitch {
  const { operationId, to, state, reason, error, requestedAt, by } = pending;
  return { operationId, to, state, ...(reason ? { reason } : {}), ...(error ? { error } : {}), requestedAt, ...(by ? { by } : {}) };
}
