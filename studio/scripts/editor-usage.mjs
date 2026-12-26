import { createHash } from "node:crypto";

// Old Hosts kept no history. Read only the structured fields of completed slot calls.
// An explicit acquire/release pair is necessary. Never infer completion from shell output or a note.
export function editorObservations(db) {
  const bySession = new Map();
  const saved = db.prepare("SELECT value FROM kv WHERE key='editor-usage.v1'").get();
  for (const event of JSON.parse(saved?.value ?? "[]")) {
    if (!bySession.has(event.sessionId)) bySession.set(event.sessionId, []);
    bySession.get(event.sessionId).push(event);
  }
  const legacy = db.prepare(`SELECT created_at, type,
    CASE WHEN json_valid(body ->> '$.input') THEN json_extract(body ->> '$.input','$.action') END action,
    CASE WHEN json_valid(body ->> '$.detail') THEN json_extract(body ->> '$.detail','$.state') END state,
    CASE WHEN json_valid(body ->> '$.detail') THEN json_extract(body ->> '$.detail','$.project') END project,
    CASE WHEN json_valid(body ->> '$.detail') THEN json_type(body ->> '$.detail','$.heldMs') END modern
    FROM items WHERE session_id=? AND created_at>=? AND created_at<=? AND (
      (type='tool' AND body ->> '$.name'='amo.unity_editor_slot' AND body ->> '$.status'='completed')
      OR (type='user' AND body ->> '$.id' LIKE 'i-unity-editor-slot-%' AND body ->> '$.delivery' IS NULL)
    ) ORDER BY created_at`);
  return (sessionId, taskId, start, end) => {
    const records = (bySession.get(sessionId) ?? []).filter(e => e.taskId === taskId &&
      (e.queuedAt ?? e.acquiredAt) >= start && e.endedAt <= end);
    let queuedAt, offeredAt, acquiredAt, project;
    for (const row of legacy.all(sessionId, new Date(start).toISOString(), new Date(end).toISOString())) {
      const at = Date.parse(row.created_at);
      if (row.type === "user") {
        if (queuedAt != null && acquiredAt == null) offeredAt = at;
      } else if (row.action === "acquire" && row.state === "queued") {
        if (row.project !== project || acquiredAt != null) queuedAt = offeredAt = acquiredAt = undefined;
        project = row.project;
        queuedAt ??= at;
      } else if (row.action === "acquire" && row.state === "acquired") {
        // New receipts already have authoritative timestamps, even after the bounded history rolls over.
        if (row.modern || (project && project !== row.project)) {
          queuedAt = offeredAt = acquiredAt = project = undefined;
          continue;
        }
        acquiredAt ??= at;
        project = row.project;
      } else if (row.action === "release" || row.action === "cancel") {
        if (row.action === "release" && row.state === "released" && acquiredAt != null && typeof project === "string" && project) {
          records.push({ provider: "unity-editor", resourceId: createHash("sha256").update(project).digest("hex"), taskId,
            queuedAt, offeredAt, acquiredAt, endedAt: at, endReason: "release", legacy: true });
        }
        queuedAt = offeredAt = acquiredAt = project = undefined;
      }
    }
    return records;
  };
}

function durations(rows, from, to) {
  return rows.map(row => to(row) - from(row)).filter(ms => Number.isFinite(ms) && ms >= 0).sort((a, b) => a - b);
}
const total = xs => xs.length ? xs.reduce((sum, n) => sum + n, 0) : null;
const median = xs => xs.length ? (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2 : null;

export function summarizeEditors(records) {
  const lanes = new Map();
  for (const row of records) {
    const key = JSON.stringify([row.provider, row.resourceId]);
    if (!lanes.has(key)) lanes.set(key, []);
    lanes.get(key).push(row);
  }
  return [...lanes.values()].map(rows => {
    const held = durations(rows, r => r.acquiredAt, r => r.endedAt);
    const wait = durations(rows, r => r.queuedAt, r => r.acquiredAt);
    const wake = durations(rows, r => r.offeredAt, r => r.acquiredAt);
    const tail = durations(rows, r => r.check?.resultAt, r => r.endedAt);
    const completed = rows.filter(r => r.endReason === "release" && r.check && (r.check.retestOutcome ?? r.check.outcome) === "passed");
    const success = durations(completed, r => r.acquiredAt, r => r.endedAt);
    const phase = (from, to) => median(durations(completed, from, to));
    const claimed = rows.filter(r => r.acquiredAt != null);
    // Compare disjoint waiting intervals. Legacy releases without observations
    // stay unknown instead of being charged to another card's Editor use.
    const waitByReasonMs = { occupied: 0, reserved: 0, checking: 0, playing: 0, compiling: 0, refreshing: 0, unsaved: 0, claimable: 0, offered: 0, unknown: 0 };
    for (const r of claimed) {
      const elapsed = r.acquiredAt - r.queuedAt;
      if (!Number.isFinite(elapsed) || elapsed <= 0) continue;
      const parts = Object.entries(r.waitMs ?? {});
      const valid = parts.every(([k,v]) => Object.hasOwn(waitByReasonMs, k) && Number.isFinite(v) && v >= 0);
      const known = valid ? parts.reduce((n, [,v]) => n + v, 0) : 0;
      if (!valid || known > elapsed) { waitByReasonMs.unknown += elapsed; continue; }
      for (const [k,v] of parts) waitByReasonMs[k] += v;
      waitByReasonMs.unknown += elapsed - known;
    }
    const count = reason => rows.filter(r => r.endReason === reason).length;
    return {
      provider: rows[0].provider, resourceId: rows[0].resourceId,
      attempts: rows.length, legacyPairs: rows.filter(r => r.legacy).length, holds: held.length,
      repeatHolds: claimed.length - new Set(claimed.map(r => r.taskId)).size,
      waits: wait.length, totalWaitMs: total(wait), medianWaitMs: median(wait), medianWakeToClaimMs: median(wake),
      waitByReasonMs, maxWaitMs: wait.at(-1) ?? null, p90WaitMs: wait[Math.ceil(wait.length * 0.9) - 1] ?? null,
      successfulRuns: success.length, medianSuccessfulHeldMs: median(success), maxSuccessfulHeldMs: success.at(-1) ?? null,
      medianBaselineMs: phase(r => r.acquiredAt, r => r.timings?.preparedAt),
      medianPreparationMs: phase(r => r.timings?.preparedAt, r => r.timings?.boundAt - (r.timings?.compileMs ?? 0)),
      medianFailedCommandMs: median(durations(rows.filter(r => (r.check?.retestOutcome ?? r.check?.outcome) === "failed"), () => 0, r => r.timings?.commandMs)),
      medianCommandMs: phase(() => 0, r => r.timings?.commandMs),
      compilationCount: rows.filter(r => Number.isFinite(r.timings?.compileMs)).length,
      medianCompileMs: phase(() => 0, r => r.timings?.compileMs),
      medianCaseMs: phase(() => 0, r => r.timings?.caseMs),
      medianReleaseTailMs: phase(r => r.check?.retestResultAt ?? r.check?.resultAt, r => r.endedAt),
      totalHeldMs: total(held), medianHeldMs: median(held), p90HeldMs: held[Math.ceil(held.length * 0.9) - 1] ?? null,
      reported: tail.length, medianAfterResultMs: median(tail), retests: rows.filter(r => r.check?.retestAt != null).length,
      timeouts: count("timeout"), undelivered: count("undelivered"), cancelled: count("cancel"), invalidated: count("invalidated"),
    };
  });
}
