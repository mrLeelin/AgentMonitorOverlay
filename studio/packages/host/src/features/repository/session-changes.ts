import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  GIT_EMPTY_TREE,
  isObjectId,
  rangeBase,
  recordedFileEdits,
  scriptTargets,
  scriptWritePattern,
  type FileDiff,
  type GitChangedFile,
  type Id,
  type Session,
  type SessionChangeFile,
  type SessionChangeScript,
  type SessionChangesResponse,
  type SessionChangesScope,
  type SessionGitRange,
} from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { SESSION_GIT_BASE_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import { hasCommit, isRepoCaseInsensitive, probeGitHead, readChangesForPaths, readStatus, readTrackedNameStatus } from "./git.js";

export type SessionGitBaseState = "commit" | "empty-repo" | "non-git" | "unavailable" | "pending";

export interface SessionGitSegment {
  cwd: string;
  /** Inclusive SessionItem.seq where this working directory started taking effect. */
  fromSeq: number;
  /** ISO timestamp when this session entered this working directory (used to order task-scope baselines). */
  startedAt: string;
  state: SessionGitBaseState;
  head: string | null;
}

interface StoredGitState {
  segments: SessionGitSegment[];
}

const sameDirKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
const normSlash = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
const foldKey = (p: string) => normSlash(p).toLowerCase();
const patchLines = (diff: string) => diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
const isRawAddition = (change: FileDiff["change"], lines: readonly string[]) => change === "add" && !lines.some((line) => /^[-+@]/.test(line));

async function canonicalDir(dir: string): Promise<string> {
  return realpath(dir).catch(() => resolve(dir));
}

function effectiveSessionDir(store: Store, session: Session): string | null {
  return session.cwd ?? store.getWorkspace(session.workspaceId)?.path ?? null;
}

/** Reads stored per-worktree segments (supporting both the segmented format and legacy `{ head, cwd }`). */
export function readSessionGitSegments(store: Store, sessionId: Id): SessionGitSegment[] {
  try {
    const raw = store.getKv(SESSION_GIT_BASE_PREFIX + sessionId)?.value;
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { segments?: unknown; head?: unknown; cwd?: unknown };
    if (Array.isArray(parsed.segments)) {
      return parsed.segments
        .filter(
          (s): s is { cwd: string; fromSeq: number; startedAt?: unknown; state: SessionGitBaseState; head: string | null } =>
            !!s &&
            typeof s === "object" &&
            typeof (s as { cwd?: unknown }).cwd === "string" &&
            !!(s as { cwd?: string }).cwd &&
            typeof (s as { fromSeq?: unknown }).fromSeq === "number" &&
            Number.isFinite((s as { fromSeq?: number }).fromSeq) &&
            ((s as { state?: unknown }).state === "commit" ||
              (s as { state?: unknown }).state === "empty-repo" ||
              (s as { state?: unknown }).state === "non-git" ||
              (s as { state?: unknown }).state === "unavailable" ||
              (s as { state?: unknown }).state === "pending") &&
            ((s as { head?: unknown }).head === null || (typeof (s as { head?: unknown }).head === "string" && isObjectId((s as { head?: string }).head))),
        )
        .map((s) => ({
          cwd: s.cwd,
          fromSeq: s.fromSeq,
          startedAt: typeof s.startedAt === "string" && s.startedAt ? s.startedAt : "",
          state: s.state,
          head: s.head,
        }));
    }
    if (typeof parsed.head === "string" && isObjectId(parsed.head) && typeof parsed.cwd === "string" && parsed.cwd) {
      return [{ cwd: parsed.cwd, fromSeq: 0, startedAt: "", state: "commit", head: parsed.head }];
    }
  } catch {
    // Ignore malformed or closed-store reads.
  }
  return [];
}

/** Convenience helper returning the latest segment for a session, if any. */
export function readSessionGitBase(store: Store, sessionId: Id): SessionGitSegment | null {
  const segs = readSessionGitSegments(store, sessionId);
  return segs.at(-1) ?? null;
}

function writeSessionGitSegments(store: Store, sessionId: Id, segments: SessionGitSegment[]): void {
  store.setKv(SESSION_GIT_BASE_PREFIX + sessionId, JSON.stringify({ segments } satisfies StoredGitState));
}

/**
 * Synchronously seeds a `pending` initial worktree segment when a new local session is created (P1-A).
 * Prevents a race where the first message/event lands before the async Git probe finishes.
 */
export function recordInitialPendingSegment(store: Store, session: Session): void {
  if (session.runtime === "remote") return;
  const dir = effectiveSessionDir(store, session);
  if (!dir || !isAbsolute(dir)) return;
  if (readSessionGitSegments(store, session.id).length > 0) return;
  writeSessionGitSegments(store, session.id, [{ cwd: dir, fromSeq: 0, startedAt: session.createdAt, state: "pending", head: null }]);
}

/**
 * Records an atomic worktree boundary inside the same SQLite transaction that updates `session.cwd` (P0-1).
 * Ensures edits from the previous working tree are never re-interpreted against the new working tree.
 */
export function recordWorktreeBoundary(store: Store, sessionId: Id, oldCwd: string | null, newCwd: string, switchedAt = new Date().toISOString()): void {
  const existing = readSessionGitSegments(store, sessionId);
  const nextSeq = store.lastItemSeq(sessionId) + 1;
  const segments: SessionGitSegment[] = [...existing];
  if (!segments.length && oldCwd) {
    const createdAt = store.getSession(sessionId)?.createdAt ?? "";
    segments.push({ cwd: oldCwd, fromSeq: 0, startedAt: createdAt, state: "unavailable", head: null });
  }
  segments.push({ cwd: newCwd, fromSeq: nextSeq, startedAt: switchedAt, state: "pending", head: null });
  writeSessionGitSegments(store, sessionId, segments);
}

/**
 * Captures the starting Git HEAD (or empty-repo / non-git / unavailable state) for a local session's current working tree.
 * - Backfills an existing `pending` segment even if initial items arrived during async probing (P1-A).
 * - Never fabricates a starting commit for pre-existing legacy sessions that have no segments and already have items.
 * - Never throws or blocks execution.
 */
export async function captureSessionGitBase(
  store: Store,
  session: Session,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<string | null> {
  if (session.runtime === "remote") return null;
  const dir = effectiveSessionDir(store, session);
  if (!dir || !isAbsolute(dir)) return null;

  const existing = readSessionGitSegments(store, session.id);
  const last = existing.at(-1);
  if (!options.force) {
    if (last && sameDirKey(last.cwd) === sameDirKey(dir) && last.state !== "pending") {
      return last.state === "commit" ? last.head : last.state === "empty-repo" ? GIT_EMPTY_TREE : null;
    }
    // Pre-existing legacy session (no segments at all) with recorded items: do not invent a mid-history baseline.
    if (!existing.length && store.lastItemSeq(session.id) > 0) return null;
  }

  const probed = await probeGitHead(dir, options.timeoutMs);
  try {
    const live = store.getSession(session.id);
    if (!live) return null;
    const liveDir = effectiveSessionDir(store, live);
    if (!liveDir || sameDirKey(liveDir) !== sameDirKey(dir)) return null;

    const current = readSessionGitSegments(store, session.id);
    const tail = current.at(-1);
    const matchesTail = !!tail && sameDirKey(tail.cwd) === sameDirKey(dir);
    if (!options.force && matchesTail && tail.state !== "pending") {
      return tail.state === "commit" ? tail.head : tail.state === "empty-repo" ? GIT_EMPTY_TREE : null;
    }
    if (!options.force && !current.length && store.lastItemSeq(session.id) > 0) return null;

    const updatedSeg: SessionGitSegment = {
      cwd: dir,
      fromSeq: matchesTail ? tail.fromSeq : current.length ? store.lastItemSeq(session.id) + 1 : 0,
      startedAt: matchesTail ? tail.startedAt || live.createdAt : current.length ? new Date().toISOString() : live.createdAt,
      state: probed.state,
      head: probed.head,
    };
    const nextSegments = matchesTail ? [...current.slice(0, -1), updatedSeg] : [...current, updatedSeg];
    writeSessionGitSegments(store, session.id, nextSegments);
    return probed.state === "commit" ? probed.head : probed.state === "empty-repo" ? GIT_EMPTY_TREE : null;
  } catch {
    return null;
  }
}

function normalizePath(rawPath: string, resolveBase: string, root: string, rootReal: string): { path: string; outsideRoot: boolean } {
  const full = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolveBase, rawPath);
  for (const anchor of rootReal !== root ? [root, rootReal] : [root]) {
    const rel = relative(anchor, full);
    if (rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) {
      return { path: rel.split(sep).join("/"), outsideRoot: false };
    }
  }
  return { path: rawPath, outsideRoot: true };
}

function segmentForSeq(segments: readonly SessionGitSegment[], seq: number): SessionGitSegment | null {
  let active: SessionGitSegment | null = null;
  for (const seg of segments) {
    if (seg.fromSeq <= seq) active = seg;
    else break;
  }
  return active;
}

interface OrderedPatch {
  createdAt: string;
  seq: number;
  diff: FileDiff;
  added: number;
  removed: number;
}

interface OrderedScript {
  createdAt: string;
  seq: number;
  script: SessionChangeScript;
}

interface WorkingEntry {
  path: string;
  outsideRoot: boolean;
  confirmed: boolean;
  patches: OrderedPatch[];
  scripts: OrderedScript[];
  sessionIds: Set<Id>;
}

/**
 * Always preserves exact path casing and separates inside-root vs outside-root namespaces (P0-B).
 * Case-insensitive matching is deferred strictly to Git lookup when the repository itself is case-insensitive and unique.
 */
function exactEntryKey(path: string, outsideRoot: boolean): string {
  const normalized = outsideRoot ? path : normSlash(path);
  return `${outsideRoot ? "out" : "in"}:${normalized}`;
}

async function collectRecorded(
  store: Store,
  sessions: readonly Session[],
  root: string,
  rootReal: string,
  resolveDir: (dir: string) => Promise<string>,
): Promise<Map<string, WorkingEntry>> {
  const entries = new Map<string, WorkingEntry>();
  const rootKey = sameDirKey(rootReal);

  const ensure = (rawPath: string, resolveBase: string, sessionId: Id): WorkingEntry => {
    const { path, outsideRoot } = normalizePath(rawPath, resolveBase, root, rootReal);
    const key = exactEntryKey(path, outsideRoot);
    let entry = entries.get(key);
    if (!entry) {
      entry = { path, outsideRoot, confirmed: false, patches: [], scripts: [], sessionIds: new Set() };
      entries.set(key, entry);
    }
    entry.sessionIds.add(sessionId);
    return entry;
  };

  for (const session of sessions) {
    const segments = readSessionGitSegments(store, session.id);
    const fallbackDir = effectiveSessionDir(store, session) ?? root;
    const allItems = store.listChangeItems(session.id);

    // Filter items strictly to those executed while the session was on this working tree.
    const items = [];
    for (const item of allItems) {
      const seg = segmentForSeq(segments, item.seq);
      const itemDir = seg ? seg.cwd : fallbackDir;
      if (sameDirKey(await resolveDir(itemDir)) === rootKey) items.push(item);
    }

    // 1. Confirmed edits (native edit tools + live-observed scriptWrites with result === "changed").
    // Both native edits and script-writes.ts store paths relative to the session root (never item.cwd).
    for (const item of items) {
      for (const f of recordedFileEdits(item)) {
        const entry = ensure(f.path, root, session.id);
        entry.confirmed = true;
        let added = f.added;
        if (!added && f.change === "add" && f.diff) {
          const lines = patchLines(f.diff);
          if (isRawAddition(f.change, lines)) added = lines.length;
        }
        const normalizedDiff: FileDiff = f.path === entry.path ? f : { ...f, path: entry.path };
        entry.patches.push({ createdAt: item.createdAt, seq: item.seq, diff: normalizedDiff, added, removed: f.removed });
      }
    }

    // Build unique name map for historical shell stdout matching (same heuristic as UI sessionReviewChanges).
    const uniqueByKey = new Map<string, WorkingEntry | null>();
    for (const entry of entries.values()) {
      if (entry.outsideRoot) continue;
      const p = foldKey(entry.path);
      for (const k of new Set([p, p.split("/").pop()!])) uniqueByKey.set(k, uniqueByKey.has(k) ? null : entry);
    }

    // 2. Shell script records & unconfirmed leads.
    // Observed `scriptWrites` are already relative to `root`; inferred `scriptTargets` are relative to `item.cwd`.
    for (const item of items) {
      if (item.type !== "tool" || item.name !== "shell" || (!item.scriptWrites && (item.status !== "completed" || item.exitCode))) continue;
      const command = item.input || item.summary;
      if (!item.scriptWrites && !scriptWritePattern.test(command)) continue;
      const seen = new Set<string>();
      const observed = !!item.scriptWrites;
      const resolveBase = observed ? root : item.cwd ? resolve(root, item.cwd) : root;
      const writes = item.scriptWrites ?? scriptTargets(command, item.cwd).map((path) => ({ path, result: undefined }));
      for (const { path, result } of writes) {
        if (result === "unchanged") continue;
        const entry = ensure(path, resolveBase, session.id);
        // NOTE: Unconfirmed script writes (conflict, unavailable, inferred) never set `entry.confirmed = true`.
        const key = exactEntryKey(entry.path, entry.outsideRoot);
        if (!seen.has(key)) {
          entry.scripts.push({
            createdAt: item.createdAt,
            seq: item.seq,
            script: { id: item.id, sessionId: session.id, createdAt: item.createdAt, command, ...(result ? { result } : {}) },
          });
          seen.add(key);
        }
      }
      if (observed || !item.detail || seen.size) continue;
      const source = foldKey(command);
      for (const line of item.detail.split("\n")) {
        const entry = uniqueByKey.get(foldKey(line.trim()));
        if (!entry) continue;
        const key = exactEntryKey(entry.path, entry.outsideRoot);
        if (seen.has(key) || !source.includes(foldKey(entry.path).split("/").pop()!)) continue;
        seen.add(key);
        entry.sessionIds.add(session.id);
        entry.scripts.push({
          createdAt: item.createdAt,
          seq: item.seq,
          script: { id: item.id, sessionId: session.id, createdAt: item.createdAt, command },
        });
      }
    }
  }
  return entries;
}

async function otherTaskTouches(
  store: Store,
  session: Session,
  root: string,
  rootReal: string,
  targetExact: ReadonlySet<string>,
  targetFolded: ReadonlySet<string>,
  caseInsensitive: boolean,
  resolveDir: (dir: string) => Promise<string>,
): Promise<{ exact: Map<string, Set<string>>; folded: Map<string, Set<string>> }> {
  const exact = new Map<string, Set<string>>();
  const folded = new Map<string, Set<string>>();
  if (!targetExact.size) return { exact, folded };
  const rootKey = sameDirKey(rootReal);

  for (const other of store.listWorkspaceSessionsWithEdits(session.workspaceId)) {
    if (session.taskId ? other.taskId === session.taskId : other.id === session.id) continue;
    const segments = readSessionGitSegments(store, other.id);
    const fallbackDir = effectiveSessionDir(store, other);
    if (!fallbackDir) continue;
    if (segments.length) {
      let touchesRoot = false;
      for (const seg of segments) {
        if (sameDirKey(await resolveDir(seg.cwd)) === rootKey) {
          touchesRoot = true;
          break;
        }
      }
      if (!touchesRoot) continue;
    } else if (sameDirKey(await resolveDir(fallbackDir)) !== rootKey) {
      continue;
    }

    let label: string | undefined;

    for (const item of store.listEditItems(other.id, false)) {
      const seg = segmentForSeq(segments, item.seq);
      const itemDir = seg ? seg.cwd : fallbackDir;
      if (sameDirKey(await resolveDir(itemDir)) !== rootKey) continue;
      for (const f of recordedFileEdits(item)) {
        const { path, outsideRoot } = normalizePath(f.path, root, root, rootReal);
        if (outsideRoot) continue;
        const norm = normSlash(path);
        const low = norm.toLowerCase();
        if (!targetExact.has(norm) && !(caseInsensitive && targetFolded.has(low))) continue;
        // Most historical sessions share no files. Only resolve a task for an actual match.
        if (!label) {
          const owner = other.taskId ? store.getTask(other.taskId) : undefined;
          const baseLabel = owner?.title?.trim() || other.title?.trim() || (owner ? `任务 ${owner.id.slice(-6)}` : `会话 ${other.id.slice(-6)}`);
          label = owner?.archivedAt ? `${baseLabel}（已归档）` : baseLabel;
        }
        if (targetExact.has(norm)) {
          let set = exact.get(norm);
          if (!set) exact.set(norm, (set = new Set()));
          set.add(label);
        }
        if (caseInsensitive && targetFolded.has(low)) {
          let set = folded.get(low);
          if (!set) folded.set(low, (set = new Set()));
          set.add(label);
        }
      }
    }
  }
  return { exact, folded };
}

function finalizeRecorded(entry: WorkingEntry): SessionChangeFile["recorded"] {
  const orderedPatches = [...entry.patches].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq);
  const orderedScripts = [...entry.scripts].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq);
  const seenScripts = new Set<string>();
  const scripts: SessionChangeScript[] = [];
  for (const s of orderedScripts) {
    if (seenScripts.has(s.script.id)) continue;
    seenScripts.add(s.script.id);
    scripts.push(s.script);
  }
  let added = 0;
  let removed = 0;
  for (const p of orderedPatches) {
    added += p.added;
    removed += p.removed;
  }
  const patches = orderedPatches.map((p) => p.diff);
  const change: "add" | "delete" | "update" =
    patches.length === 0
      ? "update"
      : patches.at(-1)!.change === "delete"
        ? "delete"
        : patches[0]!.change === "add"
          ? "add"
          : "update";
  return { change, added, removed, edits: patches.length, patches, scripts };
}

function mergeWorkingEntries(into: WorkingEntry, from: WorkingEntry): void {
  into.outsideRoot = into.outsideRoot && from.outsideRoot;
  into.confirmed = into.confirmed || from.confirmed;
  into.patches.push(...from.patches);
  into.scripts.push(...from.scripts);
  for (const id of from.sessionIds) into.sessionIds.add(id);
}

function addFolded<T>(map: Map<string, T[]>, key: string, value: T): void {
  const lower = key.toLowerCase();
  const list = map.get(lower);
  if (list) list.push(value);
  else map.set(lower, [value]);
}

/**
 * Looks up a Git entry by exact path first; falls back to case-insensitive match ONLY when:
 * 1. Git reports the repository is case-insensitive (`core.ignorecase === true`),
 * 2. Both the Git candidate and the recorded entries are unique under case folding (no Foo.cs + foo.cs collision).
 */
function lookupGit<T>(
  path: string,
  exact: ReadonlyMap<string, T>,
  folded: ReadonlyMap<string, T[]>,
  caseInsensitive: boolean,
  recordedFoldCounts: ReadonlyMap<string, number>,
): T | undefined {
  const direct = exact.get(path);
  if (direct !== undefined) return direct;
  if (!caseInsensitive) return undefined;
  const low = path.toLowerCase();
  if ((recordedFoldCounts.get(low) ?? 0) > 1) return undefined;
  const matches = folded.get(low);
  return matches && matches.length === 1 ? matches[0] : undefined;
}

export async function readSessionChanges(
  store: Store,
  sessionId: Id,
  options: { scope: SessionChangesScope; gitRange: SessionGitRange },
): Promise<SessionChangesResponse> {
  const session = store.getSession(sessionId);
  if (!session) throw new HostError("not_found", `session ${sessionId} not found`);
  const workspace = store.getWorkspace(session.workspaceId);
  if (!workspace) throw new HostError("not_found", `workspace ${session.workspaceId} not found`);

  const root = session.cwd ?? workspace.path;
  const dirCache = new Map<string, string>();
  const resolveDir = async (dir: string): Promise<string> => {
    let real = dirCache.get(dir);
    if (!real) {
      real = await canonicalDir(dir);
      dirCache.set(dir, real);
    }
    return real;
  };
  const rootReal = await resolveDir(root);
  const rootKey = sameDirKey(rootReal);

  // Same-directory local sessions of the same task.
  let sameDirTaskSessions: Session[] = [session];
  if (session.taskId) {
    const candidates = store.listSessions({ taskId: session.taskId }).filter((s) => s.workspaceId === session.workspaceId && s.runtime !== "remote");
    const matched: Session[] = [];
    for (const s of candidates) {
      const segs = readSessionGitSegments(store, s.id);
      if (segs.length) {
        let hit = false;
        for (const seg of segs) {
          if (sameDirKey(await resolveDir(seg.cwd)) === rootKey) {
            hit = true;
            break;
          }
        }
        if (hit) matched.push(s);
      } else {
        const dir = effectiveSessionDir(store, s);
        if (dir && sameDirKey(await resolveDir(dir)) === rootKey) matched.push(s);
      }
    }
    if (matched.length) sameDirTaskSessions = matched;
  }

  const effectiveScope: SessionChangesScope = options.scope === "task" && session.taskId ? "task" : "session";
  const includedSessions = effectiveScope === "task" ? sameDirTaskSessions : [session];

  const entries = await collectRecorded(store, includedSessions, root, rootReal, resolveDir);

  // Determine starting Git baseline by the earliest actual entry time into `root` (P1-I).
  // If any session working in `root` lacks a recorded baseline and entered earliest (or before the earliest recorded segment),
  // refuse to fabricate a misleading partial baseline.
  let rawBase: { state: "commit" | "empty-repo"; sha: string } | null = null;
  if (effectiveScope === "session") {
    const segs = readSessionGitSegments(store, session.id);
    const matching: SessionGitSegment[] = [];
    for (const seg of segs) {
      if (sameDirKey(await resolveDir(seg.cwd)) === rootKey) matching.push(seg);
    }
    const chosen = matching.at(-1);
    if (chosen?.state === "commit" && chosen.head) rawBase = { state: "commit", sha: chosen.head };
    else if (chosen?.state === "empty-repo") rawBase = { state: "empty-repo", sha: GIT_EMPTY_TREE };
  } else {
    type CandidateBase = { enteredAt: string; seg: SessionGitSegment | null };
    const candidates: CandidateBase[] = [];
    for (const s of includedSessions) {
      const segs = readSessionGitSegments(store, s.id);
      if (!segs.length) {
        candidates.push({ enteredAt: s.createdAt, seg: null });
        continue;
      }
      for (const seg of segs) {
        if (sameDirKey(await resolveDir(seg.cwd)) === rootKey) {
          candidates.push({ enteredAt: seg.startedAt || s.createdAt, seg });
        }
      }
    }
    candidates.sort((a, b) => a.enteredAt.localeCompare(b.enteredAt));
    const earliest = candidates[0]?.seg ?? null;
    if (earliest?.state === "commit" && earliest.head) rawBase = { state: "commit", sha: earliest.head };
    else if (earliest?.state === "empty-repo") rawBase = { state: "empty-repo", sha: GIT_EMPTY_TREE };
  }

  const confirmedInside = [...entries.values()].filter((e) => e.confirmed && !e.outsideRoot);
  const recordedFoldCounts = new Map<string, number>();
  for (const e of entries.values()) {
    if (e.outsideRoot) continue;
    const low = e.path.toLowerCase();
    recordedFoldCounts.set(low, (recordedFoldCounts.get(low) ?? 0) + 1);
  }

  const gitStatus = await readStatus(root);
  // Don't start any additional Git processes for a non-repository.
  const [caseInsensitive, baseExists] = gitStatus.repo ? await Promise.all([
    isRepoCaseInsensitive(root), rawBase ? hasCommit(root, rawBase.sha) : false,
  ]) : [false, false];

  const targetExact = new Set(confirmedInside.map((e) => normSlash(e.path)));
  const targetFolded = new Set(confirmedInside.map((e) => e.path.toLowerCase()));

  let baseCommit: string | null = null;
  let baseState: "commit" | "empty-repo" | "missing" = "missing";
  let effectiveGitRange: SessionGitRange = "working";
  let diffBase: string | null = null;
  let diffRange: "working" | "branch" = "working";

  const exactByPath = new Map<string, GitChangedFile>();
  const foldedByPath = new Map<string, GitChangedFile[]>();
  const exactByOldPath = new Map<string, GitChangedFile>();
  const foldedByOldPath = new Map<string, GitChangedFile[]>();

  if (gitStatus.repo) {
    if (rawBase && baseExists) {
      baseCommit = rawBase.sha;
      baseState = rawBase.state;
    }
    effectiveGitRange = options.gitRange === "since-start" && baseCommit ? "since-start" : "working";
    diffRange = effectiveGitRange === "since-start" ? "branch" : "working";
  }

  const statusForRange = effectiveGitRange === "since-start" ? { ...gitStatus, mergeBase: baseCommit } : gitStatus;
  if (gitStatus.repo) diffBase = rangeBase(diffRange, statusForRange);
  const [trackedList, othersByFile] = await Promise.all([
    gitStatus.repo && confirmedInside.length ? readTrackedNameStatus(root, diffRange, statusForRange) : null,
    otherTaskTouches(store, session, root, rootReal, targetExact, targetFolded, caseInsensitive, resolveDir),
  ]);

  if (gitStatus.repo) {
    if (confirmedInside.length > 0) {
      // 1. Cheap tracked-only `--name-status` to discover renames and exact Git casing without scanning untracked files.
      // 2. Keep `[oldPath, newPath]` rename pairs as atomic path groups so chunking never splits a rename (P1-E).
      const pathGroups: string[][] = [];
      const covered = new Set<string>();

      if (trackedList) {
        const trackedExact = new Map<string, { path: string; oldPath?: string }>();
        const trackedFolded = new Map<string, { path: string; oldPath?: string }[]>();
        const trackedOldExact = new Map<string, { path: string; oldPath?: string }>();
        const trackedOldFolded = new Map<string, { path: string; oldPath?: string }[]>();
        for (const t of trackedList) {
          trackedExact.set(t.path, t);
          addFolded(trackedFolded, t.path, t);
          if (t.oldPath) {
            trackedOldExact.set(t.oldPath, t);
            addFolded(trackedOldFolded, t.oldPath, t);
          }
        }
        const addedPairs = new Set<string>();
        const addGroup = (paths: string[]) => {
          const unique = [...new Set(paths)];
          const key = unique.join("\0");
          if (addedPairs.has(key)) return;
          addedPairs.add(key);
          pathGroups.push(unique);
          for (const p of unique) covered.add(p);
        };
        for (const e of confirmedInside) {
          const hit = lookupGit(e.path, trackedExact, trackedFolded, caseInsensitive, recordedFoldCounts);
          if (hit) addGroup(hit.oldPath ? [hit.oldPath, hit.path] : [hit.path]);
          const renamed = lookupGit(e.path, trackedOldExact, trackedOldFolded, caseInsensitive, recordedFoldCounts);
          if (renamed) addGroup(renamed.oldPath ? [renamed.oldPath, renamed.path] : [renamed.path]);
        }
      }

      for (const e of confirmedInside) {
        if (!covered.has(e.path)) pathGroups.push([e.path]);
      }

      const targeted = await readChangesForPaths(root, diffRange, statusForRange, pathGroups);
      for (const f of targeted) {
        exactByPath.set(f.path, f);
        addFolded(foldedByPath, f.path, f);
        if (f.oldPath) {
          exactByOldPath.set(f.oldPath, f);
          addFolded(foldedByOldPath, f.oldPath, f);
        }
      }
    }
  }

  // Pair each recorded file with its Git net change; never guess when a renamed path was also recreated (P1-C).
  const merged = new Map<string, { entry: WorkingEntry; git?: GitChangedFile; ambiguityNote?: string }>();
  for (const entry of entries.values()) {
    let gitFile: GitChangedFile | undefined;
    let ambiguityNote: string | undefined;

    if (entry.confirmed && !entry.outsideRoot && gitStatus.repo) {
      const byPath = lookupGit(entry.path, exactByPath, foldedByPath, caseInsensitive, recordedFoldCounts);
      const byOld = lookupGit(entry.path, exactByOldPath, foldedByOldPath, caseInsensitive, recordedFoldCounts);
      if (byPath && byOld && byPath.path !== byOld.path) {
        // Rename + another file at the old path (e.g. `R100 a.ts -> b.ts` plus `?? a.ts`): always flag ambiguity.
        ambiguityNote = `原路径「${entry.path}」已重命名为「${byOld.path}」，同时工作区存在同名文件「${byPath.path}」，无法安全判定 Git 归属，请切到「编辑过程」核对。`;
      } else {
        gitFile = byPath ?? byOld;
      }
    }

    const finalPath = gitFile ? gitFile.path : entry.path;
    const finalKey = exactEntryKey(finalPath, entry.outsideRoot);
    const prev = merged.get(finalKey);
    if (prev) {
      mergeWorkingEntries(prev.entry, entry);
      if (gitFile && !prev.git) prev.git = gitFile;
      if (ambiguityNote && !prev.ambiguityNote) prev.ambiguityNote = ambiguityNote;
    } else {
      merged.set(finalKey, {
        entry: { ...entry, path: finalPath },
        ...(gitFile ? { git: gitFile } : {}),
        ...(ambiguityNote ? { ambiguityNote } : {}),
      });
    }
  }

  const files: SessionChangeFile[] = [...merged.values()]
    .map(({ entry, git, ambiguityNote }) => {
      const recorded = finalizeRecorded(entry);
      const unconfirmed = !entry.confirmed || !!ambiguityNote;
      const others = new Set<string>();
      if (!entry.outsideRoot) {
        const candidates = [entry.path, ...(git?.oldPath ? [git.oldPath] : [])];
        for (const p of candidates) {
          for (const label of othersByFile.exact.get(normSlash(p)) ?? []) others.add(label);
          if (caseInsensitive && (recordedFoldCounts.get(p.toLowerCase()) ?? 0) <= 1) {
            for (const label of othersByFile.folded.get(p.toLowerCase()) ?? []) others.add(label);
          }
        }
      }
      const gitClean = gitStatus.repo && !entry.outsideRoot && !unconfirmed && !git;
      return {
        path: entry.path,
        recorded,
        ...(git && !unconfirmed ? { git } : {}),
        ...(gitClean ? { gitClean: true } : {}),
        ...(entry.outsideRoot ? { outsideRoot: true } : {}),
        ...(unconfirmed ? { unconfirmed: true } : {}),
        ...(ambiguityNote ? { ambiguityNote } : {}),
        ...(others.size ? { otherTasks: [...others] } : {}),
        sessionIds: [...entry.sessionIds],
      };
    })
    .sort((a, b) => {
      const x = a.path.toLowerCase();
      const y = b.path.toLowerCase();
      return x < y ? -1 : x > y ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });

  return {
    sessionId: session.id,
    taskId: session.taskId,
    workspaceId: session.workspaceId,
    root,
    ...(session.cwd ? { worktreeSessionId: session.id } : {}),
    scope: effectiveScope,
    taskSessionCount: sameDirTaskSessions.length,
    gitRange: effectiveGitRange,
    gitStatus,
    baseCommit,
    baseState,
    diffBase,
    diffRange,
    files,
  };
}
