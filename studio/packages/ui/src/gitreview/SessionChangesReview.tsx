import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  composeGitReviewMessage,
  GIT_EMPTY_TREE,
  type GitChangedFile,
  type GitFileDiff,
  type GitReviewComment,
  type SessionChangeFile,
  type SessionChangesResponse,
  type SessionChangesScope,
  type SessionGitRange,
  type Workspace,
} from "@amo-studio/protocol";
import { call, copyText, HostApiError, type HostLink } from "../host/client.js";
import { sessionReviewChanges } from "../files/changes.js";
import { fileName } from "../files/paths.js";
import { useFitWidth } from "../lib/fitWidth.js";
import { readStored, writeStored } from "../lib/stored.js";
import { showToast } from "../lib/toast.js";
import { TitleMark, WindowControls } from "../shell/WindowControls.js";
import { openViewer } from "../viewer/open.js";
import { captureAnchor, restoreAnchor, type ViewAnchor } from "./anchor.js";
import { DiffCache, type DiffRequest } from "./diffcache.js";
import { DiffView } from "./DiffView.js";
import { dropDraft, newDraftKey } from "./drafts.js";
import { FileList, FileListHead, Splitter, useFileFolders } from "./FileList.js";
import { fileOrder, type ListLayout } from "./filetree.js";
import { FindBar } from "./FindBar.js";
import { DIFF_LAYOUTS, nextDiffLayout, type DiffLayout } from "./layouts.js";
import { changeStarts, countLabel, diffRows as gitDiffRows, STATUS_NAME, step, type DiffMode, type DiffRow } from "./logic.js";
import { markRuns, pairKinds, rowKinds } from "./overview.js";
import { OverviewRuler } from "./OverviewRuler.js";
import { revealRow } from "./reveal.js";
import { diffText, typingIn, useSelectAll } from "./selectAll.js";
import { splitRows } from "./splitview.js";
import { diffTokensFor, useDiffTokens, useRecordedTokens } from "./tokens.js";
import { recordedDiffRows, turnDiff } from "./turnDiff.js";
import { useReviewDrag } from "./useReviewDrag.js";

type SessionComment = GitReviewComment & { rowKey: string; contextKey: string };
type ViewMode = "git" | "recorded";

interface ChromeMeta {
  taskId: string | null;
  taskSessionCount: number;
  isGitRepo: boolean;
  branch: string | null;
  gitRoot?: string;
  baseCommit: string | null;
  baseState?: "commit" | "empty-repo" | "missing";
  worktreeSessionId?: string;
  root: string;
}

interface GitDiffLoadState {
  status: "idle" | "loading" | "ready" | "error";
  epoch: number;
  reqKey: string;
  diff: GitFileDiff | null;
  error?: string;
}

const LIST_LAYOUT_KEY = "amo.gitreview.recorded.layout";
const MODES: { id: DiffMode; label: string; key: string }[] = [
  { id: "changes", label: "只看改动", key: "A" },
  { id: "full", label: "完整文件", key: "D" },
];
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "");
const baseLabelOf = (baseCommit: string | null, baseState?: "commit" | "empty-repo" | "missing") =>
  baseState === "empty-repo" || baseCommit === GIT_EMPTY_TREE ? "空仓库起点" : short(baseCommit);

function recordedAsGitFile(f: SessionChangeFile): GitChangedFile {
  return {
    path: f.path,
    status: f.recorded.change === "add" ? "added" : f.recorded.change === "delete" ? "deleted" : "modified",
    additions: f.recorded.added,
    deletions: f.recorded.removed,
    binary: false,
  };
}

/**
 * Session/task scoped changes review (2026-12-22):
 * Keeps the file list strictly scoped to files touched by this session (or its whole task on the same worktree),
 * while defaulting to merged Git net diffs inside Git repositories. Supports switching between 未提交 / 自开始至今
 * and falling back to per-edit history ("编辑过程") or non-Git records.
 */
export function SessionChangesReview({
  link,
  workspace,
  sessionId,
  file,
  nonce,
  canSendToSession = false,
}: {
  link: HostLink;
  workspace: Workspace;
  sessionId: string;
  file: string | null;
  nonce: string;
  canSendToSession?: boolean;
}) {
  const [scope, setScope] = useState<SessionChangesScope>("session");
  const [gitRange, setGitRange] = useState<SessionGitRange>("working");
  const [viewMode, setViewMode] = useState<ViewMode>("git");
  const [mode, setModeState] = useState<DiffMode>("changes");
  const [layout, setLayoutState] = useState<DiffLayout>("unified");
  const [listLayout, setListLayout] = useState<ListLayout>(() => (readStored(LIST_LAYOUT_KEY) === "tree" ? "tree" : "flat"));
  const [width, setWidth] = useState(300);

  const [reload, setReload] = useState(0);
  // Monotonic request ID prevents rapid A -> B -> A round-trips from reviving stale responses when the new A fails (P1-H).
  const requestSeqRef = useRef(0);
  const [loaded, setLoaded] = useState<{ reqId: number; response: SessionChangesResponse } | null>(null);
  const [activeReqId, setActiveReqId] = useState(0);
  const [chromeMeta, setChromeMeta] = useState<ChromeMeta | null>(null);
  const [listEpoch, setListEpoch] = useState(0);
  const listEpochRef = useRef(listEpoch);
  listEpochRef.current = listEpoch;
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<string | null>(file);
  const [diffRetry, setDiffRetry] = useState(0);
  const [gitDiffState, setGitDiffState] = useState<GitDiffLoadState>({ status: "idle", epoch: 0, reqKey: "", diff: null });

  const [comments, setComments] = useState<SessionComment[]>([]);
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  // Persists per-comment line verification keyed by comment id and listEpoch so switching files or diff load failures never revive invalid comments (P1-G).
  const [commentCheck, setCommentCheck] = useState<ReadonlyMap<string, { epoch: number; status: "valid" | "stale" | "error" }>>(() => new Map());
  const [draftAt, setDraftAt] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [scrollTo, setScrollTo] = useState<{ row: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const bar = useRef<HTMLElement>(null);
  useFitWidth(bar);
  const scroller = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef<ViewAnchor | null>(null);
  const rowsRef = useRef<readonly DiffRow[]>([]);

  // Strict monotonic request binding (P0-4, P1-H): never show stale files while loading or after a failed fetch.
  const data = loaded?.reqId === activeReqId ? loaded.response : null;
  const meta: ChromeMeta | null = data
    ? {
        taskId: data.taskId,
        taskSessionCount: data.taskSessionCount,
        isGitRepo: data.gitStatus.repo,
        branch: data.gitStatus.branch,
        ...(data.gitStatus.root ? { gitRoot: data.gitStatus.root } : {}),
        baseCommit: data.baseCommit,
        ...(data.baseState ? { baseState: data.baseState } : {}),
        ...(data.worktreeSessionId ? { worktreeSessionId: data.worktreeSessionId } : {}),
        root: data.root,
      }
    : chromeMeta;

  const label = scope === "task" ? "任务改动" : "会话改动";
  const isGitRepo = !!meta?.isGitRepo;
  const effectiveView: ViewMode = isGitRepo ? viewMode : "recorded";
  const commentContextKey = data ? `${sessionId}|${data.root}|${scope}|${effectiveView}|${gitRange}|${data.diffBase ?? ""}` : "";
  const commentContextKeyRef = useRef(commentContextKey);
  commentContextKeyRef.current = commentContextKey;

  const activeRoot = meta?.root ?? workspace.path;
  const gitScope = useMemo((): Record<string, string> => (meta?.worktreeSessionId ? { worktree: meta.worktreeSessionId } : {}), [meta?.worktreeSessionId]);

  // Single source of truth for re-validating or revoking comments whenever ANY DiffCache fetch/hit finishes or fails (P1-G).
  // Matches comments by the request's own captured `ctx` (same `epoch`), so in-flight prefetches still update the Git context even if the user briefly toggled to 编辑过程.
  const syncFileComments = useCallback((loadedPath: string, loadedDiff: GitFileDiff | null, epoch: number, targetCtx?: string) => {
    const ctx = targetCtx ?? commentContextKeyRef.current;
    if (!ctx) return;
    if (!loadedDiff) {
      setCommentCheck((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const c of commentsRef.current) {
          if (c.path !== loadedPath || c.contextKey !== ctx) continue;
          const cur = next.get(c.id);
          if (!cur || cur.epoch !== epoch || cur.status !== "error") {
            next.set(c.id, { epoch, status: "error" });
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      return;
    }
    const allRows = gitDiffRows(loadedDiff, "full");
    const rowByKey = new Map<string, DiffRow>();
    for (const r of allRows) if (r.kind === "line") rowByKey.set(r.key, r);
    setCommentCheck((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const c of commentsRef.current) {
        if (c.path !== loadedPath || c.contextKey !== ctx) continue;
        const row = rowByKey.get(c.rowKey);
        const status = row && row.kind === "line" && row.line.text === c.lineText ? "valid" : "stale";
        const cur = next.get(c.id);
        if (!cur || cur.epoch !== epoch || cur.status !== status) {
          next.set(c.id, { epoch, status });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const cache = useMemo(() => {
    const instanceEpoch = listEpoch;
    const instance = new DiffCache(
      ({ range: r, base, file: f }) => {
        // Bind both gitCtx and epoch immutably to this DiffCache instance so retired instances can never write back.
        const gitCtx = `${sessionId}|${activeRoot}|${scope}|git|${gitRange}|${base}`;
        return call(link, "GET /api/workspaces/:id/git/diff", { id: workspace.id }, undefined, {
          ...gitScope,
          expectedRoot: activeRoot,
          range: r,
          path: f.path,
          ...(f.oldPath ? { oldPath: f.oldPath } : {}),
          base,
          untracked: f.untracked ? "1" : "0",
        }).then(
          (d) => {
            if (cacheRef.current === instance && instanceEpoch === listEpochRef.current) syncFileComments(f.path, d, instanceEpoch, gitCtx);
            return d;
          },
          (err: unknown) => {
            if (cacheRef.current === instance && instanceEpoch === listEpochRef.current) syncFileComments(f.path, null, instanceEpoch, gitCtx);
            throw err;
          },
        );
      },
      (d) => void diffTokensFor(d),
    );
    return instance;
  }, [link, workspace.id, sessionId, activeRoot, scope, gitRange, gitScope, listEpoch, syncFileComments]);
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  // Cancel queued prefetches whenever a DiffCache instance is retired or the window unmounts.
  useEffect(() => () => cache.clear(), [cache]);

  useEffect(() => {
    document.title = `${label} · Review · ${workspace.name}`;
  }, [label, workspace.name]);

  // Load session/task changes; gracefully fall back to /items when the session exists only in mocked tests.
  // Retire the previous list before paint on refresh, including when reusing the same window.
  useLayoutEffect(() => {
    const reqId = ++requestSeqRef.current;
    setActiveReqId(reqId);
    setLoaded(null);
    setError(null);
    const load = call(link, "GET /api/sessions/:id/changes", { id: sessionId }, undefined, { scope, gitRange }).catch(async (err: unknown): Promise<SessionChangesResponse> => {
      if (!(err instanceof HostApiError) || err.status !== 404) throw err;
      const items = await call(link, "GET /api/sessions/:id/items", { id: sessionId });
      const recorded = sessionReviewChanges(items.filter((item) => item.sessionId === sessionId));
      return {
        sessionId,
        taskId: null,
        workspaceId: workspace.id,
        root: workspace.path,
        scope: "session",
        taskSessionCount: 1,
        gitRange: "working",
        gitStatus: { repo: false, branch: null, head: null, upstream: null, base: null, mergeBase: null },
        baseCommit: null,
        baseState: "missing",
        diffBase: null,
        diffRange: "working",
        files: recorded.map((f) => ({
          path: f.path,
          recorded: {
            change: f.change,
            added: f.added,
            removed: f.removed,
            edits: f.edits,
            patches: f.patches,
            scripts: f.scripts.map(({ id, createdAt, command, result }) => ({
              id,
              sessionId,
              createdAt,
              command,
              ...(result === "changed" || result === "unchanged" || result === "conflict" || result === "unavailable" ? { result } : {}),
            })),
          },
          sessionIds: [sessionId],
        })),
      };
    });

    load
      .then((res) => {
        if (requestSeqRef.current !== reqId) return;
        if (res.sessionId !== sessionId || res.workspaceId !== workspace.id) throw new Error("改动列表与当前会话不匹配，请刷新。");
        // Every fresh file-list load invalidates cached Git diffs so line counts and diff body never drift (P1-2).
        cacheRef.current.clear();
        const nextEpoch = listEpochRef.current + 1;
        listEpochRef.current = nextEpoch;
        setListEpoch(nextEpoch);
        setLoaded({ reqId, response: res });
        setChromeMeta({
          taskId: res.taskId,
          taskSessionCount: res.taskSessionCount,
          isGitRepo: res.gitStatus.repo,
          branch: res.gitStatus.branch,
          ...(res.gitStatus.root ? { gitRoot: res.gitStatus.root } : {}),
          baseCommit: res.baseCommit,
          ...(res.baseState ? { baseState: res.baseState } : {}),
          ...(res.worktreeSessionId ? { worktreeSessionId: res.worktreeSessionId } : {}),
          root: res.root,
        });
        if (res.gitRange !== gitRange) setGitRange(res.gitRange);
        if (res.scope !== scope) setScope(res.scope);
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== reqId) return;
        setError(err instanceof HostApiError ? err.message : String(err));
      });
    return () => { requestSeqRef.current++; };
  }, [link, sessionId, workspace.id, workspace.path, scope, gitRange, nonce, reload]);

  // Build visible groups and ordered file list for the active view mode.
  const groups = useMemo(() => {
    const all = data?.files ?? [];
    if (effectiveView === "recorded") {
      return {
        changed: all.map(recordedAsGitFile),
        clean: [] as GitChangedFile[],
        outside: [] as GitChangedFile[],
      };
    }
    const changed: GitChangedFile[] = [];
    const clean: GitChangedFile[] = [];
    const outside: GitChangedFile[] = [];
    for (const f of all) {
      if (f.outsideRoot || f.unconfirmed) outside.push(recordedAsGitFile(f));
      else if (f.git) changed.push(f.git);
      else clean.push({ path: f.path, status: "modified", additions: 0, deletions: 0, binary: false });
    }
    return { changed, clean, outside };
  }, [data, effectiveView]);

  const order = useMemo(
    () => [...fileOrder(groups.changed, listLayout), ...fileOrder(groups.clean, listLayout), ...fileOrder(groups.outside, listLayout)],
    [groups, listLayout],
  );
  // Confirmed Git files only (used to strictly gate Git prefetching and sendable comments, P0-A & P1-G).
  const changedByPath = useMemo(() => new Map(groups.changed.map((f) => [f.path, f])), [groups.changed]);
  const diffablePaths = useMemo(
    () =>
      new Set(
        effectiveView === "git"
          ? groups.changed.map((f) => f.path)
          : (data?.files ?? []).filter((f) => f.recorded.edits > 0).map((f) => f.path),
      ),
    [effectiveView, groups.changed, data?.files],
  );

  // Keep current selection when still present; otherwise pick the first changed file (Git order in git mode, recorded order in recorded mode).
  useEffect(() => {
    if (!data) return;
    setSelected((cur) => {
      if (cur && order.some((f) => f.path === cur)) return cur;
      return (effectiveView === "recorded" ? data.files[0]?.path : order[0]?.path) ?? null;
    });
  }, [data, order, effectiveView]);

  useEffect(() => {
    if (file) setSelected(file);
    setDraftAt(null);
    setActive(null);
  }, [file, nonce]);

  useEffect(() => {
    setDraftAt(null);
    setActive(null);
    scroller.current?.scrollTo({ top: 0 });
  }, [selected, effectiveView, gitRange, scope]);

  const { closed, toggleFolder } = useFileFolders(selected, listLayout);

  const scriptOnly = useMemo(
    () =>
      new Set(
        (data?.files ?? [])
          .filter((f) => !f.recorded.edits && (effectiveView === "recorded" || f.outsideRoot || f.unconfirmed || !f.git))
          .map((f) => f.path),
      ),
    [data, effectiveView],
  );
  const cleanSet = useMemo(() => new Set(groups.clean.map((f) => f.path)), [groups.clean]);
  const shown = useMemo(() => data?.files.find((f) => f.path === selected) ?? null, [data, selected]);

  // Determine whether the currently selected file renders via Git diff or recorded patches.
  const useGitForShown = effectiveView === "git" && !!shown?.git && !shown.unconfirmed && !!data?.diffBase;
  const gitRequest = useCallback(
    (f: GitChangedFile): DiffRequest | null => (data?.diffBase ? { range: data.diffRange, base: data.diffBase, file: f } : null),
    [data?.diffBase, data?.diffRange],
  );
  const currentReqKey =
    useGitForShown && shown?.git && data?.diffBase
      ? `${listEpoch}|${data.root}|${data.diffRange}|${data.diffBase}|${shown.git.oldPath ?? ""}>${shown.git.path}|${shown.git.untracked ? "1" : "0"}`
      : "";

  useEffect(() => {
    if (!useGitForShown || !shown?.git || !currentReqKey) {
      setGitDiffState({ status: "idle", epoch: listEpoch, reqKey: "", diff: null });
      return;
    }
    const req = gitRequest(shown.git);
    if (!req) return;
    const hit = cache.peek(req);
    if (hit) {
      setGitDiffState({ status: "ready", epoch: listEpoch, reqKey: currentReqKey, diff: hit });
      syncFileComments(shown.git.path, hit, listEpoch);
      return;
    }
    let live = true;
    const epoch = listEpoch;
    setGitDiffState({ status: "loading", epoch, reqKey: currentReqKey, diff: null });
    cache
      .load(req)
      .then((d) => {
        if (!live) return;
        setGitDiffState({ status: "ready", epoch, reqKey: currentReqKey, diff: d });
      })
      .catch((err: unknown) => {
        if (!live) return;
        const message = err instanceof HostApiError ? err.message : String(err);
        setGitDiffState({ status: "error", epoch, reqKey: currentReqKey, diff: null, error: message });
        showToast({ text: message, error: true });
      });
    return () => {
      live = false;
    };
  }, [useGitForShown, shown?.git, currentReqKey, listEpoch, gitRequest, cache, diffRetry, syncFileComments]);

  // Prefetch neighbours when browsing Git net diffs.
  const activeGitDiff =
    useGitForShown && gitDiffState.status === "ready" && gitDiffState.epoch === listEpoch && gitDiffState.reqKey === currentReqKey ? gitDiffState.diff : null;
  const gitDiffError =
    useGitForShown && gitDiffState.status === "error" && gitDiffState.epoch === listEpoch && gitDiffState.reqKey === currentReqKey ? gitDiffState.error ?? "读取失败" : null;

  useEffect(() => {
    if (!useGitForShown || !activeGitDiff || !shown?.git) return;
    const orderedChanged = fileOrder(groups.changed, listLayout);
    const pos = orderedChanged.findIndex((f) => f.path === shown.git!.path);
    if (pos < 0) return;
    cache.prefetch([orderedChanged[pos + 1], orderedChanged[pos + 2], orderedChanged[pos - 1]].flatMap((f) => (f && gitRequest(f) ? [gitRequest(f)!] : [])));
  }, [useGitForShown, activeGitDiff, shown?.git, groups.changed, listLayout, cache, gitRequest]);

  // Prefetch ONLY confirmed Git-changed files (never unconfirmed script leads, outside-root, or clean files, P0-A).
  const readAhead = useCallback(
    (f: GitChangedFile) => {
      if (effectiveView !== "git") return;
      const confirmed = changedByPath.get(f.path);
      if (!confirmed) return;
      const req = gitRequest(confirmed);
      if (req && !cache.peek(req)) cache.prefetch([req]);
    },
    [effectiveView, changedByPath, gitRequest, cache],
  );

  // Build rows & syntax tokens for whichever diff source is active.
  const recordedDiffs = useMemo(() => shown?.recorded.patches.map(turnDiff) ?? [], [shown]);
  const activeDiff = useGitForShown ? activeGitDiff : recordedDiffs[0] ?? null;
  const rows = useMemo<DiffRow[]>(() => {
    if (useGitForShown) return activeGitDiff ? gitDiffRows(activeGitDiff, mode) : [];
    if (effectiveView === "git" && shown?.gitClean && !shown.outsideRoot && !shown.unconfirmed) return [];
    return recordedDiffRows(recordedDiffs);
  }, [useGitForShown, activeGitDiff, mode, effectiveView, shown?.gitClean, shown?.outsideRoot, shown?.unconfirmed, recordedDiffs]);

  rowsRef.current = rows;
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (anchor && scroller.current) void restoreAnchor(scroller.current, rows, anchor);
  }, [rows, layout]);

  const keepPlace = () => {
    const el = scroller.current;
    pendingAnchor.current = el ? captureAnchor(el, rowsRef.current) : null;
  };
  const setMode = (next: DiffMode) => {
    if (next === mode) return;
    keepPlace();
    setModeState(next);
  };
  const setLayout = (next: DiffLayout) => {
    if (next === layout) return;
    keepPlace();
    setLayoutState(next);
  };

  const gitTokens = useDiffTokens(activeGitDiff);
  const recordedTokens = useRecordedTokens(useGitForShown ? [] : recordedDiffs);
  const tokens = useGitForShown ? gitTokens : recordedTokens;

  const changeRows = useMemo(() => changeStarts(rows), [rows]);
  const pairs = useMemo(() => (layout === "split" ? splitRows(rows) : null), [rows, layout]);
  const rulerKinds = useMemo(() => (pairs ? pairKinds(pairs) : rowKinds(rows)), [rows, pairs]);

  // Scope comments strictly to the active context and currently diffable files (excludes reverted/clean files, P1-G).
  const scopedComments = useMemo(
    () => (commentContextKey ? comments.filter((c) => c.contextKey === commentContextKey && diffablePaths.has(c.path)) : []),
    [comments, commentContextKey, diffablePaths],
  );

  // Synchronously validate recorded-mode comments against each file's recorded patches (never depends on active selection).
  const recordedValidity = useMemo(() => {
    const map = new Map<string, "valid" | "stale">();
    if (effectiveView !== "recorded" || !data) return map;
    const byFile = new Map<string, SessionComment[]>();
    for (const c of scopedComments) {
      const list = byFile.get(c.path);
      if (list) list.push(c);
      else byFile.set(c.path, [c]);
    }
    for (const [path, list] of byFile) {
      const entry = data.files.find((f) => f.path === path);
      const fileRows = entry ? recordedDiffRows(entry.recorded.patches.map(turnDiff)) : [];
      const rowByKey = new Map<string, DiffRow>();
      for (const r of fileRows) if (r.kind === "line") rowByKey.set(r.key, r);
      for (const c of list) {
        const row = rowByKey.get(c.rowKey);
        map.set(c.id, row && row.kind === "line" && row.line.text === c.lineText ? "valid" : "stale");
      }
    }
    return map;
  }, [effectiveView, data, scopedComments]);

  // Verify Git-mode comments for ALL commented files in the active listEpoch (persisting results across file switches, P1-G).
  useEffect(() => {
    if (effectiveView !== "git" || !data?.diffBase) return;
    const byPath = new Map<string, SessionComment[]>();
    for (const c of scopedComments) {
      const list = byPath.get(c.path);
      if (list) list.push(c);
      else byPath.set(c.path, [c]);
    }
    if (!byPath.size) return;

    let live = true;
    const epoch = listEpoch;
    const ctx = commentContextKey;
    for (const [path, list] of byPath) {
      const gitFile = changedByPath.get(path);
      if (!gitFile) continue;
      const req = gitRequest(gitFile);
      if (!req) continue;
      const cached = activeGitDiff && activeGitDiff.path === gitFile.path ? activeGitDiff : cacheRef.current.peek(req);
      if (cached) {
        syncFileComments(path, cached, epoch, ctx);
        continue;
      }
      const needsFetch = list.some((c) => {
        const checked = commentCheck.get(c.id);
        return !checked || checked.epoch !== epoch;
      });
      if (!needsFetch) continue;
      void cacheRef.current.load(req).then(
        (loadedDiff) => {
          if (live && epoch === listEpochRef.current) syncFileComments(path, loadedDiff, epoch, ctx);
        },
        () => {
          // DiffCache loader already revokes eligibility to "error" on failure.
        },
      );
    }
    return () => {
      live = false;
    };
  }, [effectiveView, data?.diffBase, scopedComments, commentCheck, commentContextKey, listEpoch, changedByPath, gitRequest, activeGitDiff, syncFileComments]);

  const commentStatusOf = useCallback(
    (c: SessionComment): "valid" | "stale" | "error" | "pending" => {
      if (effectiveView === "recorded") return recordedValidity.get(c.id) ?? "stale";
      const checked = commentCheck.get(c.id);
      return checked && checked.epoch === listEpoch ? checked.status : "pending";
    },
    [effectiveView, recordedValidity, commentCheck, listEpoch],
  );

  const { placed, elsewhere } = useMemo(() => {
    const map = new Map<string, SessionComment[]>();
    const unmatched: SessionComment[] = [];
    const rowByKey = new Map<string, DiffRow>();
    for (const r of rows) if (r.kind === "line") rowByKey.set(r.key, r);
    const diffReady = !useGitForShown || !!activeGitDiff;
    for (const c of scopedComments) {
      if (c.path !== selected) continue;
      if (!diffReady) continue;
      const status = commentStatusOf(c);
      if (status === "stale") {
        unmatched.push(c);
        continue;
      }
      if (status === "pending" || status === "error") continue;
      const row = rowByKey.get(c.rowKey);
      if (row && row.kind === "line" && row.line.text === c.lineText) {
        map.set(c.rowKey, [...(map.get(c.rowKey) ?? []), c]);
      } else {
        unmatched.push(c);
      }
    }
    return { placed: map, elsewhere: unmatched };
  }, [scopedComments, selected, rows, useGitForShown, activeGitDiff, commentStatusOf]);

  // Only explicitly verified valid comments for the current listEpoch may be copied or sent (P1-G).
  const sendableComments = useMemo(() => scopedComments.filter((c) => commentStatusOf(c) === "valid"), [scopedComments, commentStatusOf]);
  const staleCount = useMemo(() => scopedComments.filter((c) => commentStatusOf(c) === "stale").length, [scopedComments, commentStatusOf]);
  const pendingCheckCount = useMemo(() => scopedComments.filter((c) => commentStatusOf(c) === "pending").length, [scopedComments, commentStatusOf]);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of sendableComments) map.set(c.path, (map.get(c.path) ?? 0) + 1);
    return map;
  }, [sendableComments]);

  const rulerMarks = useMemo(() => {
    if (!useGitForShown) return [];
    const notes = new Set(placed.keys());
    if (pairs) {
      const keysOf = (i: number) => {
        const p = pairs[i]!;
        return p.kind === "hunk" ? [] : [p.left?.row.key, p.right?.row.key].filter((k): k is string => !!k);
      };
      return markRuns(pairs.length, keysOf, notes, "note");
    }
    return markRuns(rows.length, (i) => [rows[i]!.key], notes, "note");
  }, [useGitForShown, placed, pairs, rows]);

  useEffect(() => {
    if (!scrollTo) return;
    setScrollTo(null);
    if (!scroller.current) return;
    void revealRow(scroller.current, scrollTo.row).then((el) => el?.scrollIntoView({ block: "center" }));
  }, [scrollTo, rows]);

  const draftKey = (row: string) => newDraftKey(commentContextKey || `${scope}:${sessionId}`, selected ?? "", row);
  useSelectAll(true, () => scroller.current?.querySelector<HTMLElement>(".gr-lines") ?? null, () => diffText(rows));

  const reread = useCallback(() => {
    cache.clear();
    setReload((n) => n + 1);
  }, [cache]);

  useReviewDrag(
    data && !error
      ? {
          workspace,
          scope: `${label}${effectiveView === "git" ? (gitRange === "since-start" ? " · 自开始至今" : " · 未提交") : " · 编辑过程"}`,
          files: effectiveView === "git" ? groups.changed : order.filter((f) => !scriptOnly.has(f.path)),
          selected: shown?.path ?? null,
          async diff(f) {
            if (effectiveView === "git") {
              const req = gitRequest(f);
              const patch = f.path === activeGitDiff?.path ? activeGitDiff : req && (await cache.load(req));
              if (!patch) return "暂时无法读取差异。";
              if (patch.tooLarge) return "文件太大，Review 未加载文字差异。";
              if (patch.binary) return "二进制文件，没有文字差异。";
              return diffText(gitDiffRows(patch, "changes"));
            }
            const patches = data.files.find((x) => x.path === f.path)?.recorded.patches;
            return patches?.length ? diffText(recordedDiffRows(patches)) : "没有保存差异内容。";
          },
        }
      : null,
  );

  // Keyboard navigation matching Git Review, with IME and defaultPrevented guards (P2-4).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key === "Process" || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === "e") {
        e.preventDefault();
        setLayout(nextDiffLayout(layout));
      } else if (key === "j" || key === "k" || key === "arrowdown" || key === "arrowup") {
        if (!order.length) return;
        e.preventDefault();
        setSelected((current) => {
          const index = order.findIndex((f) => f.path === current);
          const next = step(order.map((_, i) => i), index, key === "j" || key === "arrowdown" ? 1 : -1);
          return next === null ? current : order[next]!.path;
        });
      } else if ((key === "n" || key === "p" || key === "l" || key === ";") && changeRows.length) {
        const on = key === "n" || key === "l";
        const to = step(changeRows, active ?? (on ? -1 : rows.length), on ? 1 : -1);
        if (to === null) return;
        e.preventDefault();
        setActive(to);
        setScrollTo({ row: to });
      } else if ((key === "a" || key === "d") && effectiveView === "git") {
        e.preventDefault();
        setMode(key === "a" ? "changes" : "full");
      } else if (key === "r" && isGitRepo) {
        e.preventDefault();
        reread();
      } else if (key === "w" || key === "s") {
        const el = scroller.current;
        if (!el) return;
        e.preventDefault();
        el.scrollBy({ top: (key === "s" ? 1 : -1) * Math.max(40, el.clientHeight - 60) });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [order, changeRows, active, rows.length, layout, effectiveView, isGitRepo, reread]);

  function clearSendableComments() {
    const sentIds = new Set(sendableComments.map((c) => c.id));
    setComments((cs) => cs.filter((c) => !sentIds.has(c.id)));
    setCommentCheck((prev) => {
      const next = new Map(prev);
      for (const id of sentIds) next.delete(id);
      return next;
    });
  }

  async function copy(close: boolean) {
    if (!sendableComments.length) return;
    setBusy(true);
    try {
      await copyText(`【${label}批注】\n${composeGitReviewMessage(sendableComments, workspace.name)}`);
      clearSendableComments();
      if (close) window.close();
    } catch (err) {
      showToast({ text: String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function sendToSession() {
    if (!canSendToSession || !sendableComments.length) return;
    setBusy(true);
    try {
      const text = `【${label}批注】\n${composeGitReviewMessage(sendableComments, workspace.name)}`;
      const r = await call(link, "POST /api/sessions/:id/messages", { id: sessionId }, { text });
      clearSendableComments();
      showToast({ text: `已把批注发到当前会话${r.mode === "queue" ? "（排在当前这一轮之后）" : ""}。` });
    } catch (err) {
      showToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  const findTexts = useMemo(() => rows.map((r) => (r.kind === "line" ? r.line.text : "")), [rows]);
  const findCell = layout === "rider" ? ".gr-rider-code" : ".gr-text";
  const hasMultipleGroups = effectiveView === "git" && [groups.changed.length > 0, groups.clean.length > 0, groups.outside.length > 0].filter(Boolean).length > 1;
  const fileCountSummary = !data
    ? error
      ? "读取失败"
      : "正在读取…"
    : effectiveView === "git"
      ? `${groups.changed.length} 个改动${groups.clean.length + groups.outside.length ? ` / 共 ${data.files.length} 个` : ""}`
      : `${data.files.length} 个文件`;

  const listProps = {
    layout: listLayout,
    selected,
    perFile: counts,
    closed,
    onToggle: toggleFolder,
    onSelect: setSelected,
    onMenu: (f: GitChangedFile) => setSelected(f.path),
  };

  const baseTitle = meta?.baseCommit
    ? meta.baseState === "empty-repo" || meta.baseCommit === GIT_EMPTY_TREE
      ? "从启动时的空仓库到当前工作区的净改动（含中途提交）"
      : `从起始提交 ${short(meta.baseCommit)} 到当前工作区的净改动（含中途提交）`
    : "当前范围未记录完整起始提交（旧会话或起始提交已不可访问）";

  return (
    <div className="gr-app" data-bot-surface="" data-testid="session-review">
      <header className="gr-head titlebar" ref={bar}>
        <TitleMark />
        <span className="gr-title">Review</span>
        <span className="gr-project" title={meta?.worktreeSessionId ? meta.root : undefined}>{workspace.name}</span>
        <span className="gr-scope" data-testid="review-scope">{label}</span>
        {isGitRepo && meta?.branch && (
          <span className="gr-branch" data-testid="session-review-branch" title={meta.gitRoot}>
            <span className="gr-branch-name">{meta.branch}</span>
            {effectiveView === "git" && gitRange === "since-start" && meta.baseCommit && (
              <>
                <span className="gr-branch-sep" aria-hidden="true">·</span>
                <span>自 {baseLabelOf(meta.baseCommit, meta.baseState)}</span>
              </>
            )}
          </span>
        )}
        <span className="spacer" />
        {meta?.taskId && (
          <div className="gr-seg" role="group" aria-label="记录范围" data-testid="session-scope-switch">
            <button type="button" aria-pressed={scope === "session"} onClick={() => setScope("session")} title="只看当前会话碰过的文件">
              当前会话
            </button>
            <button
              type="button"
              aria-pressed={scope === "task"}
              onClick={() => setScope("task")}
              title={`合并本任务同工作树下全部 ${meta.taskSessionCount} 个会话碰过的文件`}
            >
              整个任务{meta.taskSessionCount > 1 ? ` (${meta.taskSessionCount})` : ""}
            </button>
          </div>
        )}
        {isGitRepo && (
          <div className="gr-seg" role="group" aria-label="差异来源" data-testid="session-view-switch">
            <button type="button" aria-pressed={effectiveView === "git"} onClick={() => setViewMode("git")} title="按 Git 净差异查看，合并重复编辑">
              Git 差异
            </button>
            <button type="button" aria-pressed={effectiveView === "recorded"} onClick={() => setViewMode("recorded")} title="按时间顺序查看工具记录的每次编辑补丁与脚本">
              编辑过程
            </button>
          </div>
        )}
        {effectiveView === "git" && (
          <>
            <div className="gr-seg" role="group" aria-label="Git 对比基准" data-testid="session-git-range">
              <button type="button" aria-pressed={gitRange === "working"} onClick={() => setGitRange("working")} title="相对当前 HEAD 的未提交净改动">
                未提交
              </button>
              <button
                type="button"
                aria-pressed={gitRange === "since-start"}
                disabled={!meta?.baseCommit}
                onClick={() => setGitRange("since-start")}
                title={baseTitle}
              >
                自开始至今
              </button>
            </div>
            <div className="gr-seg" role="group" aria-label="显示方式">
              {MODES.map((m) => (
                <button key={m.id} type="button" aria-pressed={mode === m.id} title={`${m.label}（${m.key}）`} onClick={() => setMode(m.id)}>
                  {m.label}
                  <kbd className="gr-key">{m.key}</kbd>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="gr-seg" role="group" aria-label="版式" title="按 E 在三种版式间切换">
          {DIFF_LAYOUTS.map(({ id, label: l }) => (
            <button key={id} type="button" aria-pressed={layout === id} onClick={() => setLayout(id)}>
              {l}
            </button>
          ))}
        </div>
        {isGitRepo && (
          <button type="button" className="btn-ghost small" onClick={reread} title="重新读取改动（R）" data-testid="session-review-refresh">
            刷新
            <kbd className="gr-key">R</kbd>
          </button>
        )}
        <WindowControls pin />
      </header>

      <div className="gr-body">
        <nav className="gr-files" aria-label={`${label}的文件`} style={{ width }}>
          <FileListHead
            summary={fileCountSummary}
            layout={listLayout}
            treeLabel="工作树"
            onChange={(next) => {
              setListLayout(next);
              writeStored(LIST_LAYOUT_KEY, next);
            }}
          />
          <div className="gr-files-hint gr-dim">
            {effectiveView === "git" ? "只看本范围碰过的文件 · J / K 切换，N / P 跳改动，A / D 切视图，E 换版式" : "↑ / ↓ 或 J / K 切换文件，E 切换版式"}
          </div>
          {effectiveView === "recorded" && scriptOnly.size > 0 && <div className="gr-files-hint gr-dim">其中 {scriptOnly.size} 个文件只有脚本线索</div>}

          {data &&
            (effectiveView === "recorded" ? (
              <FileList files={groups.changed} scriptOnly={scriptOnly} {...listProps} />
            ) : (
              <>
                {groups.changed.length > 0 && (
                  <>
                    {hasMultipleGroups && (
                      <div className="gr-group-head" data-testid="session-group-changed">
                        当前改动 <span className="gr-dim">{groups.changed.length}</span>
                      </div>
                    )}
                    <FileList group="changed" files={groups.changed} onHover={readAhead} {...listProps} />
                  </>
                )}
                {groups.clean.length > 0 && (
                  <>
                    <div className="gr-group-head" data-testid="session-group-clean">
                      无净改动（已提交或已还原） <span className="gr-dim">{groups.clean.length}</span>
                    </div>
                    <FileList group="clean" files={groups.clean} cleanFiles={cleanSet} {...listProps} />
                  </>
                )}
                {groups.outside.length > 0 && (
                  <>
                    <div className="gr-group-head" data-testid="session-group-outside">
                      未确认线索 / 工作区外 <span className="gr-dim">{groups.outside.length}</span>
                    </div>
                    <FileList group="outside" files={groups.outside} scriptOnly={scriptOnly} {...listProps} />
                  </>
                )}
              </>
            ))}
        </nav>

        <Splitter width={width} onChange={setWidth} />

        <section className="gr-diff" aria-label={`${label}差异`} data-bot-surface={shown ? "" : undefined}>
          {shown && (
            <div className="gr-file-head" data-testid="review-file-head">
              <code title={shown.path}>{shown.git?.oldPath ? `${shown.git.oldPath} → ${fileName(shown.path)}` : fileName(shown.path)}</code>
              <span className="gr-dim">
                {useGitForShown && shown.git
                  ? `${shown.git.untracked ? "未跟踪的新文件" : STATUS_NAME[shown.git.status]}${shown.recorded.edits > 1 ? ` · 已合并 ${shown.recorded.edits} 次编辑` : ""}`
                  : effectiveView === "git" && shown.gitClean && !shown.outsideRoot && !shown.unconfirmed
                    ? "当前范围内无净改动"
                    : !shown.recorded.edits
                      ? `${shown.recorded.scripts.length} 条脚本线索`
                      : shown.recorded.scripts.length
                        ? `${shown.recorded.edits} 次补丁 · ${shown.recorded.scripts.length} 次相关脚本`
                        : `记录了 ${shown.recorded.edits} 次改动`}
              </span>
              <span className="spacer" />
              {useGitForShown && shown.git ? (
                <span className="gr-dim">{countLabel(shown.git)}</span>
              ) : (
                (effectiveView === "recorded" || shown.outsideRoot || shown.unconfirmed) &&
                shown.recorded.edits > 0 &&
                (shown.recorded.added > 0 || shown.recorded.removed > 0) && (
                  <>
                    <span className="add">+{shown.recorded.added}</span>
                    <span className="del">−{shown.recorded.removed}</span>
                  </>
                )
              )}
              {shown.git?.status !== "deleted" && !shown.unconfirmed && (
                <button
                  type="button"
                  className="btn-ghost small"
                  onClick={() => openViewer({ path: shown.path, workspaceId: workspace.id, sessionId })}
                  data-testid="review-open-viewer"
                >
                  查看当前文件
                </button>
              )}
            </div>
          )}

          {useGitForShown && shown?.otherTasks && shown.otherTasks.length > 0 && (
            <div className="gr-session-banner" role="status" data-testid="session-other-tasks-banner">
              <span>同一工作树另有其他任务（{shown.otherTasks.join("、")}）修改过此文件，当前 Git 差异包含工作区全部变更。</span>
              <span className="spacer" />
              <button type="button" className="btn-ghost small" onClick={() => setViewMode("recorded")}>
                查看编辑过程
              </button>
            </div>
          )}

          {effectiveView === "git" && shown?.ambiguityNote && (
            <div className="gr-session-banner" role="status" data-testid="session-ambiguity-banner">
              <span>{shown.ambiguityNote}</span>
              <span className="spacer" />
              <button type="button" className="btn-ghost small" onClick={() => setViewMode("recorded")}>
                查看编辑过程
              </button>
            </div>
          )}

          <div className="gr-scroll-wrap">
            {shown && activeDiff && rows.length > 0 && (
              <FindBar
                active
                container={scroller}
                texts={findTexts}
                rowSelector={(row) => `[data-row="${row}"] ${findCell}`}
                cellSelector={findCell}
                fromRow={() => {
                  const el = scroller.current;
                  const a = el && captureAnchor(el, rows);
                  return a ? Math.max(0, rows.findIndex((r) => r.kind === "line" && r.side === a.side && r.number === a.number)) : 0;
                }}
                onCurrent={setActive}
              />
            )}
            <div className={useGitForShown && activeGitDiff && rows.length > 0 ? "gr-scroll ruled" : "gr-scroll"} ref={scroller}>
              {error && (
                <div className="gr-notice" role="alert" data-testid="session-changes-error">
                  <p>{error}</p>
                  <div className="gr-notice-actions">
                    <button type="button" className="btn-primary small" onClick={reread}>
                      重试
                    </button>
                  </div>
                </div>
              )}

              {shown && shown.recorded.scripts.length > 0 && (effectiveView === "recorded" || useGitForShown || shown.outsideRoot || shown.unconfirmed) && (
                <div className="gr-session-scripts">
                  {shown.recorded.scripts.map((script) => (
                    <details key={script.id}>
                      <summary>
                        {new Date(script.createdAt).toLocaleString("zh-CN")} 的写入命令
                        {script.result === "conflict" ? "（多个操作同时写入，无法区分各自的改动）" : script.result === "changed" ? "（已比对命令前后的文件）" : "（未保存差异）"}
                      </summary>
                      <pre>{script.command}</pre>
                    </details>
                  ))}
                </div>
              )}

              {!data && !error && <div className="gr-notice">正在读取{label}…</div>}

              {data && !shown && <div className="gr-notice">{scope === "task" ? "当前任务在这个工作树里没有已记录的文件改动。" : "当前会话没有已记录的文件改动。"}</div>}

              {shown && effectiveView === "git" && shown.gitClean && !shown.outsideRoot && !shown.unconfirmed && (
                <div className="gr-notice" data-testid="session-file-clean">
                  <code style={{ overflowWrap: "anywhere" }}>{shown.path}</code>
                  <p>
                    {gitRange === "working"
                      ? "这个文件当前没有未提交的 Git 改动（可能已经提交，或已被还原回原状）。"
                      : "这个文件相对起始提交没有净改动（可能已被还原回原状）。"}
                  </p>
                  <div className="gr-notice-actions">
                    {gitRange === "working" && data?.baseCommit && (
                      <button type="button" className="btn-primary small" onClick={() => setGitRange("since-start")}>
                        对比自开始至今（{baseLabelOf(data.baseCommit, data.baseState)}）
                      </button>
                    )}
                    <button type="button" className="btn-ghost small" onClick={() => setViewMode("recorded")}>
                      查看编辑过程（{shown.recorded.edits} 次记录）
                    </button>
                  </div>
                </div>
              )}

              {shown && (effectiveView === "recorded" || shown.outsideRoot || shown.unconfirmed) && !shown.recorded.edits && (
                <div className="gr-notice" data-testid="script-evidence">
                  <code style={{ overflowWrap: "anywhere" }}>{shown.path}</code>
                  <p>当前会话的脚本包含对这个文件的写入操作。没有保存前后差异，无法确认实际改动。可展开命令核对。</p>
                </div>
              )}

              {useGitForShown && gitDiffError && (
                <div className="gr-notice" role="alert" data-testid="session-diff-error">
                  <p>无法读取 Git 差异：{gitDiffError}</p>
                  <div className="gr-notice-actions">
                    <button type="button" className="btn-primary small" onClick={() => setDiffRetry((n) => n + 1)}>
                      重试
                    </button>
                    <button type="button" className="btn-ghost small" onClick={() => setViewMode("recorded")}>
                      查看编辑过程
                    </button>
                  </div>
                </div>
              )}

              {useGitForShown && !activeGitDiff && !gitDiffError && <div className="gr-notice gr-loading">正在读取 Git 差异…</div>}

              {shown && (effectiveView === "recorded" || shown.outsideRoot || shown.unconfirmed) && shown.recorded.edits > 0 && !rows.length && (
                <div className="gr-notice">已记录文件改动，但没有保存差异内容。</div>
              )}

              {activeDiff && (useGitForShown || rows.length > 0) && (
                <DiffView
                  diff={activeDiff}
                  rows={rows}
                  layout={layout}
                  tokens={tokens}
                  placed={placed}
                  elsewhere={elsewhere}
                  showSent={false}
                  draftAt={draftAt}
                  active={active}
                  busy={busy}
                  draftKey={draftKey}
                  onDraft={setDraftAt}
                  onActivate={setActive}
                  onAdd={(row, note) => {
                    if (!commentContextKey || !shown) return;
                    const id = crypto.randomUUID();
                    setComments((cs) => [
                      ...cs,
                      {
                        id,
                        workspaceId: workspace.id,
                        range: data?.diffRange ?? "working",
                        path: shown.path,
                        side: row.side,
                        line: row.number,
                        lineText: row.line.text,
                        note,
                        state: "draft",
                        sessionId,
                        createdAt: "",
                        updatedAt: "",
                        sentAt: null,
                        rowKey: row.key,
                        contextKey: commentContextKey,
                      },
                    ]);
                    setCommentCheck((prev) => new Map(prev).set(id, { epoch: listEpoch, status: "valid" }));
                    dropDraft(draftKey(row.key));
                    setDraftAt(null);
                  }}
                  onEdit={(id, note) => setComments((cs) => cs.map((c) => (c.id === id ? { ...c, note } : c)))}
                  onDelete={(id) => {
                    setComments((cs) => cs.filter((c) => c.id !== id));
                    setCommentCheck((prev) => {
                      const next = new Map(prev);
                      next.delete(id);
                      return next;
                    });
                  }}
                  onLocate={() => undefined}
                />
              )}
            </div>
            {useGitForShown && activeGitDiff && rows.length > 0 && <OverviewRuler scroller={scroller} kinds={rulerKinds} marks={rulerMarks} />}
          </div>
        </section>
      </div>

      <footer className="gr-bar">
        <span data-testid="review-draft-count">草稿批注 {sendableComments.length} 条</span>
        {staleCount > 0 && <span className="gr-dim">（另有 {staleCount} 条行内容已变更，不会发送）</span>}
        {pendingCheckCount > 0 && <span className="gr-dim">（{pendingCheckCount} 条正在复核行内容…）</span>}
        <span className="spacer" />
        <button type="button" className="btn-ghost" disabled={busy || !sendableComments.length} onClick={() => void copy(false)}>
          复制注释
        </button>
        <button type="button" className={canSendToSession ? "btn-ghost" : "btn-primary"} disabled={busy || !sendableComments.length} onClick={() => void copy(true)}>
          复制并关闭
        </button>
        {canSendToSession && (
          <button
            type="button"
            className="btn-primary"
            disabled={busy || !sendableComments.length}
            onClick={() => void sendToSession()}
            data-testid="session-review-send"
          >
            发给当前会话
          </button>
        )}
      </footer>
    </div>
  );
}
