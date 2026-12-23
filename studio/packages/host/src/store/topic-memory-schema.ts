// Triggers only for membership / lifecycle changes. Message capture runs in the item transaction,
// so streaming deltas don't have to parse the JSON a second time in SQLite.
export const topicMemorySchema = `
  CREATE TABLE IF NOT EXISTS tm_settings (
    topic TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
    paused INTEGER NOT NULL DEFAULT 0, profile TEXT, checked TEXT, error TEXT, generation INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tm_queue (
    revision INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    task TEXT REFERENCES tasks(id) ON DELETE CASCADE, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    item TEXT NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE, queued TEXT NOT NULL,
    priority INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS tm_ready ON tm_queue(topic, due, queued);
  CREATE INDEX IF NOT EXISTS tm_queue_session ON tm_queue(session);
  CREATE INDEX IF NOT EXISTS tm_fair ON tm_queue(topic, queued);
  CREATE INDEX IF NOT EXISTS tm_task ON tm_queue(task);
  CREATE TABLE IF NOT EXISTS tm_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    task TEXT REFERENCES tasks(id) ON DELETE CASCADE, session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    item TEXT REFERENCES items(id) ON DELETE CASCADE, source TEXT NOT NULL, ref TEXT NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, evidence TEXT NOT NULL, at TEXT NOT NULL, norm TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0, current INTEGER NOT NULL DEFAULT 1,
    conflict INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS tm_recent ON tm_notes(topic, current, pinned DESC, at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS tm_kind ON tm_notes(topic, kind, current, pinned DESC, at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS tm_history ON tm_notes(topic, at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS tm_reference ON tm_notes(topic, source, ref);
  CREATE INDEX IF NOT EXISTS tm_identity ON tm_notes(topic, norm, current);
  CREATE INDEX IF NOT EXISTS tm_ref ON tm_notes(source, ref);
  CREATE INDEX IF NOT EXISTS tm_note_task ON tm_notes(task, source);
  CREATE INDEX IF NOT EXISTS tm_note_item ON tm_notes(item);
  CREATE INDEX IF NOT EXISTS tm_note_session ON tm_notes(session);
  CREATE TABLE IF NOT EXISTS tm_blocked_source (
    item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    topic TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS tm_seen (
    item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS tm_suppressed (
    topic TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE, norm TEXT NOT NULL, PRIMARY KEY(topic,norm)
  );
  -- The in-session sequence is immutable. An old item must not become eligible in a new topic
  -- through backfill, a late streaming completion or a task moving away and back.
  CREATE TABLE IF NOT EXISTS tm_floor (
    session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL
  );
  -- A review arriving after a move still belongs to its original submission.
  CREATE TABLE IF NOT EXISTS tm_detached (
    task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, ref TEXT NOT NULL,
    PRIMARY KEY(task,ref)
  );
  CREATE TRIGGER IF NOT EXISTS tm_move AFTER UPDATE OF topic_id, remote ON tasks
  WHEN NEW.topic_id IS NOT OLD.topic_id OR (NEW.remote IS NULL) != (OLD.remote IS NULL)
  BEGIN
    INSERT OR IGNORE INTO tm_detached(task,ref)
      SELECT NEW.id,ref FROM tm_notes WHERE task=NEW.id AND source IN ('result','decision');
    INSERT OR IGNORE INTO tm_detached(task,ref)
      SELECT NEW.id,json_extract(value,'$[#-1].id') FROM kv WHERE key='task-results:' || NEW.id AND json_valid(value);
    DELETE FROM tm_queue WHERE task = NEW.id;
    DELETE FROM tm_notes WHERE task = NEW.id;
    INSERT INTO tm_floor(session,seq)
      SELECT s.id, COALESCE((SELECT max(seq) FROM items WHERE session_id=s.id),0) FROM sessions s WHERE s.task_id=NEW.id
      ON CONFLICT(session) DO UPDATE SET seq=excluded.seq;
  END;
  CREATE TRIGGER IF NOT EXISTS tm_archive AFTER UPDATE OF archived_at ON topics WHEN NEW.archived_at IS NOT OLD.archived_at
  BEGIN
    INSERT INTO tm_settings(topic,generation) VALUES(NEW.id,1) ON CONFLICT(topic) DO UPDATE SET generation=generation+1;
  END;
  CREATE TRIGGER IF NOT EXISTS tm_reopen AFTER UPDATE OF column_name ON tasks
  WHEN NEW.column_name IN ('todo','doing') AND OLD.column_name IN ('review','done')
  BEGIN
    UPDATE tm_notes SET current=0 WHERE task=NEW.id AND source='result' AND current=1;
  END;
  CREATE TRIGGER IF NOT EXISTS tm_column AFTER UPDATE OF column_name ON tasks
  WHEN NEW.column_name != OLD.column_name AND NEW.topic_id IS NOT NULL AND NEW.remote IS NULL AND NEW.topic_id IS OLD.topic_id
  BEGIN
    UPDATE tm_notes SET current=0 WHERE task=NEW.id AND source='task' AND current=1;
    INSERT INTO tm_notes(topic,task,source,ref,kind,text,evidence,at,norm)
    SELECT NEW.topic_id,NEW.id,'task',NEW.id,'progress',
      '看板状态 · ' || CASE NEW.column_name WHEN 'todo' THEN '待办' WHEN 'doing' THEN '进行中' WHEN 'review' THEN '待审阅' ELSE '完成' END,
      '',NEW.updated_at,'column:' || NEW.id || ':' || NEW.column_name
    FROM topics WHERE id=NEW.topic_id AND archived_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM tm_suppressed WHERE topic=NEW.topic_id AND norm='column:' || NEW.id || ':' || NEW.column_name);
  END;
  CREATE TRIGGER IF NOT EXISTS tm_decision_delete AFTER DELETE ON decisions BEGIN
    DELETE FROM tm_notes WHERE source='decision' AND ref=OLD.id;
  END;
`;

// 62: An empty scope is the default. Only topics that opt out of inheritance keep a row.
export const topicMemoryPreferences = `
  CREATE TABLE IF NOT EXISTS tm_preferences (
    scope TEXT PRIMARY KEY, topic TEXT UNIQUE REFERENCES topics(id) ON DELETE CASCADE,
    minutes INTEGER NOT NULL CHECK(minutes BETWEEN 1 AND 1440), profile TEXT, model TEXT,
    CHECK(scope = coalesce(topic,'')), CHECK(profile IS NOT NULL OR model IS NULL)
  );
  INSERT OR IGNORE INTO tm_preferences(scope,topic,minutes,profile)
    SELECT topic,topic,5,profile FROM tm_settings WHERE profile IS NOT NULL OR generation>0;
  `;

// 63: Optional reasoning effort for automatic topic memory.
export const topicMemoryEffort = `ALTER TABLE tm_preferences ADD COLUMN effort TEXT;`;
