// Shipped migrations retain their original version and SQL, even in a Host without this feature.
// The global order, including dependencies on other modules, lives in migrations.ts.
export const teamSchema = {
  // 31: Keeping the source link and local task in the same transaction makes repeated drops safe.
  31: `
  CREATE TABLE local_team_tickets (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    server TEXT NOT NULL, ticket_id TEXT NOT NULL, started INTEGER NOT NULL DEFAULT 0,
    awaiting_review INTEGER NOT NULL DEFAULT 0, UNIQUE(server, ticket_id)
  );
  `,
  // 32: A shared board can be opened with another team account on the same Studio data directory.
  32: `
  CREATE TABLE local_team_board_links (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    server TEXT NOT NULL, account TEXT NOT NULL, ticket_id TEXT NOT NULL, UNIQUE(server, account, ticket_id)
  );
  `,
  // 33: Restore a returned team's original task when the same person claims it again.
  33: `
  ALTER TABLE local_team_board_links ADD COLUMN returned INTEGER NOT NULL DEFAULT 0;
  `,
  // 34: Keep the Plane work item's original details available even when the server is offline.
  34: `
  ALTER TABLE local_team_board_links ADD COLUMN plane_context TEXT;
  `,
  // 35: Each confirmed Plane draft owns a separate local task. Retrying that draft finds the same task.
  35: `
  ALTER TABLE local_team_board_links RENAME TO local_team_board_links_old;
  CREATE TABLE local_team_board_links (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    server TEXT NOT NULL, account TEXT NOT NULL, ticket_id TEXT NOT NULL,
    returned INTEGER NOT NULL DEFAULT 0, plane_context TEXT, request_id TEXT
  );
  INSERT INTO local_team_board_links (task_id, server, account, ticket_id, returned, plane_context)
    SELECT task_id, server, account, ticket_id, returned, plane_context FROM local_team_board_links_old;
  DROP TABLE local_team_board_links_old;
  CREATE UNIQUE INDEX local_team_board_original ON local_team_board_links (server, account, ticket_id) WHERE request_id IS NULL;
  CREATE UNIQUE INDEX local_team_board_request ON local_team_board_links (server, account, ticket_id, request_id) WHERE request_id IS NOT NULL;
  `,
  // 37: Manual Plane intake and the durable comment delivery state.
  37: `
  CREATE TABLE plane_bot_jobs (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, viewer_id TEXT NOT NULL, item_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, workspace_id TEXT NOT NULL, topic_id TEXT,
    prompt TEXT NOT NULL, item_data TEXT NOT NULL, task_id TEXT UNIQUE,
    sent_result_id TEXT, comment_id TEXT, error TEXT,
    UNIQUE(source, viewer_id, item_id)
  );
  `,
  // 38: Keep a native Plane comment attempt durable even when the response is lost.
  38: `
  CREATE TABLE plane_bot_native_attempts (
    result_id TEXT PRIMARY KEY
  );
  `,
  // 39: An old intake never recorded the Git baseline of its analysis, so ask for a fresh plan before starting it.
  39: `
  ALTER TABLE plane_bot_jobs ADD COLUMN base_commit TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN plan TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN plan_hash TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN approved_at TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN declined_at TEXT;
  UPDATE plane_bot_jobs SET error = '升级前的接单没有记录基准提交，请重试接单。' WHERE task_id IS NULL;
  `,
  // 40: Keep the delivery and its Bot request together so a check can be deduplicated after a restart.
  40: `
  ALTER TABLE plane_bot_jobs ADD COLUMN check_result_id TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN check_request_id TEXT;
  `,
  // 42: Clear Plane intake records for workers permanently deleted by older Hosts.
  42: `
  DELETE FROM plane_bot_jobs WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks);
  `,
  // 45: Plane managed roots keep approved plans and per-delivery writeback receipts.
  45: `
  ALTER TABLE plane_bot_jobs ADD COLUMN root_task_id TEXT REFERENCES tasks(id);
  ALTER TABLE plane_bot_jobs ADD COLUMN approved_plan_hash TEXT;
  ALTER TABLE plane_bot_jobs ADD COLUMN planned_project_path TEXT;
  CREATE UNIQUE INDEX plane_bot_root ON plane_bot_jobs(root_task_id) WHERE root_task_id IS NOT NULL;
  CREATE UNIQUE INDEX plane_bot_managed_item ON plane_bot_jobs(source, item_id) WHERE root_task_id IS NOT NULL;
  CREATE TABLE plane_bot_approvals (
    job_id TEXT NOT NULL REFERENCES plane_bot_jobs(id) ON DELETE CASCADE,
    plan_hash TEXT NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project_path TEXT NOT NULL,
    target TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY(job_id, plan_hash)
  );
  CREATE TABLE plane_bot_writebacks (
    job_id TEXT NOT NULL REFERENCES plane_bot_jobs(id) ON DELETE CASCADE,
    result_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    comment_id TEXT,
    sent_at TEXT,
    PRIMARY KEY(job_id, result_id)
  );
  CREATE TABLE plane_bot_managed_members (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES plane_bot_jobs(id) ON DELETE CASCADE,
    plan_hash TEXT NOT NULL
  );
  INSERT INTO plane_bot_writebacks (job_id, result_id, started_at, comment_id, sent_at)
    SELECT id, sent_result_id, COALESCE(approved_at, ''), comment_id, NULL FROM plane_bot_jobs
    WHERE sent_result_id IS NOT NULL AND comment_id IS NOT NULL;
  `,
  // 46: Existing independent jobs keep their original workflow. Requester decisions belong to one delivery.
  46: `
  ALTER TABLE plane_bot_jobs ADD COLUMN manual_intake INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE plane_bot_writebacks ADD COLUMN requester_comment_id TEXT;
  ALTER TABLE plane_bot_writebacks ADD COLUMN rework_text TEXT;
  `,
  // 47: A manual Plane intake locks its execution directory policy for the lifetime of the job.
  47: `
  ALTER TABLE plane_bot_jobs ADD COLUMN use_worktree INTEGER NOT NULL DEFAULT 1 CHECK (use_worktree IN (0, 1));
  `,
  // 48: A failed Plane job can be archived before there is an associated task to archive.
  48: `
  ALTER TABLE plane_bot_jobs ADD COLUMN archived_at TEXT;
  `,
  // 49: New intakes and returned deliveries share the same durable FIFO for each Bot.
  49: `
  CREATE TABLE plane_bot_run_queue (
    job_id TEXT NOT NULL UNIQUE REFERENCES plane_bot_jobs(id) ON DELETE CASCADE,
    result_id TEXT
  );
  INSERT INTO plane_bot_run_queue (job_id) SELECT id FROM plane_bot_jobs
    WHERE manual_intake = 1 AND root_task_id IS NULL AND archived_at IS NULL AND declined_at IS NULL ORDER BY rowid;
  INSERT INTO plane_bot_run_queue (job_id, result_id)
    SELECT j.id, w.result_id FROM plane_bot_jobs j JOIN plane_bot_writebacks w ON w.job_id = j.id AND w.result_id = j.sent_result_id
    JOIN tasks t ON t.id = j.root_task_id AND t.column_name IN ('review', 'done') AND t.archived_at IS NULL
    WHERE j.manual_intake = 1 AND j.archived_at IS NULL AND w.rework_text IS NOT NULL AND w.requester_comment_id IS NULL ORDER BY w.rowid;
  `,
  // 51: A live Plane job follows its root's current term, including replacements made before this fix.
  51: `
  UPDATE plane_bot_jobs AS j SET bot_id = term.bot_id
  FROM studio_bot_lead_terms AS term JOIN tasks AS t ON t.id = term.task_id
  WHERE term.task_id = j.root_task_id AND term.ended_at IS NULL AND term.bot_id <> j.bot_id
    AND j.archived_at IS NULL AND j.declined_at IS NULL AND t.archived_at IS NULL;
  `,
  // 53: Manual Plane intake keeps the selected branch alongside its worktree policy.
  53: `
  ALTER TABLE plane_bot_jobs ADD COLUMN start_branch TEXT;
  `,
  // 54: One local task per original Gorilla board item, with its source available after disconnecting.
  54: `
  CREATE TABLE IF NOT EXISTS local_gorilla_board_links (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    item_key TEXT NOT NULL,
    title TEXT NOT NULL,
    UNIQUE(project_id, item_id)
  );
  `,
  // 55: Keep the local appointment and confirmation of the remote claim across restarts.
  55: `
  CREATE TABLE IF NOT EXISTS gorilla_board_dispatches (
    project_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    robot_id TEXT NOT NULL,
    term_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    project_name TEXT NOT NULL,
    item_key TEXT NOT NULL,
    title TEXT NOT NULL,
    started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
    PRIMARY KEY(project_id, item_id)
  );
  `,
  67: `
  ALTER TABLE plane_bot_jobs ADD COLUMN checkout_mode TEXT CHECK (checkout_mode IN ('full','sparse'));
  `,
} as const;
