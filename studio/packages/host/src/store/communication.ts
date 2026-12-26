import { randomUUID } from "node:crypto";
import type { CommunicationCounts, CommunicationKind, CommunicationStats, Id, SessionItem, TokenStats } from "@amo-studio/protocol";
import { communicationEpoch, estimateTextTokens } from "../core/communication.js";
import type { Store } from "./store.js";

function recipientBot(store: Store, sessionId: Id) {
  const session = store.getSession(sessionId);
  if (session?.botLeadTerm) return session.botLeadTerm.botId;
  const task = session?.taskId ? store.getTask(session.taskId) : undefined;
  return task?.botId ?? task?.holderBot?.id ?? null;
}

/** A receipt is unique to a delivered inbox row. Retries and repeated native echoes do not add another charge. */
export function recordCommunication(store: Store, row: Extract<SessionItem, { type: "user" }>, turnItemId?: Id) {
  const input = row.communication;
  if (!input || row.fromPerson || row.queueCancelled || row.delivery === "expired" || row.delivery === "unsent") return;
  const session = store.getSession(row.sessionId);
  if (!session || session.runtime === "remote") return;
  const silent = row.botLetter?.kind === "reply" && row.botLetter.recordOnly;
  const epoch = communicationEpoch(store, session);
  const repeated = !silent && !!store.db.prepare("SELECT 1 FROM communication_events WHERE session_id = ? AND epoch = ? AND digest = ? AND event = 'input' LIMIT 1")
    .get(session.id, epoch, input.digest);
  store.db.prepare(`INSERT OR IGNORE INTO communication_events
    (id, session_id, at, kind, event, bot_id, turn_item_id, epoch, digest, original, projected, chars, estimated, over_budget, repeated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.sessionId, new Date().toISOString(), input.kind, silent ? "silent" : "input", recipientBot(store, row.sessionId), turnItemId ?? null,
      epoch, input.digest, input.before, silent ? 0 : input.projected, silent ? 0 : row.text.length,
      silent ? 0 : estimateTextTokens(row.text), Number(!silent && input.payload > input.budget), Number(repeated));
}

/** Record returned content, not requested limit or transcript text. Retrieving a page twice consumes it twice. */
export function recordReferenceRead(store: Store, sessionId: Id, kind: CommunicationKind, ref: Id, text: string) {
  if (!text || !store.db.isOpen || !store.getSession(sessionId)) return;
  store.db.prepare(`INSERT INTO communication_events
    (id, session_id, at, kind, event, ref, bot_id, original, projected, chars, estimated, over_budget, repeated)
    VALUES (?,?,?,?, 'read', ?,?,0,0,?,?,0,0)`).run(randomUUID(), sessionId, new Date().toISOString(), kind, ref, recipientBot(store, sessionId), text.length, estimateTextTokens(text));
}

/** DSH decides the purpose before opening the native turn. Attach its receipt only when the turn exists. */
export function bindCommunicationTurn(store: Store, sessionId: Id, ids: readonly Id[], turnItem: Id | null) {
  if (!turnItem || !ids.length) return;
  const link = store.db.prepare("UPDATE communication_events SET turn_item_id=? WHERE id=? AND session_id=? AND turn_item_id IS NULL");
  for (const id of ids) link.run(turnItem, id, sessionId);
}

function zero(): CommunicationCounts {
  return { delivered: 0, silent: 0, repeated: 0, overBudget: 0, originalChars: 0, projectedChars: 0, inputChars: 0,
    estimatedInput: 0, reads: 0, readChars: 0, estimatedReads: 0 };
}

/** Group numeric metadata inside SQLite. No scan of tool results or transcript bodies. */
export function communicationStats(store: Store, range?: TokenStats["range"]): CommunicationStats | undefined {
  const filter = range ? " WHERE c.at >= ? AND c.at < ?" : "";
  const args = range ? [range.from, range.to] : [];
  const rows = store.db.prepare(`SELECT s.task_id AS taskId, t.title, c.bot_id AS botId, c.kind, SUM(c.event='input') AS delivered, SUM(c.event='silent') AS silent,
    SUM(c.repeated) AS repeated, SUM(c.over_budget) AS overBudget, SUM(c.original) AS originalChars, SUM(c.projected) AS projectedChars,
    SUM(CASE WHEN c.event='input' THEN c.chars ELSE 0 END) AS inputChars, SUM(CASE WHEN c.event='input' THEN c.estimated ELSE 0 END) AS estimatedInput,
    SUM(c.event='read') AS reads, SUM(CASE WHEN c.event='read' THEN c.chars ELSE 0 END) AS readChars,
    SUM(CASE WHEN c.event='read' THEN c.estimated ELSE 0 END) AS estimatedReads
    FROM communication_events c JOIN sessions s ON s.id=c.session_id LEFT JOIN tasks t ON t.id=s.task_id${filter}
    GROUP BY s.task_id, c.bot_id, c.kind`).all(...args) as unknown as
    (CommunicationCounts & { taskId: Id | null; title: string | null; botId: Id | null; kind: CommunicationKind })[];
  if (!rows.length) return;
  const totals = zero(), tasks = new Map<Id | null, CommunicationStats["tasks"][number]>(), kinds = new Map<CommunicationKind, CommunicationStats["kinds"][number]>();
  const bots = new Map<Id, CommunicationStats["bots"][number]>();
  const botAt = store.db.prepare("SELECT data ->> '$.name' AS name, data ->> '$.avatar' AS avatar FROM studio_bots WHERE id=? AND data ->> '$.deletedAt' IS NULL");
  const keys = Object.keys(totals) as (keyof CommunicationCounts)[];
  for (const row of rows) {
    const { kind, taskId, botId } = row;
    let bot = botId && bots.get(botId);
    if (botId && !bot) {
      const current = botAt.get(botId);
      bot = { ...zero(), botId, name: String(current?.name ?? "已移除的机器人"), avatar: current?.avatar as string | null, removed: !current };
      bots.set(botId, bot);
    }
    let task = tasks.get(taskId);
    if (!task) {
      task = { taskId, title: row.title || (taskId ? "未命名任务" : "专题会话"), ...zero(), ...(bot && row.title === bot.name ? { botId: bot.botId } : {}) };
      tasks.set(taskId, task);
    }
    const category = kinds.get(kind) ?? { kind, ...zero() };
    kinds.set(kind, category);
    for (const key of keys) { totals[key] += row[key]; task[key] += row[key]; category[key] += row[key]; if (bot) bot[key] += row[key]; }
  }
  const references = store.db.prepare(`SELECT kind,ref,COUNT(*) AS reads,SUM(chars) AS readChars FROM communication_events c
    ${filter || " WHERE 1"} AND event='read' GROUP BY kind,ref ORDER BY readChars DESC,ref LIMIT 20`).all(...args) as unknown as CommunicationStats["references"];
  const duplicates = store.db.prepare(`SELECT kind, MIN(id) AS ref, COUNT(*) AS repeats, SUM(chars) AS chars FROM communication_events c
    ${filter || " WHERE 1"} AND repeated=1 GROUP BY session_id,epoch,kind,digest ORDER BY chars DESC,ref LIMIT 20`).all(...args) as unknown as CommunicationStats["duplicates"];
  // A steer and a queued notification may belong to the same turn. Whole-turn usage includes history and tools.
  const turns = store.db.prepare(`SELECT COUNT(*) AS linked, COUNT(body ->> '$.usage.input') AS metered,
      COALESCE(SUM(body ->> '$.usage.input'),0) AS input, COALESCE(SUM(body ->> '$.usage.output'),0) AS output,
      COALESCE(SUM(body ->> '$.usage.cachedInput'),0) AS cached, COUNT(body ->> '$.endedAt') AS finished,
      COALESCE(SUM(body ->> '$.state' IN ('failed','interrupted')),0) AS failed,
      COALESCE(SUM(MAX(0,ROUND((julianday(body ->> '$.endedAt')-julianday(body ->> '$.startedAt'))*86400000))),0) AS elapsedMs
    FROM items WHERE type='turn' AND id IN (SELECT turn_item_id FROM communication_events c ${filter || " WHERE 1"} AND turn_item_id IS NOT NULL)`)
    .get(...args) as unknown as CommunicationStats["turns"];
  const tokens = (r: CommunicationCounts) => r.estimatedInput + r.estimatedReads;
  return { totals, tasks: [...tasks.values()].sort((a,b) => tokens(b) - tokens(a)), bots: [...bots.values()].sort((a,b) => tokens(b) - tokens(a)),
    kinds: [...kinds.values()].sort((a,b) => tokens(b) - tokens(a)), references, duplicates, turns };
}
