import { planeTicketChatJobId, responsibilityForest, type DecisionRequest, type FocusIndex, type PlaneBotAttention, type ResponsibilityEntry, type Session, type StateSnapshot, type Task } from "@amo-studio/protocol";
import { pendingPrompts } from "./managedAttention.js";
import type { LeadReviewAttention } from "./leadAttention.js";

/** Session status and ticket flags are fallback summaries, never extra copies of a concrete request. */
export function focusPrompts(state: StateSnapshot | null, decisions: readonly DecisionRequest[], jobs: readonly PlaneBotAttention[],
  index: FocusIndex | null, prerequisites: ReadonlySet<string>, reviews: readonly LeadReviewAttention[]) {
  const raw = pendingPrompts(state, decisions, jobs);
  const live = new Map(state?.sessions.filter(s => !s.archivedAt && !s.holderRetired).map(s => [s.id,s]));
  const requests = (index?.requests ?? []).filter(r => live.get(r.sessionId)?.taskId === r.taskId);
  const waiting = raw.waiting.filter(s => !requests.some(r => r.sessionId === s.id));
  const planeNeeds = raw.planeNeeds.filter(j => {
    const ids = new Set([j.rootTaskId ?? j.taskId, ...(j.requestTaskIds ?? [])]);
    if (j.pendingOperation) return !requests.some(r => r.kind === "operation" && ids.has(r.taskId));
    return j.state !== "awaiting-user" || !requests.some(r => ids.has(r.taskId));
  });
  const leadReviews = reviews.filter(item => !raw.planeWorkers.has(item.task.id));
  const deliveries = (state?.tasks ?? []).flatMap(task => {
    if (task.archivedAt || task.remote || task.managerTaskId || raw.planeWorkers.has(task.id) || leadReviews.some(r => r.task.id === task.id)) return [];
    const final = task.finalDelivery;
    const supplement = task.column === "done" && task.lead && final?.delivered && !final.adoptionPending && prerequisites.has(task.id);
    if (!supplement && !final?.pendingId) return [];
    return [{ task, supplement: !!supplement, key: supplement ? "supplement:" + (final?.deliveredId ?? task.id) : "result:" + final!.pendingId }];
  });
  return { ...raw, waiting: waiting.filter(s => s.status !== "awaiting-review" ||
    !leadReviews.some(r => r.task.id === s.taskId) && !deliveries.some(d => d.task.id === s.taskId)),
    requests, leadReviews, deliveries, planeNeeds };
}

export interface Owner {
  key: string;
  kind: ResponsibilityEntry["kind"] | "session";
  id: string;
  root?: Task;
  contact?: ResponsibilityEntry;
  job?: PlaneBotAttention;
  work: string;
}
export function focusOwners(tasks: readonly Task[], index: FocusIndex | null, jobs: readonly PlaneBotAttention[]) {
  const byId = new Map(tasks.filter(t => !t.archivedAt).map(t => [t.id, t]));
  const { roots } = responsibilityForest(tasks);
  const contacts = new Map(index?.contacts.map(r => [r.rootId, r.contact]));
  const operations = new Map(index?.operations.map(r => [r.taskId, r.operation]));
  const byJob = new Map(jobs.map(j => [j.id, j]));
  const tickets = new Map(jobs.flatMap(j => [j.rootTaskId ?? j.taskId, ...(j.requestTaskIds ?? [])].flatMap(id => id ? [[id,j] as const] : [])));
  return (taskId?: string | null, session?: Session, order?: PlaneBotAttention): Owner => {
    const rootId = taskId && (roots.get(taskId) ?? taskId);
    const root = rootId ? byId.get(rootId) : undefined;
    const contact = root && contacts.get(root.id);
    const ticketId = session && planeTicketChatJobId(session.id);
    const job = order ?? (ticketId ? byJob.get(ticketId) : undefined) ?? tickets.get(taskId ?? "") ?? tickets.get(root?.id ?? "") ??
      (contact?.kind === "order" ? byJob.get(contact.id) : undefined);
    const operation = root && operations.get(root.id);
    // A real contact, including fallback to a local task, always wins over the executor's identity.
    const bot = contact ? undefined : (root?.botId ?? (root?.botLead?.kind === "appointed" ? root.botLead.term.botId : undefined));
    const kind = job || ticketId ? "order" : contact?.kind ?? (bot ? "bot" : root ? "task" : "session");
    const id = job?.id ?? ticketId ?? contact?.id ?? bot ?? root?.id ?? session?.id ?? taskId ?? "";
    const key = kind + ":" + id;
    const work = kind === "order" ? key : operation ? "operation:" + operation : root?.botId && session ? "chat:" + session.id : "task:" + (root?.id ?? id);
    return { key, id, kind, root, contact, job, work };
  };
}
