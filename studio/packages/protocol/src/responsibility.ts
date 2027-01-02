import type { DecisionRequest, Id, SessionItem, Task, TaskColumn } from "./entities.js";
import type { QuestionReply } from "./questions.js";
import type { TaskResult } from "./task-workflow.js";
import { retainsDelivery, sameManagementScope } from "./task-management.js";

/** The original point of contact is independent of the current executor. Never an authorization. */
export type ResponsibilityEntry =
  | { kind: "task"; id: Id; sessionId?: Id }
  | { kind: "bot"; id: Id; sessionId?: Id }
  | { kind: "group"; id: Id; postId?: Id }
  | { kind: "order"; id: Id; itemId: Id; projectId?: Id; sessionId?: Id };
export type ResponsibilityBot = { id: Id; name: string; avatar?: string | null };
export type ResponsibilitySource = ResponsibilityEntry & { label: string; bot?: ResponsibilityBot; unavailable?: string };

export interface ResponsibilityNode {
  id: Id;
  parentId?: Id;
  title: string;
  project: string;
  lead: boolean;
  bot?: ResponsibilityBot;
  model?: Task["plannedModel"];
  requirement?: string;
  sessionId?: Id;
  column: TaskColumn;
  status: string;
  /** Older snapshots have only the display label. Never recover state by parsing that label. */
  activity?: "awaiting-person" | "awaiting-manager" | "running" | "issue";
  issue?: string;
  updatedAt: string;
  archived?: true;
  pending: number;
}

export type ResponsibilityRequest =
  | { kind: "approval"; item: Extract<SessionItem, { type: "approval" }> }
  | { kind: "question"; item: Extract<SessionItem, { type: "question" }> }
  | { kind: "operation"; item: Extract<SessionItem, { type: "notice" }> }
  | { kind: "decision"; decision: Pick<DecisionRequest, "id" | "sessionId" | "question" | "options" | "detail" | "createdAt"> };

/** Different conversations on the same card may use different models and reasoning settings. */
export type ResponsibilityAction = { taskId: Id; revision: string; request: ResponsibilityRequest; model?: Task["plannedModel"] };
export interface ResponsibilityChain {
  rootId: Id;
  origin: ResponsibilitySource;
  contact: ResponsibilitySource;
  nodes: ResponsibilityNode[];
  actions: ResponsibilityAction[];
  /** The holder can change while the outcome still belongs to the original chat. */
  transfer?: { revision: string; targets: ResponsibilitySource[] };
  transfers?: { at: string; to: ResponsibilityEntry; reason: string; label?: string; avatar?: string | null }[];
  mode?: "auto" | "strict" | "delivery";
  outcome?: { id: Id; status: string; summary: string; verification: string; recognizedAt?: string; pendingReview?: true; supplement?: true; issue?: string };
  replyPreview?: string;
  followUp?: { revision: string; sessionId: Id; reopen: boolean };
}
export interface ResponsibilityView {
  chains: ResponsibilityChain[];
  interactions?: ResponsibilityInteraction[];
}
export interface ResponsibilityInteraction {
  groupId?: Id;
  id: Id; createdAt: string; sender?: ResponsibilityBot; recipient: ResponsibilityBot;
  text: string; result?: string; status: string; parentId?: Id;
  requestState?: import("./bots.js").BotRequest["status"];
  /** A real acceptance or registered worker, never the task hosting the bot conversation. */
  workId?: Id; conversation?: { taskId: Id; sessionId: Id };
}
export interface ResponsibilityInbox {
  work: { root: ResponsibilityNode; node: ResponsibilityNode; action: ResponsibilityAction }[];
  records: (ResponsibilityReceipt & { rootId: Id; answer?: string; title: string; statusNow: string })[];
  issues: { rootId: Id; node: ResponsibilityNode }[];
}
export interface ResponsibilityBadge {
  members: Id[];
  pending: number;
  /** Subset of pending which the adjacent delivery capsule can already represent. */
  reviewCount?: number;
  requestKind?: ResponsibilityRequest["kind"] | "plan";
  issues: number;
}
/** Local display projection only. Opening any version still loads the original task workflow. */
export interface DeliveryTimelineEntry {
  chatRevision?: true;
  recognizedAt?: string;
  hasImages?: true;
  botDelivery?: TaskResult["botDelivery"];
  id: Id;
  taskId: Id;
  sessionId: Id;
  contactSessionId?: Id;
  turnItemId?: Id;
  workspaceId?: Id;
  cwd?: string;
  createdAt: string;
  version: number;
  title: string;
  project: string;
  bot?: ResponsibilityBot;
  summary: string;
  state: TaskResult["state"];
  latest: boolean;
  checking?: true;
  pendingReview?: true;
  supplement?: true;
  withdrawn?: true;
  reopened?: true;
  verified: number;
  total: number;
}
/** Compact routing facts only. A click reopens the current, permission-checked source. */
export interface FocusIndex {
  contacts: { rootId: Id; contact: ResponsibilityEntry }[];
  operations: { taskId: Id; operation: Id }[];
  conversations: { sessionId: Id; source?: Id; groupId?: Id; postId?: Id }[];
  requests: (ResponsibilitySignal & { itemId: Id; version: string })[];
}
export type GroupPrompt = { groupId: Id; postId: Id; kind: "approval" | "start"; version: string; device?: true };

export interface ResponsibilitySignal {
  taskId: Id;
  sessionId: Id;
  kind: "operation" | "question" | "approval";
}
export interface ResponsibilityReceipt {
  id: Id; taskId: Id; sessionId: Id; at: string;
  kind: "approval" | "question" | "operation" | "decision";
  label: string;
  status: string;
}
export type ResponsibilityReply =
  | { kind: "approval" | "operation"; decision: "accept" | "decline" }
  | { kind: "question"; reply: QuestionReply }
  | { kind: "decision"; answer: string };

/** A historical chat notice can answer only while it is still the live contact for this exact question. */
export interface CollaborationDecisionTarget {
  kind: "task" | "bot";
  id: Id;
  taskId: Id;
  decisionId: Id;
  revision: string;
}

export interface ResponsibilityRoutes {
  "GET /api/responsibility/bot/:id/inbox/:sessionId": { req: void; res: ResponsibilityInbox };
  "GET /api/responsibility/focus": { req: void; res: FocusIndex };
  "GET /api/responsibility/group-prompts": { req: void; res: GroupPrompt[] };
  "GET /api/responsibility/attention": { req: void; res: ResponsibilitySignal[] };
  "GET /api/responsibility/delivered": { req: void; res: {kind:"bot"|"group";id:Id;sessionId?:Id;resultId:Id;createdAt:string}[] };
  "GET /api/responsibility/collaboration/:id/decision": { req: void; res: CollaborationDecisionTarget | null };
  "GET /api/responsibility/:kind/:id/badge": { req: void; res: ResponsibilityBadge };
  "GET /api/responsibility/:kind/:id/deliveries": { req: void; res: DeliveryTimelineEntry[] };
  "GET /api/responsibility/:kind/:id/deliveries/:resultId/images": { req: void; res: { alt:string; src:string }[] };
  "GET /api/responsibility/:kind/:id": { req: void; res: ResponsibilityView };
  "GET /api/responsibility/:kind/:id/history/:rootId": { req: void; res: ResponsibilityReceipt[] };
  "POST /api/responsibility/:kind/:id/respond": { req: { taskId: Id; revision: string; response: ResponsibilityReply; collaborationNoticeId?: Id }; res: { ok: true } };
  "POST /api/responsibility/:id/transfer": { req: { revision: string; target: ResponsibilityEntry; reason: string }; res: { ok: true } };
  "POST /api/responsibility/:kind/:id/follow-up": { req: { rootId: Id; revision: string; operationId: Id; text: string; reopen: boolean }; res: { queued: boolean } };
}

/** Resolve each path once. A broken path remains inspectable at its own card, never under another owner. */
export function responsibilityForest(tasks: readonly Task[]) {
  const byId = new Map(tasks.filter(t => !t.botId && retainsDelivery(t)).map(t => [t.id, t]));
  const roots = new Map<Id, Id>();
  const invalid = new Map<Id, string>();
  const children = new Map<Id, Task[]>();
  for (const task of byId.values()) {
    if (roots.has(task.id)) continue;
    const path = new Set<Id>();
    let current = task, issue: string | undefined;
    while (!roots.has(current.id) && current.managerTaskId) {
      if (path.has(current.id)) { issue = "责任关系形成循环，请在原任务调整直属主控。"; break; }
      path.add(current.id);
      const parent = byId.get(current.managerTaskId);
      if (!parent?.lead || parent.archivedAt || !sameManagementScope(parent, current)) {
        issue = "直属主控已失效或不在同一范围，请在原任务重新指定。";
        break;
      }
      current = parent;
    }
    issue ??= invalid.get(current.id);
    if (!issue && !roots.has(current.id)) roots.set(current.id, current.id);
    for (const id of path) {
      roots.set(id, issue ? id : roots.get(current.id)!);
      if (issue) invalid.set(id, issue);
    }
  }
  for (const task of byId.values()) {
    if (!task.managerTaskId || invalid.has(task.id)) continue;
    let list = children.get(task.managerTaskId);
    if (!list) children.set(task.managerTaskId, list = []);
    list.push(task);
  }
  function tree(id: Id) {
    const root = byId.get(roots.get(id) ?? "");
    const rows = root ? [root] : [];
    for (let i = 0; i < rows.length; i++) {
      const sub = children.get(rows[i]!.id);
      if (sub) for (const child of sub) rows.push(child);
    }
    return rows;
  }
  return { roots, invalid, byId, tree };
}
