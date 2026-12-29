// Schema migrations, applied in order inside one transaction each. Never edit a shipped migration; add a new one.
// A migration that rebuilds tables other tables point at runs with foreign keys off (checked again afterwards).

import { teamSchema } from "./team-schema.js";
import { botSchema } from "./bot-schema.js";
import { topicMemorySchema, topicMemoryPreferences, topicMemoryEffort } from "./topic-memory-schema.js";

export type Migration = string | { sql: string; foreignKeysOff: true };

export const MIGRATIONS: readonly Migration[] = [
  // 1: initial schema
  `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('workspace', 'area')),
    workspace_id TEXT REFERENCES workspaces(id),
    column_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((scope_kind = 'workspace') = (workspace_id IS NOT NULL))
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    parent_id TEXT REFERENCES sessions(id),
    kind TEXT NOT NULL,
    runtime TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    writer TEXT NOT NULL,
    runtime_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX sessions_task ON sessions(task_id);
  CREATE UNIQUE INDEX sessions_runtime_ref ON sessions(runtime, runtime_ref) WHERE runtime_ref IS NOT NULL;

  -- Items are never deleted and seq is never reused; a row's body may be replaced (streaming finished, approval answered).
  CREATE TABLE items (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    seq INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );

  -- Global host event log for the WS stream (resume with ?since=seq).
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE annotations (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    item_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX annotations_session ON annotations(session_id);

  CREATE TABLE canvas_docs (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE todos (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 2: small key/value settings (scratchpad and other per-install values)
  `
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 3: collaboration (stage 5): task notes and handoffs, mail between sessions, decision requests
  `
  CREATE TABLE task_notes (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX task_notes_task ON task_notes(task_id, created_at);

  CREATE TABLE mail (
    id TEXT PRIMARY KEY,
    to_session TEXT,
    to_task TEXT,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX mail_to_session ON mail(to_session, created_at);
  CREATE INDEX mail_to_task ON mail(to_task, created_at);

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX decisions_state ON decisions(state, created_at);
  `,
  // 4: task checklists from extension pack templates (stage 6)
  `
  CREATE TABLE checklist_items (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    position INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX checklist_task ON checklist_items(task_id, position);
  `,
  // 5: scheduler proposals (stage 7)
  `
  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    todo_id TEXT NOT NULL,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX proposals_state ON proposals(state, created_at);
  `,
  // 6: per-session model, reasoning effort and permissions (stage 9), as JSON
  `
  ALTER TABLE sessions ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
  `,
  // 7: structure v2 (design/structure.md): topics, the common space as a built-in workspace, tasks with exactly one
  // workspace and at most one topic, sessions owned by a task or a topic. Tasks from the old cross-workspace area keep
  // a NULL workspace here; the Host resolves them at start-up, where it knows the common space's folder.
  {
    foreignKeysOff: true,
    sql: `
  ALTER TABLE workspaces ADD COLUMN builtin TEXT;

  CREATE TABLE topics (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE TABLE tasks_v7 (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id),
    topic_id TEXT REFERENCES topics(id),
    column_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  INSERT INTO tasks_v7 (id, title, workspace_id, topic_id, column_name, created_at, updated_at, archived_at)
    SELECT id, title, workspace_id, NULL, column_name, created_at, updated_at, NULL FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_v7 RENAME TO tasks;
  CREATE INDEX tasks_topic ON tasks(topic_id);

  CREATE TABLE sessions_v7 (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tasks(id),
    topic_id TEXT REFERENCES topics(id),
    parent_id TEXT REFERENCES sessions(id),
    kind TEXT NOT NULL,
    runtime TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    writer TEXT NOT NULL,
    runtime_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    options TEXT NOT NULL DEFAULT '{}',
    CHECK ((task_id IS NULL) <> (topic_id IS NULL))
  );
  INSERT INTO sessions_v7 (id, task_id, topic_id, parent_id, kind, runtime, profile_id, workspace_id, title, status, writer, runtime_ref, created_at, updated_at, archived_at, options)
    SELECT id, task_id, NULL, parent_id, kind, runtime, profile_id, workspace_id, title, status, writer, runtime_ref, created_at, updated_at, archived_at, options FROM sessions;
  DROP TABLE sessions;
  ALTER TABLE sessions_v7 RENAME TO sessions;
  CREATE INDEX sessions_task ON sessions(task_id);
  CREATE INDEX sessions_topic ON sessions(topic_id);
  CREATE UNIQUE INDEX sessions_runtime_ref ON sessions(runtime, runtime_ref) WHERE runtime_ref IS NOT NULL;

  CREATE TABLE decisions_v7 (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    task_id TEXT REFERENCES tasks(id),
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  INSERT INTO decisions_v7 (id, session_id, task_id, state, body, created_at) SELECT id, session_id, task_id, state, body, created_at FROM decisions;
  DROP TABLE decisions;
  ALTER TABLE decisions_v7 RENAME TO decisions;
  CREATE INDEX decisions_state ON decisions(state, created_at);

  ALTER TABLE mail ADD COLUMN to_topic TEXT;
  CREATE INDEX mail_to_topic ON mail(to_topic, created_at);
  `,
  },
  // 8: Git Review line comments (stage 11, S11-D), per project; the comment itself is the JSON body.
  `
  CREATE TABLE review_comments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    path TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX review_comments_workspace ON review_comments(workspace_id, created_at);
  `,
  // 9: file marks (stage 12, S12-D): a marked file or folder with a note; workspace_id NULL for 其他 (outside every
  // project). The mark itself is the JSON body.
  `
  CREATE TABLE file_marks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT REFERENCES workspaces(id),
    path TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX file_marks_workspace ON file_marks(workspace_id, position);
  `,
  // 10: archived projects (2026-10-14): hidden from every list until restored; permanent deletion only once archived.
  `
  ALTER TABLE workspaces ADD COLUMN archived_at TEXT;
  `,
  // 11: a project's own note (2026-10-14): what it is, for the person and for agents (project_context).
  `
  ALTER TABLE workspaces ADD COLUMN description TEXT;
  `,
  // 12: a topic's own note (2026-10-15), like a project's: what it is about, for the person and for agents.
  `
  ALTER TABLE topics ADD COLUMN description TEXT;
  `,
  // 13: what wakes a Claude session by itself (2026-10-16, stage 15): its /loop and a usage limit. JSON, NULL = nothing.
  `
  ALTER TABLE sessions ADD COLUMN wake TEXT;
  `,
  // 14: a task's own description (2026-10-17, stage 16): on its canvas card and task page; NULL = none.
  `
  ALTER TABLE tasks ADD COLUMN description TEXT;
  `,
  // 15: 主控 (stage 16): the task the person marks as coordinating its topic; and the topics' own documents.
  `
  ALTER TABLE tasks ADD COLUMN lead INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE topic_docs (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX topic_docs_topic ON topic_docs(topic_id, created_at);
  `,
  // 16: 主控's proposals to split work into tasks (stage 16); JSON like the other documents.
  `
  CREATE TABLE task_plans (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX task_plans_state ON task_plans(state, created_at);
  `,
  // 17: 传话 (stage 16): a 主控's messages to other tasks' sessions, and the tasks that take them without asking.
  `
  ALTER TABLE tasks ADD COLUMN relay_auto INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE relays (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX relays_state ON relays(state, created_at);
  `,
  // 18: 书签 (2026-10-19): file marks are kept under a topic (NULL: 未归专题), and passages of conversations are
  // bookmarked too (the mark is the JSON body, as for files).
  `
  ALTER TABLE file_marks ADD COLUMN topic_id TEXT;
  CREATE TABLE chat_marks (
    id TEXT PRIMARY KEY,
    topic_id TEXT,
    session_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX chat_marks_topic ON chat_marks(topic_id, position);
  `,
  // 19: 委派 (2026-10-22): the session that started this one with session_start; the session list shows it under that one.
  `
  ALTER TABLE sessions ADD COLUMN started_by TEXT;
  `,
  // 20: session_start's report (2026-10-22): the session its turns are reported to, kept across restarts.
  `
  ALTER TABLE sessions ADD COLUMN report_to TEXT;
  `,
  // 21: 查看包 (2026-10-23): what agents hand the person to look at (view_open); JSON like the other documents.
  `
  CREATE TABLE view_packs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    workspace_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX view_packs_session ON view_packs(session_id, updated_at);
  `,
  // 22: 画布审阅 (2026-10-27): agents' remarks and questions on a topic's canvas cards, beside the canvas document.
  `
  CREATE TABLE canvas_callouts (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX canvas_callouts_topic ON canvas_callouts(topic_id, state, created_at);
  `,
  // 23: 远程 step 2 (2026-10-29): this computer's copy of a task a paired device granted it (JSON: where it runs, whether
  // it is still granted, what new sessions may run on); NULL for every task of its own.
  `
  ALTER TABLE tasks ADD COLUMN remote TEXT;
  `,
  // 24: when a session's last turn ended (2026-11-04): Focus's 完成待审核 follows it instead of updated_at, which
  // renaming, settings, archiving and restoring move too. Sessions already ended take updated_at, as Focus read before.
  `
  ALTER TABLE sessions ADD COLUMN ended_at TEXT;
  UPDATE sessions SET ended_at = updated_at WHERE status IN ('idle', 'completed', 'interrupted', 'error');
  `,
  // 25: 放进待办 keeps its first sentence (2026-11-05): it was cut to the title and the rest dropped.
  `
  ALTER TABLE tasks ADD COLUMN first_message TEXT;
  `,
  // 26: Explicit management only. Existing tasks stay unassigned; canvas layout never implies ownership.
  `
  ALTER TABLE tasks ADD COLUMN manager_task_id TEXT REFERENCES tasks(id);
  CREATE INDEX tasks_manager ON tasks(manager_task_id);
  `,
  // 27: The person removed canvas collaboration (2026-11-09). Do not turn it into an arrow or a dependency.
  `
  UPDATE canvas_docs
  SET body = json_set(body,
    '$.links', json((SELECT json_group_array(json(value)) FROM json_each(canvas_docs.body, '$.links') WHERE json_extract(value, '$.kind') IS NOT 'collaboration')),
    '$.version', COALESCE(json_extract(body, '$.version'), 0) + 1,
    '$.updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE EXISTS (SELECT 1 FROM json_each(canvas_docs.body, '$.links') WHERE json_extract(value, '$.kind') = 'collaboration');
  `,
  // 28: Board review reminders need a stable round, independent of title/settings edits.
  `
  ALTER TABLE tasks ADD COLUMN review_entered_at TEXT;
  UPDATE tasks SET review_entered_at = updated_at WHERE column_name = 'review';
  `,
  // 29: Latest native Goal snapshot, so automatic turn gaps do not finish a still-active task.
  `
  ALTER TABLE sessions ADD COLUMN goal TEXT;
  `,
  // 30: A fork can continue in its own Git worktree while keeping its original project.
  `
  ALTER TABLE sessions ADD COLUMN cwd TEXT;
  `,
  teamSchema[31],
  teamSchema[32],
  teamSchema[33],
  teamSchema[34],
  teamSchema[35],
  botSchema[36],
  teamSchema[37],
  teamSchema[38],
  teamSchema[39],
  teamSchema[40],
  // 41: New-task drafts can keep their uploaded images with the first sentence until the first session.
  `
  ALTER TABLE tasks ADD COLUMN first_message_attachments TEXT;
  `,
  teamSchema[42],
  botSchema[43],
  botSchema[44],
  teamSchema[45],
  teamSchema[46],
  teamSchema[47],
  teamSchema[48],
  teamSchema[49],
  // 50: Local coordinators keep their mode across restart without a Bot assignment.
  `
  ALTER TABLE tasks ADD COLUMN lead_mode TEXT CHECK (lead_mode IS NULL OR lead_mode = 'local');
  `,
  teamSchema[51],
  // 52: In-place cross-runtime handoff queued on a session until the next message is sent (2026-12-07).
  `
  ALTER TABLE sessions ADD COLUMN pending_handoff TEXT;
  `,
  teamSchema[53],
  teamSchema[54],
  teamSchema[55],
  // 56: Cold recovery only needs the few unfinished items, in session sequence order.
  // Keep this predicate in sync with Store.listUnfinishedItems so SQLite can use the partial index.
  `
  CREATE INDEX IF NOT EXISTS items_unfinished ON items (session_id, seq)
  WHERE json_extract(body, '$.state') IN ('pending', 'running') OR json_extract(body, '$.streaming') = 1 OR json_extract(body, '$.status') = 'running' OR json_extract(body, '$.delivery') = 'waiting';
  `,
  botSchema[57],
  botSchema[58],
  // 59: Older dispatches kept the fallback reason only in the accepted plan. Match by key, since tasks can be reordered.
  `
  INSERT OR IGNORE INTO kv (key, value, updated_at)
  SELECT 'task.route-decline:' || t.id, item.value ->> '$.holderReason', p.created_at
  FROM task_plans p
  JOIN json_each(p.body, '$.tasks') item
  JOIN json_each(p.body, '$.created') made ON (made.value ->> '$.key') = (item.value ->> '$.key')
  JOIN tasks t ON t.id = (made.value ->> '$.taskId')
  WHERE p.state = 'accepted' AND json_valid(p.body) AND (item.value ->> '$.routeBotDeclined') IS NOT NULL
    AND json_type(item.value, '$.holderReason') = 'text';
  `,
  // 60: A Bot reply delivered back to its caller must preserve any earlier unread chat.
  `
  ALTER TABLE sessions ADD COLUMN previous_attention_at TEXT;
  ALTER TABLE sessions ADD COLUMN reply_reported INTEGER NOT NULL DEFAULT 0;
  `,
  // 61: 专题记忆的来源、增量队列、去重和归属变更。
  topicMemorySchema,
  topicMemoryPreferences,
  topicMemoryEffort,
  // Keep peer edit discovery off large read-only tool outputs. Match Store.listEditItems exactly.
  `
  CREATE INDEX IF NOT EXISTS items_with_files ON items (session_id, seq)
  WHERE type = 'tool' AND instr(body, '"files"');
  `,
  // Skip large tool outputs when reading replies, work messages and turn usage.
  // SQLite matches individual OR terms to type = ? and keeps tool edits on items_with_files.
  `
  CREATE INDEX IF NOT EXISTS items_kind ON items (type, session_id, seq)
  WHERE type = 'agent' OR type = 'user' OR type = 'turn' OR type = 'background'
    OR type = 'question' OR type = 'approval' OR type = 'notice';
  CREATE INDEX IF NOT EXISTS items_plan ON items (session_id, seq)
  WHERE (type = 'tool' AND instr(body, '"update_plan"')) OR (type = 'agent' AND instr(body, 'amo-plan'));
  `,
  // Count only confirmed input and successful reads. Never store prompt text in the ledger.
  `
  CREATE TABLE IF NOT EXISTS communication_events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    at TEXT NOT NULL, kind TEXT NOT NULL, event TEXT NOT NULL, ref TEXT, bot_id TEXT, turn_item_id TEXT,
    epoch TEXT, digest TEXT, original INTEGER NOT NULL, projected INTEGER NOT NULL,
    chars INTEGER NOT NULL, estimated INTEGER NOT NULL, over_budget INTEGER NOT NULL, repeated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS communication_time ON communication_events(at);
  CREATE INDEX IF NOT EXISTS communication_seen ON communication_events(session_id, epoch, digest);
  CREATE INDEX IF NOT EXISTS items_compaction ON items(session_id, seq) WHERE type='compaction';
  `,
  // 67: Freeze the development checkout at intake, independently of Unity verification.
  teamSchema[67],
  // Shared entries outlive their contributors and source groups. Project deletion cascades only its own rows.
  `
  CREATE TABLE IF NOT EXISTS studio_library (
    id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, title TEXT NOT NULL, title_key TEXT NOT NULL, state TEXT NOT NULL,
    version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
    candidate TEXT, summary TEXT NOT NULL, source TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS library_title ON studio_library(kind,ifnull(workspace_id,''),title_key);
  CREATE INDEX IF NOT EXISTS library_scope ON studio_library(workspace_id,kind,updated_at);
  CREATE TABLE IF NOT EXISTS studio_library_versions (
    entry TEXT NOT NULL REFERENCES studio_library(id) ON DELETE CASCADE,
    version INTEGER NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(entry,version)
  );
  CREATE TABLE IF NOT EXISTS studio_library_members (
    entry TEXT NOT NULL REFERENCES studio_library(id) ON DELETE CASCADE,
    bot TEXT NOT NULL REFERENCES studio_bots(id) ON DELETE CASCADE, PRIMARY KEY(entry,bot)
  );
  CREATE TABLE IF NOT EXISTS studio_library_terms (
    term TEXT NOT NULL, entry TEXT NOT NULL REFERENCES studio_library(id) ON DELETE CASCADE,
    weight INTEGER NOT NULL, PRIMARY KEY(term,entry)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS library_terms_entry ON studio_library_terms(entry);
  CREATE TABLE IF NOT EXISTS studio_library_recording (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE);
  `,
  // Kept separate for workspaces that already created the first library tables.
  `
  CREATE TABLE IF NOT EXISTS studio_library_origins (
    entry TEXT NOT NULL REFERENCES studio_library(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL, post_id TEXT NOT NULL,
    PRIMARY KEY(group_id,post_id,entry)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS library_origins_entry ON studio_library_origins(entry);
  CREATE INDEX IF NOT EXISTS library_conflicts ON studio_library(workspace_id,title_key) WHERE state='conflict' AND kind='knowledge';
  `,
];
