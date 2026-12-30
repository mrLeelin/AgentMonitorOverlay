import type { BotLeadSource, BotTopicProposal, Id, ResponsibilityEntry, ResponsibilityChain, Task } from "@amo-studio/protocol";
import { GROUP_WORK_PREFIX } from "./kv-keys.js";
import type { Store } from "./store.js";
import { isOrderSession } from "./work-order-identity.js";

export const CONTACT_KEY = "task.responsibility:";
type Entry = ResponsibilityEntry;
export type ContactRecord = { origin: Entry; transfers?: ResponsibilityChain["transfers"] };

function parse<T>(value?: string): T | undefined {
  try { return value ? JSON.parse(value) : undefined; } catch { return undefined; }
}

function validEntry(entry: Entry | undefined): entry is Entry {
  if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return false;
  if (entry.kind === "group") return entry.postId === undefined || typeof entry.postId === "string";
  return (entry.kind === "bot" || entry.kind === "task") && (entry.sessionId === undefined || typeof entry.sessionId === "string");
}

function readContact(value?: string) {
  const record = parse<ContactRecord>(value);
  if (!record || !validEntry(record.origin)) return;
  if (record.transfers !== undefined && (!Array.isArray(record.transfers) ||
    !record.transfers.every(t => t && validEntry(t.to) && typeof t.reason === "string" && typeof t.at === "string" &&
      (t.label === undefined || typeof t.label === "string") && (t.avatar == null || typeof t.avatar === "string")))) return;
  return record;
}

export function rememberContact(store: Store, taskId: Id, origin: Entry) {
  // A follow-up from a different chat, reappointment or retry must never take over the original route.
  if (!store.getKv(CONTACT_KEY + taskId)) store.setKv(CONTACT_KEY + taskId, JSON.stringify({ origin }));
}

/** A separate collaboration coordinator reports to the commissioning conversation. It never becomes its manager by this link. */
export function collaborationContact(store: Store, source: Task, sessionId: Id): Entry {
  if (source.botId) return { kind: "bot", id: source.botId, sessionId };
  const prior = readContact(store.getKv(CONTACT_KEY + source.id)?.value);
  const contact = prior?.transfers?.at(-1)?.to ?? prior?.origin;
  return contact?.kind === "bot" || contact?.kind === "group" ? contact : { kind: "task", id: source.id, sessionId };
}

export function contacts(store: Store) {
  const result = new Map<Id, ContactRecord>();
  for (const row of store.listKv(CONTACT_KEY)) {
    const record = readContact(row.value);
    if (record) result.set(row.key.slice(CONTACT_KEY.length), record);
  }
  return result;
}

export function transferContact(store: Store, taskId: Id, record: ContactRecord, to: Entry, reason: string, label?: string) {
  // Preserve the name as it appeared at transfer time. Avatar bytes stay in the bot directory.
  const transfers = [...record.transfers ?? [], { at: new Date().toISOString(), to, reason, label }];
  store.setKv(CONTACT_KEY + taskId, JSON.stringify({ origin: record.origin, transfers }));
}

/** Team ticket conversations also live on the bot's task. Never treat one as a personal commission. */
export function personalChatContact(store: Store, sessionId?: string): Entry | undefined {
  if (typeof sessionId !== "string" || !sessionId) return;
  const session = store.getSession(sessionId);
  if (!session?.taskId || session.parentId || session.startedBy || session.kind !== "main" || session.runtime === "remote") return;
  const botId = store.getTask(session.taskId)?.botId;
  if (!botId || isOrderSession(store, sessionId) || store.db.prepare("SELECT 1 FROM studio_bot_group_chats WHERE session_id=?").get(sessionId)) return;
  return { kind: "bot", id: botId, sessionId };
}

export function contactFromRequest(store: Store, id: Id): Entry | undefined {
  const row = store.db.prepare("SELECT bot_id, session_id, source_session_id, data FROM studio_bot_requests WHERE id=?").get(id);
  if (!row) return;
  const group = parse<{ group?: { groupId: string; postId: string } }>(String(row.data))?.group;
  if (group?.groupId) return { kind: "group", id: group.groupId, postId: group.postId };
  return personalChatContact(store, row.source_session_id as string) ?? { kind: "bot", id: String(row.bot_id), sessionId: row.session_id as string || undefined };
}

export function contactFromLead(store: Store, source: BotLeadSource, botId: Id, task: Task): Entry | undefined {
  if (source.kind === "bot-request") return contactFromRequest(store, source.requestId);
  if (source.kind === "user-message") {
    if (typeof source.messageId !== "string" || typeof source.sessionId !== "string") return;
    const item = store.getItem(source.messageId);
    if (item?.type !== "user" || item.fromPerson !== true || item.sessionId !== source.sessionId || item.botLetter || item.queuedFromDevice ||
        item.relayFromSessionId || item.queueCancelled || item.delivery === "expired") return;
    const chat = personalChatContact(store, source.sessionId);
    if (chat) return chat;
    const session = store.getSession(source.sessionId);
    if (!session?.taskId || session.taskId === task.id || session.kind !== "main" || session.parentId || session.startedBy || session.runtime === "remote" ||
        session.archivedAt || session.holderRetired || session.writer !== "workbench" ||
        session.workspaceId !== task.workspaceId || isOrderSession(store, session.id)) return;
    const original = store.getTask(session.taskId);
    if (original && !original.botId && !original.managerTaskId && !original.remote && !original.archivedAt && original.workspaceId === task.workspaceId)
      return { kind: "task", id: original.id, sessionId: session.id };
    return;
  }
  if (source.kind === "bot-proposal") {
    const rows = parse<BotTopicProposal[]>(store.getKv("bots.topicProposals:" + botId)?.value);
    const proposal = Array.isArray(rows) && rows.find(row => row?.id === source.proposalId && row.botId === botId);
    return { kind: "bot", id: botId, sessionId: proposal ? proposal.sessionId : undefined };
  }
}

/** Older group assignments also created personal work receipts. Resolve the original group first.
 * Neither group membership, an append nor the current holder establishes provenance. */
export function recoverContacts(store: Store, tasks: readonly Task[]) {
  const missing = new Map(tasks.filter(t => !t.remote && !t.botId).map(t => [t.id, t]));
  for (const row of store.listKv(CONTACT_KEY)) missing.delete(row.key.slice(CONTACT_KEY.length));
  const remember = (taskId: Id, entry?: Entry, workspaceId?: Id) => {
    const task = missing.get(taskId);
    if (!task || !entry || workspaceId && task.workspaceId !== workspaceId) return;
    rememberContact(store, taskId, entry);
    missing.delete(taskId);
  };
  for (const row of store.listKv(GROUP_WORK_PREFIX)) {
    const links = parse<{ taskId: Id; action: string; workspaceId: Id; sources: { postId: Id }[] }[]>(row.value);
    if (Array.isArray(links)) for (const link of links) {
      if (link && ["lead", "execute", "local"].includes(link.action)) remember(link.taskId,
        { kind: "group", id: row.key.slice(GROUP_WORK_PREFIX.length), postId: link.sources?.[0]?.postId }, link.workspaceId);
    }
  }
  for (const row of store.db.prepare("SELECT task_id, request_id FROM studio_bot_workers").all()) {
    if (missing.has(String(row.task_id))) remember(String(row.task_id), contactFromRequest(store, String(row.request_id)));
  }
  for (const row of store.db.prepare("SELECT task_id, bot_id, source FROM studio_bot_lead_terms WHERE generation = 1").all()) {
    const source = parse<BotLeadSource>(String(row.source));
    const task = missing.get(String(row.task_id));
    if (source && task) remember(task.id, contactFromLead(store, source, String(row.bot_id), task));
  }
  type Receipt = { taskId: Id; kind?: string; sessionId?: Id; workspaceId?: Id; operationId?: Id; autonomous?: boolean; fingerprint?: string };
  const prefix = "bots.work:";
  for (const row of store.listKv(prefix)) {
    const saved = parse<{ homeReceipts?: Receipt[]; starts?: Receipt[] }>(row.value);
    const id = row.key.slice(prefix.length);
    if (Array.isArray(saved?.homeReceipts)) for (const r of saved.homeReceipts) {
      if (r?.kind === "lead" || r?.kind === "execute") remember(r.taskId, { kind: "bot", id, sessionId: r.sessionId });
    }
    if (Array.isArray(saved?.starts)) for (const r of saved.starts) {
      // A direct work preview can precede the bot's first chat. Deleted group work also has no session,
      // but GroupWork always used the group: namespace. Require the original direct receipt and commission.
      if (!r || !missing.has(r.taskId) || typeof r.operationId === "string" && r.operationId.startsWith("group:")) continue;
      const direct = !r.sessionId && r.workspaceId && r.autonomous === false && typeof r.operationId === "string" && r.operationId.trim() &&
        typeof r.fingerprint === "string" && /^[0-9a-f]{64}$/.test(r.fingerprint) && missing.get(r.taskId)?.commissionedWork;
      if (r.sessionId || direct) remember(r.taskId, { kind: "bot", id, sessionId: r.sessionId }, r.workspaceId);
    }
  }
  const collaborations = parse<Array<{ original: Id; source: Id; managerId?: Id; request?: { managerId?: Id } }>>(store.getKv("bots.release-plans")?.value);
  if (Array.isArray(collaborations)) for (const run of collaborations) {
    if (!run?.managerId || run.request?.managerId || !missing.has(run.managerId) || !run.original || !run.source || run.original === run.managerId) continue;
    const original = store.getTask(run.original);
    if (original && !original.remote && store.getSession(run.source)?.taskId === original.id)
      remember(run.managerId, collaborationContact(store, original, run.source));
  }
}
