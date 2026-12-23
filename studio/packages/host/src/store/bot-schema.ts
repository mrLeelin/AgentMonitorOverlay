// Keep the original Bot and lead schema history, including removal of the retired flow tables.
// Version numbers refer to the shared database, not a separate Bot schema version.
export const botSchema = {
  // 36: Bot identity and requests live independently of the projects and conversations they point to.
  36: `
  CREATE TABLE studio_bots (
    id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL,
    task_id TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
    home_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL
  );
  CREATE TABLE studio_bot_requests (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES studio_bots(id),
    source_session_id TEXT, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL, data TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX studio_bot_requests_source ON studio_bot_requests (source_session_id, created_at DESC);
  CREATE INDEX studio_bot_requests_session ON studio_bot_requests (session_id);
  CREATE TABLE studio_bot_workers (
    request_id TEXT PRIMARY KEY REFERENCES studio_bot_requests(id), task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE TABLE studio_bot_groups (
    id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL
  );
  CREATE TABLE studio_bot_group_posts (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES studio_bot_groups(id), created_at TEXT NOT NULL, data TEXT NOT NULL,
    dispatched INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX studio_bot_group_posts_group ON studio_bot_group_posts(group_id, created_at DESC);
  CREATE TABLE studio_bot_group_chats (
    group_id TEXT NOT NULL REFERENCES studio_bot_groups(id), bot_id TEXT NOT NULL REFERENCES studio_bots(id),
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, PRIMARY KEY(group_id, bot_id)
  );
  `,
  // 43: A Bot may lead several tasks. Keep each appointment, including its original identity and configuration.
  43: `
  CREATE TABLE studio_bot_lead_terms (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES studio_bots(id),
    generation INTEGER NOT NULL CHECK (generation > 0),
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    snapshot TEXT NOT NULL,
    handoff TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    UNIQUE(task_id, generation)
  );
  CREATE UNIQUE INDEX studio_bot_lead_current_task ON studio_bot_lead_terms(task_id) WHERE ended_at IS NULL;
  CREATE UNIQUE INDEX studio_bot_lead_session ON studio_bot_lead_terms(session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX studio_bot_lead_current_bot ON studio_bot_lead_terms(bot_id) WHERE ended_at IS NULL;
  `,
  // 44: Durable local acceptance, handoff, and the identity reserved before crossing the runtime boundary.
  44: `
  ALTER TABLE studio_bot_lead_terms ADD COLUMN source TEXT NOT NULL DEFAULT '{"kind":"legacy-binding"}';
  ALTER TABLE studio_bot_lead_terms ADD COLUMN run_state TEXT NOT NULL DEFAULT 'needs-reconciliation';
  ALTER TABLE studio_bot_lead_terms ADD COLUMN reason TEXT;
  ALTER TABLE studio_bot_lead_terms ADD COLUMN launch_session_id TEXT;
  ALTER TABLE studio_bot_lead_terms ADD COLUMN launch_operation_id TEXT;
  CREATE TABLE studio_bot_lead_sessions (
    session_id TEXT PRIMARY KEY,
    term_id TEXT NOT NULL REFERENCES studio_bot_lead_terms(id) ON DELETE CASCADE
  );
  INSERT INTO studio_bot_lead_sessions SELECT session_id, id FROM studio_bot_lead_terms WHERE session_id IS NOT NULL;
  CREATE TABLE studio_bot_lead_operations (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    bot_id TEXT REFERENCES studio_bots(id),
    receipt TEXT,
    upgrade TEXT,
    delivery TEXT,
    control TEXT
  );
  CREATE UNIQUE INDEX studio_bot_lead_pending_upgrade ON studio_bot_lead_operations(task_id) WHERE upgrade IS NOT NULL;
  CREATE INDEX studio_bot_lead_task_delivery ON studio_bot_lead_operations(task_id) WHERE delivery IS NOT NULL;
  CREATE TABLE studio_bot_lead_acceptances (
    source_key TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES studio_bot_lead_operations(id) ON DELETE CASCADE
  );
  CREATE TABLE studio_bot_lead_continuations (
    source_key TEXT NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL REFERENCES studio_bot_lead_operations(id) ON DELETE CASCADE,
    PRIMARY KEY(source_key, topic_id)
  );
  `,
  // 57: Bot collaboration flows and their runs (2026-12-10). A run keeps its own copy of the stages.
  57: `
  CREATE TABLE IF NOT EXISTS studio_bot_flows (
    id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS studio_bot_flow_runs (
    id TEXT PRIMARY KEY, flow_id TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS studio_bot_flow_runs_recent ON studio_bot_flow_runs (created_at DESC);
  `,
  // 58: 协作流程删除 (2026-12-11, the user: Bot 之间的协作只走主控和卡, plans/bot-card-holder.md). Stage messages still
  // queued in a Bot chat would otherwise reach the Bot as ordinary requests. A queued inbox row is cancelled the same way
  // as a person deleting it, so its request settles as stopped; a request never put into a chat is stopped here. A stage
  // already running finishes as an ordinary request, and every stage chat stays as a normal Bot chat.
  58: `
  UPDATE items SET body = json_set(body, '$.delivery', 'expired', '$.queueCancelled', json('true'), '$.deliveryReason', '协作流程已删除',
    '$.deliveryEndedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE id IN (SELECT 'bot-request:' || id FROM studio_bot_requests WHERE json_extract(data, '$.flow') IS NOT NULL)
    AND json_extract(body, '$.delivery') IN ('held', 'unsent');
  UPDATE studio_bot_requests SET delivered = 1, data = json_set(data, '$.status', 'stopped', '$.result', '协作流程已删除',
    '$.settledAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE json_extract(data, '$.flow') IS NOT NULL AND delivered = 0 AND json_extract(data, '$.status') = 'queued';
  DROP TABLE IF EXISTS studio_bot_flow_runs;
  DROP TABLE IF EXISTS studio_bot_flows;
  `,
} as const;
