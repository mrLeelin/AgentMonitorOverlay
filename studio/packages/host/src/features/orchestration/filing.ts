import { createHash } from "node:crypto";
import type { Id, Session, Task, TaskResult } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

export type SubmissionBasis = NonNullable<TaskResult["submissionBasis"]>;

/** Only the identity of the workspace, thread and appointment is stored, never their mutable credentials or paths. */
export function filingScope(task: Task, session: Session) {
  return createHash("sha256").update(JSON.stringify([task.id, task.workspaceId, task.topicId, task.managerTaskId, task.lead, task.leadMode,
    task.holderGeneration, task.holderBot?.id,
    session.id, session.workspaceId, session.profileId, session.runtime, session.runtimeRef, session.cwd, session.botLeadTerm?.termId])).digest("hex");
}

function leadSessions(store: Store, members: readonly Task[]) {
  const leads = members.filter(t => t.lead && !t.archivedAt).map(t => t.id);
  return store.sessionsForTasks(leads).filter(s => !s.holderRetired).map(s => s.id);
}

/** Per-session sequence numbers also cover an entire proposal/decision between the two snapshots. */
function operations(store: Store, sessions: Id[], since?: ReadonlyMap<Id, number>): Id[] {
  if (!sessions.length && !since?.size) return [];
  const window = new Map<Id, number | null>(since);
  for (const id of sessions) if (!window.has(id)) window.set(id, since ? 0 : null);
  const rows = store.db.prepare(`SELECT i.id FROM json_each(?) AS cursor JOIN items i ON i.session_id=cursor.key
      WHERE i.type='notice' AND instr(i.body,'leadOperation')>0 AND json_type(i.body,'$.leadOperation')='object'
      AND (i.seq > cursor.value OR json_extract(i.body,'$.leadOperation.state') IN ('pending','running'))`)
    .all(JSON.stringify(Object.fromEntries(window)));
  return rows.map(row => String(row.id));
}

export function openLeadOperations(store: Store, members: readonly Task[], since?: ReadonlyMap<Id, number>) {
  return operations(store, leadSessions(store, members), since);
}

export function captureSubmission(store: Store, task: Task, session: Session, source: SubmissionBasis["source"], members: readonly Task[]) {
  const [turn] = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
  const sessions = leadSessions(store, members);
  const operationIds = operations(store, sessions);
  const basis: SubmissionBasis = { source, scope: filingScope(task, session), workspaceId: task.workspaceId, topicId: task.topicId, generation: task.holderGeneration,
    ...(turn?.type === "turn" && turn.state === "running" ? { turnItemId: turn.id } : {}),
    ...(operationIds.length ? { operationIds } : {}) };
  return { basis, positions: new Map(sessions.map(id => [id, store.lastItemSeq(id)])) };
}

export function filingMarker(basis: SubmissionBasis): NonNullable<TaskResult["autoFinish"]> {
  const { workspaceId, topicId, generation, turnItemId } = basis;
  return { workspaceId, topicId, generation, turnItemId };
}

/** The scheduler requires accepted evidence from a lead, including when another tree depends on this one. */
export function leadDependents(store: Store, task: Task) {
  if (!task.topicId || !task.lead || task.managerTaskId || task.remote || task.archivedAt) return [];
  const edges = store.getCanvas(task.topicId)?.edges ?? [];
  const ids = new Set(edges.filter(e => e.kind === "depends" && e.from === task.id).map(e => e.to));
  return [...ids].sort().flatMap(id => {
    const child = store.getTask(id);
    if (!child || child.topicId !== task.topicId || child.remote || child.archivedAt || child.column === "done") return [];
    return [{ taskId: child.id, title: child.title || "未命名任务" }];
  });
}
