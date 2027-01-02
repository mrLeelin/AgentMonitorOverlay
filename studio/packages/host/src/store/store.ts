import { rememberInitialMode } from "./execution-policy.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { timeSync } from "../core/stalls.js";
import { collectSubtreeIds, sessionRoutingMention, ENDED_STATUSES, pruneLinks, readExecutionPlan, recordedFileEdits, type CanvasDoc, type HostEvent, type Id, type Session, type SessionItem, type SessionOptions, type Task, type TaskColumn, type TaskRemote, type Topic, type Workspace } from "@amo-studio/protocol";
import { enqueueItem } from "./topic-memory.js";
import { DocumentStore } from "./documents.js";
import { ATTACHMENT_ID, str, strOrNull, toItem, toSession, toTask, toTopic, toWorkspace, type Row } from "./rows.js";
import { purgeTaskOrders } from "./team-data.js";
import { MIGRATIONS } from "./migrations.js";
import { kvPrefixes, PERSONAL_INPUT_PREFIX, SESSION_ROUTING_PREFIX, MCP_SESSION_PREFIX, MCP_TOKEN_PREFIX, MESSAGE_PURPOSE_PREFIX, TASK_CAPABILITIES_PREFIX, TASK_PARTICIPATION_PREFIX, TASK_COMPLETION_ARCHIVE_PREFIX, TASK_EXECUTOR_PREFIX } from "./kv-keys.js";
import { setTaskExecutionNetworkAccess } from "./task-execution-permission.js";
import { HOLDER_SWITCH_PREFIX } from "./holder-switch.js";
import { ROUTE_DECLINE_KEY } from "./task-dispatch-route.js";
import { WORKSPACE_ALLOWED_BOTS_KEY } from "./workspace-bots.js";
import { BOT_COMMISSION_PREFIX, COLLABORATION_NOTICE_PREFIX, BOT_OPERATION_PREFIX, CHAT_COMMIT_PREFIX } from "./kv-keys.js";

// Bot 持卡 step 1 (2026-12-11): the holder comes from the executor record (non-lead cards) or the lead's current term.
// A term is current while ended_at IS NULL; studio_bot_lead_current_task keeps that to one row per task, so the join
// cannot multiply tasks. Its identity is the appointment snapshot (name, avatar, profileId), its source a JSON column.
const TASK_SELECT = `SELECT t.*, (SELECT value FROM kv WHERE key='task.brief:' || t.id) AS task_brief,
  CASE WHEN t.lead = 0 AND t.manager_task_id IS NULL THEN (SELECT value FROM kv WHERE key='task.delivery-mode:' || t.id) END AS personal_review,
  CASE WHEN t.lead = 0 AND t.manager_task_id IS NOT NULL THEN (SELECT value FROM kv WHERE key='task.execution-permission:' || t.id) END AS dispatch_permission,
  b.id AS bot_id, CASE WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.bot') END AS executor_bot,
  CASE WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.source') END AS executor_source,
  CASE WHEN t.lead = 0 AND json_valid(executor.value) THEN json_extract(executor.value, '$.assignment.mode') END AS assignment_mode,
  CASE WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.reason') END AS executor_reason,
  CASE WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.generation') END AS executor_generation,
  CASE WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.modelOverride') END AS executor_model_override,
  CASE WHEN t.lead = 1 AND json_valid(lead_term.snapshot) THEN json_extract(lead_term.snapshot, '$.profileId', '$.options.model', '$.options.effort', '$.options.fast')
    WHEN t.lead = 0 AND json_valid(executor.value) THEN json_extract(executor.value, '$.profileId', '$.options.model', '$.options.effort', '$.options.fast') END AS holder_options,
  lead_term.bot_id AS lead_term_bot_id, lead_term.generation AS lead_term_generation,
  json_extract(holder.data, '$.deletedAt') AS holder_deleted_at,
  CASE WHEN json_valid(lead_term.snapshot) THEN json_extract(lead_term.snapshot, '$.name') END AS lead_term_name,
  CASE WHEN json_valid(lead_term.snapshot) THEN json_extract(lead_term.snapshot, '$.avatar') END AS lead_term_avatar,
  CASE WHEN json_valid(lead_term.snapshot) THEN json_extract(lead_term.snapshot, '$.profileId') END AS lead_term_profile_id,
  CASE WHEN json_valid(lead_term.source) THEN json_extract(lead_term.source, '$.kind') END AS lead_term_source,
  CASE WHEN json_valid(holder_switch.value) THEN json_extract(holder_switch.value, '$.pending') END AS holder_switch_pending,
  participation.value AS bot_participation,
  commission.value AS commissioned_work,
  capabilities.value AS capability_bots,
  route_decline.value AS route_decline_reason,
  completion_archive.value = t.archived_at AS completion_archived
  FROM tasks t LEFT JOIN studio_bots b ON b.task_id = t.id
  LEFT JOIN kv participation ON participation.key = '${TASK_PARTICIPATION_PREFIX}' || t.id
  LEFT JOIN kv commission ON commission.key = '${BOT_COMMISSION_PREFIX}' || t.id
  LEFT JOIN kv capabilities ON capabilities.key = '${TASK_CAPABILITIES_PREFIX}' || t.id
  LEFT JOIN kv executor ON executor.key = '${TASK_EXECUTOR_PREFIX}' || t.id
  LEFT JOIN studio_bot_lead_terms lead_term ON lead_term.task_id = t.id AND lead_term.ended_at IS NULL
  LEFT JOIN studio_bots holder ON holder.id = CASE WHEN t.lead = 1 THEN lead_term.bot_id
    WHEN json_valid(executor.value) THEN json_extract(executor.value, '$.bot.id') END
  LEFT JOIN kv holder_switch ON holder_switch.key = '${HOLDER_SWITCH_PREFIX}' || t.id
  LEFT JOIN kv route_decline ON route_decline.key = '${ROUTE_DECLINE_KEY}' || t.id
  LEFT JOIN kv completion_archive ON completion_archive.key = '${TASK_COMPLETION_ARCHIVE_PREFIX}' || t.id`;

// Bot 持卡 step 5 (2026-12-11): a project's 可接卡 Bot 名单 rides along with it (store/workspace-bots.ts).
const WORKSPACE_SELECT = `SELECT w.*, allowed_bots.value AS allowed_bots FROM workspaces w
  LEFT JOIN kv allowed_bots ON allowed_bots.key = '${WORKSPACE_ALLOWED_BOTS_KEY}' || w.id`;

const SESSION_SELECT = `SELECT sessions.*, CASE WHEN json_valid(kv.value) THEN json_extract(kv.value, '$.botConversation') END AS bot_conversation,
    (SELECT value FROM kv WHERE key = '${COLLABORATION_NOTICE_PREFIX}' || sessions.id) AS collaboration_notice_at,
    lead.id AS lead_term_id, lead.generation AS lead_generation, lead.bot_id AS lead_bot_id, json_extract(lead.snapshot, '$.name') AS lead_name,
    EXISTS (SELECT 1 FROM kv switched, json_each(CASE WHEN json_valid(switched.value) THEN switched.value ELSE '{}' END, '$.retired') retired
      WHERE switched.key = '${HOLDER_SWITCH_PREFIX}' || sessions.task_id AND retired.value = sessions.id) AS holder_retired
  FROM sessions LEFT JOIN kv ON kv.key = '${MESSAGE_PURPOSE_PREFIX}' || sessions.id
  LEFT JOIN studio_bot_lead_sessions ON studio_bot_lead_sessions.session_id = sessions.id
  LEFT JOIN studio_bot_lead_terms lead ON lead.id = studio_bot_lead_sessions.term_id`;

/** A HostEvent before the store assigns its sequence number. */
export type HostEventInput = HostEvent extends infer E ? (E extends HostEvent ? Omit<E, "seq"> : never) : never;
/** A SessionItem before the store assigns its sequence number. */
export type SessionItemInput = SessionItem extends infer I ? (I extends SessionItem ? Omit<I, "seq"> : never) : never;

/**
 * The database was migrated by a newer AMO Studio than this one. Its message is for the person as it is: the shell
 * shows it in a dialog when the Host cannot start (host-link.ts).
 */
export class StoreTooNewError extends Error {
  constructor(readonly dbPath: string, readonly dbVersion: number, readonly knownVersion: number) {
    super(`这份数据（${dirname(dbPath)}）被更新版本的 AMO Studio 用过（数据库版本 ${dbVersion}，这个版本只认识到 ${knownVersion}）。请先把 Studio 更新到新版本再打开。`);
    this.name = "StoreTooNewError";
  }
}

export function newId(prefix: string): Id {
  return `${prefix}-${randomUUID()}`;
}

/**
 * SQLite-backed store (node:sqlite, works in Node 24 and Electron 44's Node). Single writer: only the Host opens it.
 * All methods are synchronous; callers emit HostEvents through `appendEvent` alongside each change they publish.
 */
export class Store extends DocumentStore {
  readonly db: DatabaseSync;

  constructor(readonly path: string, private readonly now: () => Date = () => new Date()) {
    super();
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;");
      this.migrate();
    } catch (err) {
      // Not left open: the file stays free for the newer Studio, and the Host can exit cleanly.
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.readStatements.clear();
    this.db.close();
  }

  // Task and session projections have several joins. Reuse only fixed SQL on this connection, always re-read rows.
  private readonly readStatements = new Map<string, StatementSync>();
  private fixedRead(sql: string): StatementSync {
    let statement = this.readStatements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.readStatements.set(sql, statement);
    }
    return statement;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  /** Runs `fn` in a transaction; nested calls join the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    return timeSync("SQLite transaction", () => this.outerTransaction(fn));
  }

  private outerTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      // SQLite can already have aborted the transaction on SQLITE_FULL or an I/O error. Keep the real error
      // and never let a provisional result or outbox row survive in the cache, even if rollback itself fails.
      try {
        if (this.db.isOpen && this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([err, rollbackError], "数据库写入和回滚均未完成，请核对磁盘空间和数据库状态。", { cause: err });
      } finally {
        this.cachedValues.clear();
        this.cachedChars = 0;
      }
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const row = this.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as Row | undefined;
    const current = Number(row?.v ?? 0);
    // A newer Studio already migrated this data (2026-10-28: one data dir on the machine, opened by the Studio run from
    // source and by the one the AMO platform installed, which may be older). Its tables are not what this code knows:
    // refuse rather than read or write them.
    if (current > MIGRATIONS.length) throw new StoreTooNewError(this.path, current, MIGRATIONS.length);
    MIGRATIONS.forEach((migration, index) => {
      const version = index + 1;
      if (version <= current) return;
      const sql = typeof migration === "string" ? migration : migration.sql;
      const fkOff = typeof migration !== "string" && migration.foreignKeysOff;
      // The pragma has no effect inside a transaction, so it is switched around it.
      if (fkOff) this.db.exec("PRAGMA foreign_keys = OFF");
      try {
        this.transaction(() => {
          this.db.exec(sql);
          if (fkOff) {
            const broken = this.db.prepare("PRAGMA foreign_key_check").all();
            if (broken.length) throw new Error(`migration ${version} broke ${broken.length} foreign keys`);
          }
          this.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(version, this.timestamp());
        });
      } finally {
        if (fkOff) this.db.exec("PRAGMA foreign_keys = ON");
      }
    });
  }

  schemaVersion(): number {
    const row = this.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as Row;
    return Number(row.v ?? 0);
  }

  // Workspaces

  addWorkspace(input: { path: string; name: string; builtin?: "common" }): Workspace {
    const ws: Workspace = { id: newId("ws"), name: input.name, path: input.path, ...(input.builtin ? { builtin: input.builtin } : {}), createdAt: this.timestamp() };
    this.db.prepare("INSERT INTO workspaces (id, name, path, builtin, created_at) VALUES (?, ?, ?, ?, ?)").run(ws.id, ws.name, ws.path, ws.builtin ?? null, ws.createdAt);
    return ws;
  }

  /** Marks the common space (only one workspace is it at a time). */
  setCommonWorkspace(id: Id): Workspace {
    this.transaction(() => {
      this.db.prepare("UPDATE workspaces SET builtin = NULL WHERE builtin = 'common' AND id <> ?").run(id);
      this.db.prepare("UPDATE workspaces SET builtin = 'common' WHERE id = ?").run(id);
    });
    return this.getWorkspace(id)!;
  }

  setWorkspacePath(id: Id, path: string): Workspace {
    this.db.prepare("UPDATE workspaces SET path = ? WHERE id = ?").run(path, id);
    return this.getWorkspace(id)!;
  }

  getWorkspace(id: Id): Workspace | undefined {
    const r = this.fixedRead(`${WORKSPACE_SELECT} WHERE w.id = ?`).get(id) as Row | undefined;
    return r && toWorkspace(r);
  }

  findWorkspaceByPath(path: string): Workspace | undefined {
    const r = this.fixedRead(`${WORKSPACE_SELECT} WHERE w.path = ?`).get(path) as Row | undefined;
    return r && toWorkspace(r);
  }

  listWorkspaces(): Workspace[] {
    return (this.fixedRead(`${WORKSPACE_SELECT} ORDER BY w.created_at, w.id`).all() as Row[]).map(toWorkspace);
  }

  /** 编辑项目: its name in Studio (the folder keeps its own) and its note. */
  updateWorkspace(id: Id, patch: { name?: string; description?: string }): Workspace {
    if (patch.name !== undefined) this.db.prepare("UPDATE workspaces SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.description !== undefined) this.db.prepare("UPDATE workspaces SET description = ? WHERE id = ?").run(patch.description || null, id);
    return this.getWorkspace(id)!;
  }

  setWorkspaceArchived(id: Id, archivedAt: string | null): Workspace {
    this.db.prepare("UPDATE workspaces SET archived_at = ? WHERE id = ?").run(archivedAt, id);
    return this.getWorkspace(id)!;
  }

  /** Only workspaces without tasks or sessions can be removed. */
  removeWorkspace(id: Id): void {
    const used = this.db.prepare("SELECT 1 FROM tasks WHERE workspace_id = ? UNION SELECT 1 FROM sessions WHERE workspace_id = ? LIMIT 1").get(id, id);
    if (used) throw new Error(`workspace ${id} is still used by tasks or sessions`);
    // Git Review comments belong to the project and go with it.
    this.db.prepare("DELETE FROM review_comments WHERE workspace_id = ?").run(id);
    // So do its file marks (S12-D).
    this.db.prepare("DELETE FROM file_marks WHERE workspace_id = ?").run(id);
    // And its 可接卡 Bot 名单 (store/workspace-bots.ts).
    this.deleteKv(WORKSPACE_ALLOWED_BOTS_KEY + id);
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  }

  // Tasks

  /** `id` and `remote`: 远程 step 2, this computer's copy of a paired device's task, under that task's own id. */
  createTask(input: { title: string; workspaceId: Id; topicId?: Id | null; managerTaskId?: Id | null; column?: TaskColumn; lead?: boolean; leadMode?: Task["leadMode"]; routingGroupId?: Id | null; id?: Id; remote?: TaskRemote; firstMessage?: string; firstMessageAttachments?: Id[]; description?: string }): Task {
    const at = this.timestamp();
    const firstMessage = input.firstMessage?.trim() || "";
    const firstMessageAttachments = input.firstMessageAttachments ?? [];
    const description = input.description?.trim() || "";
    const leadMode = input.lead ? input.leadMode : undefined;
    const routingGroupId = typeof input.routingGroupId === "string" && input.routingGroupId.trim() ? input.routingGroupId.trim() : undefined;
    const task: Task = { id: input.id ?? newId("task"), title: input.title, workspaceId: input.workspaceId, topicId: input.topicId ?? null, managerTaskId: input.managerTaskId ?? null, column: input.column ?? "todo", ...(firstMessage ? { firstMessage } : {}), ...(firstMessageAttachments.length ? { firstMessageAttachments } : {}), ...(description ? { description } : {}), ...(input.lead ? { lead: true } : {}), ...(leadMode ? { leadMode } : {}), ...(routingGroupId ? { routingGroupId } : {}), ...(input.remote ? { remote: input.remote } : {}), createdAt: at, updatedAt: at, archivedAt: null };
    task.reviewEnteredAt = task.column === "review" ? at : null;
    this.db
      .prepare("INSERT INTO tasks (id, title, workspace_id, topic_id, manager_task_id, column_name, lead, lead_mode, remote, first_message, first_message_attachments, description, created_at, updated_at, archived_at, review_entered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)")
      .run(task.id, task.title, task.workspaceId, task.topicId, task.managerTaskId ?? null, task.column, input.lead ? 1 : 0, leadMode ?? null, input.remote ? JSON.stringify(input.remote) : null, firstMessage || null, firstMessageAttachments.length ? JSON.stringify(firstMessageAttachments) : null, description || null, at, at, task.reviewEnteredAt);
    rememberInitialMode(this, task);
    if (routingGroupId) this.setKv(`task.routing-group:${task.id}`, routingGroupId);
    return task;
  }

  /** Tasks from the old cross-workspace area that still have no workspace (resolved at Host start-up). */
  listTasksWithoutWorkspace(): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE workspace_id IS NULL ORDER BY created_at, id").all() as Row[]).map(toTask);
  }

  getTask(id: Id): Task | undefined {
    const r = this.fixedRead(`${TASK_SELECT} WHERE t.id = ?`).get(id) as Row | undefined;
    if (!r) return undefined;
    const task = toTask(r);
    const rg = this.getKv(`task.routing-group:${id}`)?.value;
    return rg ? { ...task, routingGroupId: rg } : task;
  }

  listTasks(): Task[] {
    const rows = (this.fixedRead(`${TASK_SELECT} ORDER BY t.created_at, t.id`).all() as Row[]).map(toTask);
    const kvRows = this.listKv("task.routing-group:");
    if (!kvRows.length) return rows;
    const map = new Map<string, string>();
    for (const k of kvRows) if (k.value) map.set(k.key.slice("task.routing-group:".length), k.value);
    return rows.map((t) => { const rg = map.get(t.id); return rg ? { ...t, routingGroupId: rg } : t; });
  }

  /** `description`, `firstMessage`, `firstMessageAttachments`: empty removes it. */
  updateTask(id: Id, patch: Partial<Pick<Task, "title" | "column" | "workspaceId" | "topicId" | "managerTaskId" | "archivedAt" | "completionArchived" | "description" | "firstMessage" | "firstMessageAttachments" | "lead" | "leadMode" | "routingGroupId" | "relayAuto" | "remote">>): Task {
    const task = this.getTask(id);
    if (!task) throw new Error(`task ${id} not found`);
    const { description: _old, firstMessage: _oldFirst, firstMessageAttachments: _oldImages, lead: _wasLead, leadMode: oldLeadMode, routingGroupId: oldRoutingGroupId, relayAuto: _wasAuto, remote: _wasRemote, ...rest } = task;
    const description = patch.description !== undefined ? patch.description.trim() : (task.description ?? "");
    const firstMessage = patch.firstMessage !== undefined ? patch.firstMessage.trim() : (task.firstMessage ?? "");
    const firstMessageAttachments = patch.firstMessageAttachments ?? task.firstMessageAttachments ?? [];
    const lead = patch.lead !== undefined ? patch.lead : !!task.lead;
    const relayAuto = patch.relayAuto !== undefined ? patch.relayAuto : !!task.relayAuto;
    const remote = patch.remote !== undefined ? patch.remote : task.remote;
    const routingGroupId = patch.routingGroupId !== undefined ? (typeof patch.routingGroupId === "string" && patch.routingGroupId.trim() ? patch.routingGroupId.trim() : undefined) : oldRoutingGroupId;
    const { description: _d, firstMessage: _f, firstMessageAttachments: _fa, lead: _l, leadMode = oldLeadMode, routingGroupId: _rg, relayAuto: _r, remote: _m, ...plain } = patch;
    const next: Task = { ...rest, ...plain, ...(description ? { description } : {}), ...(firstMessage ? { firstMessage } : {}), ...(firstMessageAttachments.length ? { firstMessageAttachments } : {}), ...(lead ? { lead: true } : {}), ...(lead && leadMode ? { leadMode } : {}), ...(routingGroupId ? { routingGroupId } : {}), ...(relayAuto ? { relayAuto: true } : {}), ...(remote ? { remote } : {}), updatedAt: this.timestamp() };
    if (!next.archivedAt) delete next.completionArchived;
    // Even two transitions within a millisecond must identify different review rounds.
    next.reviewEnteredAt = next.column === "review" && task.column !== "review"
      ? new Date(Math.max(Date.parse(next.updatedAt), task.reviewEnteredAt ? Date.parse(task.reviewEnteredAt) + 1 : 0)).toISOString()
      : (task.reviewEnteredAt ?? null);
    this.db
      .prepare("UPDATE tasks SET title = ?, column_name = ?, workspace_id = ?, topic_id = ?, manager_task_id = ?, archived_at = ?, description = ?, first_message = ?, first_message_attachments = ?, lead = ?, lead_mode = ?, relay_auto = ?, remote = ?, updated_at = ?, review_entered_at = ? WHERE id = ?")
      .run(next.title, next.column, next.workspaceId || null, next.topicId, next.managerTaskId ?? null, next.archivedAt, description || null, firstMessage || null, firstMessageAttachments.length ? JSON.stringify(firstMessageAttachments) : null, lead ? 1 : 0, next.leadMode ?? null, relayAuto ? 1 : 0, remote ? JSON.stringify(remote) : null, next.updatedAt, next.reviewEnteredAt, id);
    if (patch.completionArchived && next.archivedAt) this.setKv(TASK_COMPLETION_ARCHIVE_PREFIX + id, next.archivedAt);
    if (patch.archivedAt === null && task.completionArchived) this.deleteKv(TASK_COMPLETION_ARCHIVE_PREFIX + id);
    if ((next.managerTaskId ?? null) !== (task.managerTaskId ?? null) || next.workspaceId !== task.workspaceId || (next.lead && !task.lead)) setTaskExecutionNetworkAccess(this, id, null);
    if ((next.managerTaskId ?? null) !== (task.managerTaskId ?? null) || next.workspaceId !== task.workspaceId || !!next.lead !== !!task.lead || !!task.archivedAt !== !!next.archivedAt || next.column === "done" && task.column !== "done" && !task.managerTaskId && !task.lead && this.getKv("execution.task:" + id)) {
      // Moving a whole branch away and back must not revive its descendants' authorizations.
      this.setKv("execution.epoch:" + id, newId("assignment"));
    }
    if (patch.routingGroupId !== undefined) {
      if (routingGroupId) this.setKv(`task.routing-group:${id}`, routingGroupId);
      else this.deleteKv(`task.routing-group:${id}`);
    }
    // The projected holder model depends on the role and is omitted for archived and remote cards.
    if (task.holderBot && (next.lead !== task.lead || next.archivedAt !== task.archivedAt || next.remote !== task.remote)) return this.getTask(id)!;
    return next;
  }

  // Topics

  createTopic(input: { title: string; workspaceIds?: Id[] }): Topic {
    const at = this.timestamp();
    const topic: Topic = { id: newId("tp"), title: input.title, workspaceIds: input.workspaceIds ?? [], createdAt: at, updatedAt: at, archivedAt: null };
    this.db
      .prepare("INSERT INTO topics (id, title, workspace_ids, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)")
      .run(topic.id, topic.title, JSON.stringify(topic.workspaceIds), at, at);
    return topic;
  }

  getTopic(id: Id): Topic | undefined {
    const r = this.fixedRead("SELECT * FROM topics WHERE id = ?").get(id) as Row | undefined;
    return r && toTopic(r);
  }

  listTopics(): Topic[] {
    return (this.db.prepare("SELECT * FROM topics ORDER BY created_at, id").all() as Row[]).map(toTopic);
  }

  updateTopic(id: Id, patch: Partial<Pick<Topic, "title" | "workspaceIds" | "archivedAt" | "description">>): Topic {
    const topic = this.getTopic(id);
    if (!topic) throw new Error(`topic ${id} not found`);
    const next: Topic = { ...topic, ...patch, updatedAt: this.timestamp() };
    if (!next.description) delete next.description;
    this.db
      .prepare("UPDATE topics SET title = ?, workspace_ids = ?, archived_at = ?, description = ?, updated_at = ? WHERE id = ?")
      .run(next.title, JSON.stringify(next.workspaceIds), next.archivedAt, next.description ?? null, next.updatedAt, id);
    return next;
  }

  // Sessions

  createSession(input: Omit<Session, "id" | "createdAt" | "updatedAt" | "archivedAt" | "options"> & { id?: Id; options?: SessionOptions }): Session {
    const at = this.timestamp();
    const s: Session = { ...input, options: input.options ?? {}, id: input.id ?? newId("s"), createdAt: at, updatedAt: at, archivedAt: null, endedAt: null };
    this.db
      .prepare(
        `INSERT INTO sessions (id, task_id, topic_id, parent_id, kind, runtime, profile_id, workspace_id, cwd, title, status, writer, runtime_ref, options, goal, created_at, updated_at, archived_at, started_by, report_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(s.id, s.taskId, s.topicId, s.parentId, s.kind, s.runtime, s.profileId, s.workspaceId, s.cwd ?? null, s.title, s.status, s.writer, s.runtimeRef, JSON.stringify(s.options), s.goal === undefined ? null : JSON.stringify(s.goal), at, at, s.startedBy ?? null, s.reportTo ?? null);
    return input.id ? this.getSession(s.id)! : s;
  }

  getSession(id: Id): Session | undefined {
    const r = this.fixedRead(`${SESSION_SELECT} WHERE sessions.id = ?`).get(id) as Row | undefined;
    return r && toSession(r);
  }

  findSessionByRuntimeRef(runtime: Session["runtime"], runtimeRef: string): Session | undefined {
    const r = this.fixedRead(`${SESSION_SELECT} WHERE sessions.runtime = ? AND sessions.runtime_ref = ?`).get(runtime, runtimeRef) as Row | undefined;
    return r && toSession(r);
  }

  /** Read the sessions of a page of work cards without a database round trip for each card. */
  sessionsForTasks(ids: readonly Id[]): Session[] {
    if (!ids.length) return [];
    const rows = this.fixedRead(`${SESSION_SELECT} WHERE sessions.task_id IN (SELECT value FROM json_each(?)) AND sessions.archived_at IS NULL ORDER BY sessions.updated_at DESC, sessions.id`).all(JSON.stringify(ids)) as Row[];
    return rows.map(toSession);
  }

  /** All sessions, or one owner's (a task's or a topic's). */
  listSessions(filter: { taskId?: Id; topicId?: Id } = {}): Session[] {
    const rows = filter.taskId
      ? this.fixedRead(`${SESSION_SELECT} WHERE sessions.task_id = ? ORDER BY sessions.created_at, sessions.id`).all(filter.taskId)
      : filter.topicId
        ? this.fixedRead(`${SESSION_SELECT} WHERE sessions.topic_id = ? ORDER BY sessions.created_at, sessions.id`).all(filter.topicId)
        : this.fixedRead(`${SESSION_SELECT} ORDER BY sessions.created_at, sessions.id`).all();
    return (rows as Row[]).map(toSession);
  }

  /** The sessions sharing this session's owner. */
  private ownerSessions(s: Session): Session[] {
    return s.taskId ? this.listSessions({ taskId: s.taskId }) : this.listSessions({ topicId: s.topicId! });
  }

  /**
   * Moves whole session trees to a topic. Only for resolving tasks from the old cross-workspace area at start-up;
   * otherwise a session's owner never changes.
   */
  moveSessionTreeToTopic(rootId: Id, topicId: Id): void {
    const root = this.getSession(rootId);
    if (!root) throw new Error(`session ${rootId} not found`);
    for (const id of collectSubtreeIds(this.ownerSessions(root), rootId)) {
      this.db.prepare("UPDATE sessions SET task_id = NULL, topic_id = ? WHERE id = ?").run(topicId, id);
    }
  }

  /** `wake: null` (or one with neither part) clears it; `pendingHandoff: null` clears a queued handoff. */
  updateSession(id: Id, patch: Partial<Pick<Session, "title" | "status" | "writer" | "runtime" | "runtimeRef" | "profileId" | "options" | "workspaceId" | "cwd" | "wake" | "goal" | "pendingHandoff">>): Session {
    const s = this.getSession(id);
    if (!s) throw new Error(`session ${id} not found`);
    const at = this.timestamp();
    // A turn ended: the status became an ended one (Session.endedAt). Nothing else moves it.
    const ended = patch.status !== undefined && patch.status !== s.status && ENDED_STATUSES.includes(patch.status);
    const { wake: _old, goal: _oldGoal, pendingHandoff: _oldHandoff, ...rest } = { ...s, ...patch, updatedAt: at, ...(ended ? { endedAt: at } : {}) };
    const wake = patch.wake === undefined ? s.wake : patch.wake;
    const goal = patch.goal === undefined ? s.goal : patch.goal;
    const pendingHandoff = patch.pendingHandoff === undefined ? s.pendingHandoff : patch.pendingHandoff;
    const next: Session = { ...rest, ...(wake && (wake.loop || wake.limit) ? { wake } : {}), ...(goal === undefined ? {} : { goal }), ...(pendingHandoff ? { pendingHandoff } : {}) };
    if (ended) delete next.previousAttentionAt;
    const attention = ended ? ", previous_attention_at = CASE WHEN reply_reported THEN previous_attention_at ELSE ended_at END, reply_reported = 0" : "";
    this.db
      .prepare(`UPDATE sessions SET title = ?, status = ?, writer = ?, runtime = ?, runtime_ref = ?, profile_id = ?, options = ?, workspace_id = ?, cwd = ?, wake = ?, goal = ?, pending_handoff = ?, updated_at = ?, ended_at = ?${attention} WHERE id = ?`)
      .run(next.title, next.status, next.writer, next.runtime, next.runtimeRef, next.profileId, JSON.stringify(next.options), next.workspaceId, next.cwd ?? null, next.wake ? JSON.stringify(next.wake) : null, next.goal === undefined ? null : JSON.stringify(next.goal), next.pendingHandoff ? JSON.stringify(next.pendingHandoff) : null, next.updatedAt, next.endedAt ?? null, id);
    return next;
  }

  /** Record the caller and its opt-in return address atomically before the first work message. */
  setSessionStartedBy(id: Id, by: Id, report = false): Session {
    if (report) this.db.prepare("UPDATE sessions SET started_by = ?, report_to = ? WHERE id = ?").run(by, by, id);
    else this.db.prepare("UPDATE sessions SET started_by = ? WHERE id = ?").run(by, id);
    const s = this.getSession(id);
    if (!s) throw new Error(`session ${id} not found`);
    return s;
  }

  /** session_start with report: the session this one's turns are reported to. Only this column is written. */
  setSessionReportTo(id: Id, to: Id): Session {
    this.db.prepare("UPDATE sessions SET report_to = ? WHERE id = ?").run(to, id);
    const s = this.getSession(id);
    if (!s) throw new Error(`session ${id} not found`);
    return s;
  }

  /**
   * 远程 step 2: this computer's copy of a session of a paired device, written as it came (new or replacing the copy);
   * its parent must be here already.
   */
  putRemoteSession(s: Session): Session {
    this.db
      .prepare(
        `INSERT INTO sessions (id, task_id, topic_id, parent_id, kind, runtime, profile_id, workspace_id, title, status, writer, runtime_ref, options, wake, goal, started_by, report_to, created_at, updated_at, archived_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, status = excluded.status, writer = excluded.writer, runtime_ref = excluded.runtime_ref, profile_id = excluded.profile_id,
           options = excluded.options, wake = excluded.wake, goal = excluded.goal, started_by = excluded.started_by, report_to = excluded.report_to, updated_at = excluded.updated_at, archived_at = excluded.archived_at, ended_at = excluded.ended_at`,
      )
      // A's Host from before endedAt: an ended session's updatedAt stands in, as Focus read it before.
      .run(s.id, s.taskId, s.topicId, s.parentId, s.kind, s.runtime, s.profileId, s.workspaceId, s.title, s.status, s.writer, s.runtimeRef, JSON.stringify(s.options ?? {}), s.wake ? JSON.stringify(s.wake) : null, s.goal === undefined ? null : JSON.stringify(s.goal), s.startedBy ?? null, s.reportTo ?? null, s.createdAt, s.updatedAt, s.archivedAt, s.endedAt !== undefined ? s.endedAt : ENDED_STATUSES.includes(s.status) ? s.updatedAt : null);
    return this.getSession(s.id)!;
  }

  /** 远程 step 2: an item of a copied session as it came, under its own seq (new, or replacing the copy of it). */
  putRemoteItem(item: SessionItem): { item: SessionItem; added: boolean } {
    const had = !!this.db.prepare("SELECT 1 FROM items WHERE id = ?").get(item.id);
    const { seq, ...body } = item;
    if (had) this.db.prepare("UPDATE items SET body = ? WHERE id = ?").run(JSON.stringify(body), item.id);
    else this.db.prepare("INSERT INTO items (session_id, seq, id, type, created_at, body) VALUES (?, ?, ?, ?, ?, ?)").run(item.sessionId, seq, item.id, item.type, item.createdAt, JSON.stringify(body));
    return { item: this.getItem(item.id)!, added: !had };
  }

  /** The highest seq of a session's items (0 when it has none). */
  lastItemSeq(sessionId: Id): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM items WHERE session_id = ?").get(sessionId) as Row;
    return Number(row.m);
  }

  /** Archives the session with all its forks and subagents. Returns the sessions that changed. */
  archiveSubtree(rootId: Id): Session[] {
    return this.transaction(() => {
      const root = this.getSession(rootId);
      if (!root) throw new Error(`session ${rootId} not found`);
      const ids = collectSubtreeIds(this.ownerSessions(root), rootId);
      const at = this.timestamp();
      const changed: Session[] = [];
      for (const id of ids) {
        const s = this.getSession(id)!;
        if (s.archivedAt) continue;
        this.db.prepare("UPDATE sessions SET archived_at = ?, writer = 'archived', updated_at = ? WHERE id = ?").run(at, at, id);
        changed.push({ ...s, archivedAt: at, writer: "archived", updatedAt: at });
      }
      return changed;
    });
  }

  /** Restores the session with all its forks and subagents to workbench writing. */
  unarchiveSubtree(rootId: Id): Session[] {
    return this.transaction(() => {
      const root = this.getSession(rootId);
      if (!root) throw new Error(`session ${rootId} not found`);
      return this.restoreSessions(collectSubtreeIds(this.ownerSessions(root), rootId));
    });
  }

  /** A role change must not reopen branches archived before the handoff. */
  restoreSessions(ids: Iterable<Id>): Session[] {
    const at = this.timestamp();
    const changed: Session[] = [];
    for (const id of ids) {
      const s = this.getSession(id)!;
      if (!s.archivedAt) continue;
      this.db.prepare("UPDATE sessions SET archived_at = NULL, writer = 'workbench', updated_at = ? WHERE id = ?").run(at, id);
      changed.push({ ...s, archivedAt: null, writer: "workbench", updatedAt: at });
    }
    return changed;
  }

  // Permanent deletion (数据管理, 2026-10-14)

  /** A receipt belongs to its originating conversation. Avoid loading tool logs or screenshots for a purge preview. */
  chatReceipts(sessionIds:readonly Id[],taskIds:readonly Id[],workspaceIds:readonly Id[],groupId?:Id) {
    if (!sessionIds.length && !taskIds.length && !workspaceIds.length && !groupId) return [];
    const query=this.db.prepare(`SELECT key,json_extract(value,'$.imageId') AS imageId FROM kv
      WHERE key>=? AND key<? AND (json_extract(value,'$.origin.id')=? OR
        json_extract(value,'$.origin.sessionId') IN (SELECT value FROM json_each(?)) OR
        json_extract(value,'$.jobId') IN (SELECT value FROM json_each(?)) OR
        json_extract(value,'$.workspaceId') IN (SELECT value FROM json_each(?)))`);
    return [BOT_OPERATION_PREFIX,CHAT_COMMIT_PREFIX].flatMap(p=>query.all(p,p+"\uffff",groupId??null,
      JSON.stringify(sessionIds),JSON.stringify(taskIds),JSON.stringify(workspaceIds)));
  }

  /** Messages of the deleted sessions and attachment ids from those messages, local receipts and deleted filed tasks. */
  countItems(sessionIds: readonly Id[], taskIds: readonly Id[] = [], workspaceIds: readonly Id[] = []): { items: number; attachmentIds: string[] } {
    let items = 0;
    const attachments = new Set<string>();
    for (const {imageId} of this.chatReceipts(sessionIds,taskIds,workspaceIds))
      if (typeof imageId==="string") attachments.add(imageId);
    for (const id of workspaceIds) {
      const visual = this.getKv("visual.project:" + id)?.value;
      if (visual) for (const match of visual.matchAll(ATTACHMENT_ID)) attachments.add(match[0]);
    }
    for (const id of taskIds) {
      for (const attachment of this.getTask(id)?.firstMessageAttachments ?? []) attachments.add(attachment);
      const checks = this.getKv("bot.checks:" + id)?.value;
      if (checks) for (const match of checks.matchAll(ATTACHMENT_ID)) attachments.add(match[0]);
      const visual = this.getKv("visual.task:" + id)?.value;
      if (visual) for (const match of visual.matchAll(ATTACHMENT_ID)) attachments.add(match[0]);
      const outcomes = this.getKv("outcomes:" + id)?.value;
      if (outcomes) for (const match of outcomes.matchAll(ATTACHMENT_ID)) attachments.add(match[0]);
    }
    const messages = this.db.prepare("SELECT CASE WHEN instr(body, 'att-') THEN body END AS body FROM items WHERE session_id = ?");
    for (const id of sessionIds) {
      for (const r of messages.iterate(id)) {
        items++;
        if (r.body) for (const m of str(r.body).matchAll(ATTACHMENT_ID)) attachments.add(m[0]);
      }
    }
    return { items, attachmentIds: [...attachments] };
  }

  /**
   * Deletes sessions, tasks, topics and workspaces for good, with everything that belongs only to them: items,
   * annotations, decisions, task notes, checklists, mail to them, scheduler proposals about them, their topics'
   * canvases, their cards and dependencies on other canvases, and the events that carried them. Mail they sent to
   * others stays with the recipient; todos keep their text and lose the link. One transaction: all or nothing.
   */
  purge(ids: { sessionIds: readonly Id[]; taskIds: readonly Id[]; topicIds: readonly Id[]; workspaceIds: readonly Id[] }): void {
    const sessions = new Set(ids.sessionIds);
    const tasks = new Set(ids.taskIds);
    const topics = new Set(ids.topicIds);
    const each = (list: Iterable<Id>, sql: string) => {
      const stmt = this.db.prepare(sql);
      for (const id of list) stmt.run(id);
    };
    this.transaction(() => {
      // Even archived children retain their explicit owner. Every deletion path (including remote copies) must
      // reject a dangling manager before removing any records, rather than rely on a foreign-key error midway.
      const retained = this.listTasks().find((task) => !tasks.has(task.id) && task.managerTaskId && tasks.has(task.managerTaskId));
      if (retained) throw new Error(`任务「${retained.title || retained.id}」仍归要删除的主控管理，请先转交或解除归属（含已归档任务）`);
      // Operation details can include screenshots and source excerpts. Keep them no longer than their chat.
      for (const {key} of this.chatReceipts(ids.sessionIds,ids.taskIds,ids.workspaceIds)) this.deleteKv(String(key));
      each(sessions, "DELETE FROM items WHERE session_id = ?");
      each(sessions, "DELETE FROM annotations WHERE session_id = ?");
      each(sessions, "DELETE FROM decisions WHERE session_id = ?");
      each(tasks, "DELETE FROM decisions WHERE task_id = ?");
      each(sessions, "DELETE FROM mail WHERE to_session = ?");
      each(tasks, "DELETE FROM mail WHERE to_task = ?");
      each(topics, "DELETE FROM mail WHERE to_topic = ?");
      each(tasks, "DELETE FROM task_notes WHERE task_id = ?");
      each(tasks, "DELETE FROM checklist_items WHERE task_id = ?");
      for (const p of this.listProposals()) if ((p.taskId && tasks.has(p.taskId)) || (p.sessionId && sessions.has(p.sessionId))) this.db.prepare("DELETE FROM proposals WHERE id = ?").run(p.id);
      for (const t of this.listTodos()) if (t.taskId && tasks.has(t.taskId)) this.putTodo({ ...t, taskId: null });
      // Forks point at their parents: one statement per owner set is checked at its end, so order does not matter.
      if (sessions.size) this.db.prepare(`DELETE FROM sessions WHERE id IN (${[...sessions].map(() => "?").join(", ")})`).run(...sessions);
      // A whole management subtree may go together, independent of parent/child insertion order.
      purgeTaskOrders(this, tasks);
      if (tasks.size) this.db.prepare(`DELETE FROM tasks WHERE id IN (${[...tasks].map(() => "?").join(", ")})`).run(...tasks);
      each(topics, "DELETE FROM canvas_docs WHERE id = ?");
      each(topics, "DELETE FROM canvas_callouts WHERE topic_id = ?");
      each(topics, "DELETE FROM topic_docs WHERE topic_id = ?");
      // 书签 of a deleted topic stay, under 未归专题 (the body carries the topic too).
      for (const m of this.listFileMarks()) if (m.topicId && topics.has(m.topicId)) this.putFileMark({ ...m, topicId: null });
      for (const m of this.listChatMarks()) if (m.topicId && topics.has(m.topicId)) this.putChatMark({ ...m, topicId: null });
      // Cards and dependencies of the deleted tasks on the canvases that stay.
      for (const r of this.db.prepare("SELECT body FROM canvas_docs").all() as Row[]) {
        const doc = JSON.parse(str(r.body)) as CanvasDoc;
        const nodes = doc.nodes.filter((n) => (n.kind !== "task" && n.kind !== "ref") || !tasks.has(n.taskId));
        const edges = doc.edges.filter((e) => !tasks.has(e.from) && !tasks.has(e.to));
        if (nodes.length === doc.nodes.length && edges.length === doc.edges.length) continue;
        this.putCanvas(pruneLinks({
          ...doc,
          version: doc.version + 1,
          nodes,
          edges,
          updatedAt: this.timestamp(),
        }));
      }
      each(topics, "DELETE FROM topics WHERE id = ?");
      for (const id of ids.workspaceIds) this.removeWorkspace(id);
      // Their kv keys (kv-keys.ts; 2026-11-04: until then they stayed for good), a session's MCP token's too.
      for (const id of sessions) {
        const token = this.getKv(MCP_SESSION_PREFIX + id)?.value;
        if (token) this.deleteKv(MCP_TOKEN_PREFIX + token);
      }
      const dropKv = (scope: "session" | "task" | "workspace", list: Iterable<Id>) => {
        const prefixes = kvPrefixes(scope);
        for (const id of list) for (const p of prefixes) this.deleteKv(p + id);
      };
      dropKv("session", sessions);
      dropKv("task", tasks);
      dropKv("workspace", ids.workspaceIds);
      // The event log is only for catching up after a reconnect; events about what is gone would bring it back.
      const gone = [...sessions, ...tasks, ...topics];
      for (let i = 0; i < gone.length; i += 50) {
        const chunk = gone.slice(i, i + 50);
        this.db.prepare(`DELETE FROM events WHERE ${chunk.map(() => "instr(payload, ?) > 0").join(" OR ")}`).run(...chunk);
      }
    });
  }

  /** One pass regardless of image count. Only the Host writes; remember rows added or replaced between
   * pages on its connection. The final checks and unlink must run without yielding to another writer. */
  *unreferencedAttachments(ids: readonly string[], pendingKey: string, cooperative: boolean): Generator<void, Set<string>> {
    const unused = new Set(ids.filter(id => id.length === 40 && id.match(ATTACHMENT_ID)));
    const check = (rows: Iterable<Row>) => {
      for (const row of rows) if (row.body) for (const m of str(row.body).matchAll(ATTACHMENT_ID)) unused.delete(m[0]);
    };
    if (!unused.size) return unused;
    try {
      if (cooperative) this.db.exec(`
        CREATE TEMP TABLE purge_changed_items (n INTEGER);
        CREATE TEMP TRIGGER purge_insert AFTER INSERT ON main.items BEGIN INSERT INTO purge_changed_items VALUES (NEW.rowid); END;
        CREATE TEMP TRIGGER purge_update AFTER UPDATE OF body ON main.items BEGIN INSERT INTO purge_changed_items VALUES (NEW.rowid); END;
      `);
      const last = Number(this.db.prepare("SELECT max(rowid) AS n FROM items").get()?.n ?? 0);
      const page = this.db.prepare("SELECT rowid AS n, CASE WHEN instr(body, 'att-') THEN body END AS body FROM items WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 500");
      let cursor = Number.MIN_SAFE_INTEGER;
      while (unused.size && cursor < last) {
        const rows = page.all(cursor, last);
        if (!rows.length) break;
        check(rows);
        cursor = Number(rows.at(-1)!.n);
        if (cooperative && cursor < last && unused.size) yield;
      }
      if (cooperative) check(this.db.prepare("SELECT body FROM items WHERE rowid IN (SELECT n FROM purge_changed_items)").iterate());
      check(this.db.prepare("SELECT first_message_attachments AS body FROM tasks WHERE first_message_attachments IS NOT NULL").iterate());
      check(this.db.prepare("SELECT value AS body FROM kv WHERE key <> ? AND instr(value, 'att-')").iterate(pendingKey));
      return unused;
    } finally {
      if (cooperative && this.db.isOpen) this.db.exec("DROP TRIGGER IF EXISTS temp.purge_insert; DROP TRIGGER IF EXISTS temp.purge_update; DROP TABLE IF EXISTS temp.purge_changed_items");
    }
  }

  // Items

  /** Appends an item with the next seq for its session. */
  appendItem(input: SessionItemInput): SessionItem {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM items WHERE session_id = ?").get(input.sessionId) as Row;
      const item = { ...input, seq: Number(row.m) + 1 } as SessionItem;
      const { seq: _seq, ...body } = item;
      this.db
        .prepare("INSERT INTO items (session_id, seq, id, type, created_at, body) VALUES (?, ?, ?, ?, ?, ?)")
        .run(item.sessionId, item.seq, item.id, item.type, item.createdAt, JSON.stringify(body));
      if (item.type === "user" && !item.delivery) this.recordInputRouting(item);
      if (item.type === "user" || (item.type === "agent" && !item.streaming)) enqueueItem(this.db, item);
      return item;
    });
  }

  getItem(id: Id): SessionItem | undefined {
    const r = this.fixedRead("SELECT * FROM items WHERE id = ?").get(id) as Row | undefined;
    return r && toItem(r);
  }

  *outcomeItems(sessionId: Id): Iterable<SessionItem> {
    // Separate branches let SQLite seek both partial indexes without scanning tool output.
    const rows = this.db.prepare(`SELECT seq, body FROM items WHERE session_id = ? AND type = 'agent' AND (instr(body, '](') OR instr(body, char(96)))
      UNION ALL SELECT seq, body FROM items WHERE session_id = ? AND type = 'tool' AND instr(body, '"files"')
      ORDER BY seq`);
    for (const row of rows.iterate(sessionId, sessionId)) yield toItem(row);
  }

  /** Replaces an item's body in place; id, session, seq and type stay fixed. */
  replaceItem(item: SessionItem): SessionItem {
    const current = this.getItem(item.id);
    if (!current) throw new Error(`item ${item.id} not found`);
    if (current.sessionId !== item.sessionId || current.type !== item.type) throw new Error(`item ${item.id} cannot change session or type`);
    const next = { ...item, seq: current.seq } as SessionItem;
    // The result can arrive after an intervening progress message. Preserve the actual ordering across a restart.
    if (next.type === "tool" && next.status !== "running" && current.type === "tool" && current.status === "running") {
      next.completedAfterSeq = this.lastItemSeq(item.sessionId);
    }
    const { seq: _seq, ...body } = next;
    const replace = () => this.db.prepare("UPDATE items SET body = ? WHERE id = ?").run(JSON.stringify(body), item.id);
    if (next.type === "user" || (next.type === "agent" && (!next.streaming || (current.type === "agent" && !current.streaming)))) {
      this.transaction(() => {
        replace();
        if (next.type === "user" && current.type === "user" && current.delivery && !next.delivery) this.recordInputRouting(next);
        enqueueItem(this.db, next);
      });
    } else replace();
    return next;
  }

  listItems(sessionId: Id, afterSeq = 0): SessionItem[] {
    return timeSync("SQLite history", () => (this.db.prepare("SELECT * FROM items WHERE session_id = ? AND seq > ? ORDER BY seq").all(sessionId, afterSeq) as Row[]).map(toItem));
  }

  /** A progress message may arrive while a tool is running. Avoid loading large command outputs to check the order. */
  pendingOrLaterTool(sessionId: Id, turnId: Id, turnSeq: number, answerSeq: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND seq > ? AND type = 'tool'
      AND json_extract(body, '$.raw.turnId') = ? AND (seq > ? OR json_extract(body, '$.status') = 'running'
      OR json_extract(body, '$.completedAfterSeq') >= ?) LIMIT 1`).get(sessionId, turnSeq, turnId, answerSeq, answerSeq);
  }

  /** History can be large. Reuse the stored UTF-8 JSON for HTTP reads and add the sequence from its column. */
  listItemsJson(sessionId: Id, afterSeq: number): Buffer {
    const rows = timeSync("SQLite history", () => this.db.prepare("SELECT seq, CAST(body AS BLOB) AS body FROM items WHERE session_id = ? AND seq > ? ORDER BY seq")
      .all(sessionId, afterSeq) as Array<{ seq: number; body: Uint8Array }>);
    if (!rows.length) return Buffer.from("[]");

    const chunks: Uint8Array[] = [Buffer.from("[")];
    const comma = Buffer.from(",");
    for (const [index, { seq, body }] of rows.entries()) {
      if (index) chunks.push(comma);
      // Item writers store a JSON object without seq. Keep decoding available for differently formatted older rows.
      if (body[0] === 0x7b && body[1] === 0x22 && body[body.length - 1] === 0x7d) {
        chunks.push(body.subarray(0, -1), Buffer.from(`,"seq":${seq}}`));
      } else {
        chunks.push(Buffer.from(JSON.stringify(toItem({ seq, body: Buffer.from(body).toString("utf8") }))));
      }
    }
    chunks.push(Buffer.from("]"));
    return Buffer.concat(chunks);
  }

  /** Queue order (seq) differs from delivery order when the person sends a later item first.
   * Record the choice only on delivery, in the same transaction as the input, for all runtimes. */
  private recordInputRouting(item: Extract<SessionItem, { type: "user" }>): void {
    if (item.queueCancelled || item.delegationReport?.readInTurn || item.progressDelivery === "with-answer") return;
    // A held message can have an older seq than the preceding turn. Use delivery order for automatic delegation.
    if (item.fromPerson && !item.delegationReport && !item.communication && !item.asyncAnswer && (!item.messagePurpose || item.messagePurpose === "work")) {
      this.setKv(PERSONAL_INPUT_PREFIX + item.sessionId, JSON.stringify({ id: item.id, seq: this.lastItemSeq(item.sessionId) }));
    } else this.deleteKv(PERSONAL_INPUT_PREFIX + item.sessionId);
    const id = item.raw?.method === "user/inbox" && !item.fromPerson ? undefined : sessionRoutingMention(item.text)?.id;
    if (id) this.setKv(SESSION_ROUTING_PREFIX + item.sessionId, id);
    else this.deleteKv(SESSION_ROUTING_PREFIX + item.sessionId);
  }

  hasWorkInput(sessionId: Id): boolean {
    return !!this.db.prepare("SELECT 1 FROM items WHERE session_id = ? AND type = 'user' AND COALESCE(json_extract(body, '$.messagePurpose'), 'work') IN ('work', 'reopen') AND json_extract(body, '$.delivery') IS NULL LIMIT 1").get(sessionId);
  }

  /** A report or inquiry can follow the work in the same session. Keep failed and interrupted work visible. */
  latestWorkTurn(sessionId: Id): Extract<SessionItem, { type: "turn" }> | undefined {
    const row = this.db.prepare("SELECT * FROM items WHERE session_id = ? AND type = 'turn' AND COALESCE(json_extract(body, '$.messagePurpose'), 'work') IN ('work', 'reopen') ORDER BY seq DESC LIMIT 1").get(sessionId) as Row | undefined;
    const item = row && toItem(row);
    return item?.type === "turn" ? item : undefined;
  }

  /** Seek by the (session_id, seq) primary key. Reverse only the bounded page, oldest first. */
  listLastItems(sessionId: Id, count: number, beforeSeq?: number): SessionItem[] {
    const bound = beforeSeq === undefined ? [] : [beforeSeq];
    const sql = `SELECT * FROM items WHERE session_id = ?${bound.length ? " AND seq < ?" : ""} ORDER BY seq DESC LIMIT ?`;
    return timeSync("SQLite history", () => (this.db.prepare(sql).all(sessionId, ...bound, Math.floor(count)) as Row[]).reverse().map(toItem));
  }

  /**
   * A session's items of a type whose body fields (dotted paths, e.g. `raw.turnId`) have these values, picked out by
   * SQLite rather than reading and parsing the whole session (2026-10-20: several callers did that per event or poll);
   * oldest first, or the newest first with `newest`.
   */
  findItems(sessionId: Id, type: SessionItem["type"], where: Record<string, string | number | boolean> = {}, opts: { newest?: boolean; limit?: number; afterSeq?: number } = {}): SessionItem[] {
    const keys = Object.keys(where);
    for (const k of keys) if (!/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/.test(k)) throw new Error(`bad item field ${k}`);
    const range = opts.afterSeq === undefined ? "" : " AND seq > ?";
    const sql = `SELECT * FROM items WHERE session_id = ? AND type = ?${range}${keys.map((k) => ` AND json_extract(body, '$.${k}') = ?`).join("")} ORDER BY seq${opts.newest ? " DESC" : ""}${opts.limit ? ` LIMIT ${Math.floor(opts.limit)}` : ""}`;
    const values = keys.map((k) => (typeof where[k] === "boolean" ? (where[k] ? 1 : 0) : where[k]!));
    if (opts.afterSeq !== undefined) values.unshift(opts.afterSeq);
    return (this.db.prepare(sql).all(sessionId, type, ...values) as Row[]).map(toItem);
  }

  /** Only parse plausible updates. A valid clear ends the search just like a full list. */
  latestExecutionPlan(sessionId: Id, before = Number.MAX_SAFE_INTEGER): SessionItem | undefined {
    return timeSync("SQLite history", () => {
      const candidates = this.db.prepare(`SELECT seq, body FROM items WHERE session_id = ? AND seq < ?
        AND ((type = 'tool' AND instr(body, '"update_plan"')) OR (type = 'agent' AND instr(body, 'amo-plan')))
        ORDER BY seq DESC`);
      for (const row of candidates.iterate(sessionId, before)) {
        const item = toItem(row);
        const plan = readExecutionPlan(item);
        if (plan) return plan.steps.length ? item : undefined;
      }
    });
  }

  /** Filter before materializing tool output. A paged transcript still needs to know about older edits. */
  listEditItems(sessionId: Id, firstOnly: boolean, after = 0): SessionItem[] {
    const rows = this.db.prepare(`SELECT seq, body FROM items WHERE session_id = ? AND seq > ? AND type = 'tool' AND instr(body, '"files"') ORDER BY seq`);
    const edits: SessionItem[] = [];
    for (const row of rows.iterate(sessionId, after)) {
      const item = toItem(row);
      if (!recordedFileEdits(item).length) continue;
      edits.push(item);
      if (firstOnly) break;
    }
    return edits;
  }

  /** Tool items that may carry recorded file edits or shell write leads, without reading full chat transcripts. */
  listChangeItems(sessionId: Id): SessionItem[] {
    const rows = this.db.prepare(
      `SELECT seq, body FROM items WHERE session_id = ? AND type = 'tool'
       AND (instr(body, '"files"') OR instr(body, '"scriptWrites"') OR json_extract(body, '$.name') = 'shell')
       ORDER BY seq`,
    );
    const out: SessionItem[] = [];
    for (const row of rows.iterate(sessionId)) out.push(toItem(row));
    return out;
  }

  /** Local sessions of a workspace that have at least one tool item carrying file edits. */
  listWorkspaceSessionsWithEdits(workspaceId: Id): Session[] {
    const rows = this.db.prepare(
      `${SESSION_SELECT} WHERE sessions.workspace_id = ? AND sessions.runtime <> 'remote'
       AND EXISTS (SELECT 1 FROM items i WHERE i.session_id = sessions.id AND i.type = 'tool' AND instr(i.body, '"files"'))
       ORDER BY sessions.created_at, sessions.id`,
    ).all(workspaceId) as Row[];
    return rows.map(toSession);
  }

  // 工位只需要当前轮的文件名或末尾的失败次数，不传对话、命令和补丁。
  workAlerts(sessionId: Id) {
    const turns = this.db.prepare("SELECT seq, json_extract(body, '$.state') AS state FROM items WHERE session_id = ? AND type = 'turn' ORDER BY seq DESC");
    let failed = 0;
    const paths = new Set<string>();
    for (const turn of turns.iterate(sessionId)) {
      if (!failed && turn.state === "running") {
        for (const edit of this.listEditItems(sessionId, false, Number(turn.seq))) {
          for (const file of recordedFileEdits(edit)) paths.add(file.path);
        }
      }
      if (turn.state !== "failed") break;
      failed++;
    }
    return { failed, paths: [...paths] };
  }

  /** Seek from the end of each session so opening the switcher never reads whole transcripts into JS. */
  latestTaskReplies(taskId: Id): Record<Id, string> {
    const rows = this.db.prepare(`
      SELECT s.id, (
        SELECT json_extract(i.body, '$.markdown') FROM items i
        WHERE i.session_id = s.id AND i.type = 'agent'
        ORDER BY i.seq DESC LIMIT 1
      ) AS reply
      FROM sessions s WHERE s.task_id = ? AND s.archived_at IS NULL AND s.kind <> 'sub'
    `).all(taskId);
    return Object.fromEntries(rows.map(({ id, reply }) => [String(id), String(reply ?? "")]));
  }

  /** Filter at the data source for the session-only grant. No transcript or session identifier crosses the plugin boundary. */
  listTurnUsage(sessionId?: Id): Array<{ profileId: Id; startedAt: string; input: number; cached: number; output: number }> {
    return this.db
      .prepare(
        `SELECT s.profile_id AS profileId, COALESCE(json_extract(body, '$.startedAt'), i.created_at) AS startedAt,
                COALESCE(json_extract(body, '$.usage.input'), 0) AS input, COALESCE(json_extract(body, '$.usage.cachedInput'), 0) AS cached,
                COALESCE(json_extract(body, '$.usage.output'), 0) AS output
           FROM items i JOIN sessions s ON i.session_id = s.id WHERE i.type = 'turn' AND json_extract(body, '$.usage') IS NOT NULL
           ${sessionId === undefined ? "" : "AND i.session_id = ?"} ORDER BY i.seq`,
      )
      .all(...(sessionId === undefined ? [] : [sessionId])) as Array<{ profileId: Id; startedAt: string; input: number; cached: number; output: number }>;
  }

  /** Items still under way: a pending approval or question, a reply streaming, a tool, command, turn or compaction running. */
  listUnfinishedItems(sessionId: Id): SessionItem[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM items WHERE session_id = ? AND (json_extract(body, '$.state') IN ('pending', 'running') OR json_extract(body, '$.streaming') = 1 OR json_extract(body, '$.status') = 'running' OR json_extract(body, '$.delivery') = 'waiting') ORDER BY seq`,
        )
        .all(sessionId) as Row[]
    ).map(toItem);
  }

  // Events

  appendEvent(event: HostEventInput): HostEvent {
    const result = this.db
      .prepare("INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)")
      .run(event.type, JSON.stringify(event), this.timestamp());
    return { ...event, seq: Number(result.lastInsertRowid) } as HostEvent;
  }

  listEvents(sinceSeq: number, limit = 1000): HostEvent[] {
    const rows = this.db.prepare("SELECT seq, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(sinceSeq, limit) as Row[];
    return rows.map((r) => ({ ...(JSON.parse(str(r.payload)) as object), seq: Number(r.seq) }) as HostEvent);
  }

  lastEventSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events").get() as Row;
    return Number(row.m);
  }

  /**
   * Keeps the newest `keep` events (2026-10-20: the log was never trimmed, 38 MB after a week, and deleting a project
   * scanned all of it). It only serves a window catching up after it connects, from the snapshot it just read; seq
   * keeps counting up (AUTOINCREMENT).
   */
  pruneEvents(keep: number): number {
    return Number(this.db.prepare("DELETE FROM events WHERE seq <= (SELECT COALESCE(MAX(seq), 0) FROM events) - ?").run(keep).changes);
  }

  // Key/value settings

  // Only opt in large, frequently read records. Local writes invalidate synchronously,
  // including reads inside a failed transaction. data_version covers other connections.
  private readonly cachedValues = new Map<string, { version: number; row: ReturnType<Store["getKv"]> }>();
  private cachedChars = 0;
  private evictKv(key: string) {
    this.cachedChars -= this.cachedValues.get(key)?.row?.value.length ?? 0;
    this.cachedValues.delete(key);
  }
  cachedKv(key: string) {
    const version = (this.fixedRead("PRAGMA data_version").get() as { data_version: number }).data_version;
    const cached = this.cachedValues.get(key);
    if (cached?.version === version) {
      this.cachedValues.delete(key);
      this.cachedValues.set(key, cached);
      return cached.row;
    }
    const row = this.getKv(key);
    if (cached) this.evictKv(key);
    // Keep a hot management tree resident, not every workspace's delivery history. Allow one oversized record.
    const size = row?.value.length ?? 0;
    while (this.cachedValues.size && (this.cachedValues.size >= 256 || this.cachedChars + size > 12 * 1024 * 1024))
      this.evictKv(this.cachedValues.keys().next().value!);
    this.cachedValues.set(key, { version, row });
    this.cachedChars += size;
    return row;
  }

  getKv(key: string): { value: string; updatedAt: string } | undefined {
    const r = this.fixedRead("SELECT value, updated_at FROM kv WHERE key = ?").get(key) as Row | undefined;
    return r && { value: str(r.value), updatedAt: str(r.updated_at) };
  }

  listKv(prefix: string): { key: string; value: string; updatedAt: string }[] {
    return (this.fixedRead("SELECT key, value, updated_at FROM kv WHERE key >= ? AND key < ? ORDER BY key")
      .all(prefix, prefix + "\uffff") as Row[]).map((row) => ({ key: str(row.key), value: str(row.value), updatedAt: str(row.updated_at) }));
  }

  setKv(key: string, value: string): { value: string; updatedAt: string } {
    const updatedAt = this.timestamp();
    this.db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(key, value, updatedAt);
    this.evictKv(key);
    return { value, updatedAt };
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    this.evictKv(key);
  }
}
