import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { showToast } from "../lib/toast.js";
import {
  GIT_RANGES,
  isGitBaseMode,
  rangeBase,
  type GitBaseMode,
  type GitChangedFile,
  type GitChanges,
  type GitCommitChanges,
  type GitFileDiff,
  type GitRange,
  type StateSnapshot,
  type Workspace,
} from "@amo-studio/protocol";
import { call, copyText, HostApiError, type HostLink } from "../host/client.js";
import { useHostState } from "../host/useHostState.js";
import { useSettings } from "../settings/useSettings.js";
import { workbenchEntries } from "../shell/entries.js";
import { openInApps, openInDefault, openInEditor, revealInExplorer } from "../lib/openin.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BaseBranchPicker, readBranches } from "./BaseBranchPicker.js";
import { DiffView, type ViewMark } from "./DiffView.js";
import { FileList, FileListHead, FileMenu, Splitter, useFileFolders, type FileMenuAction, type FileMenuAt } from "./FileList.js";
import { openViewer } from "../viewer/open.js";
import { fileOrder, readPrefs, writePrefs, type ListLayout, type ReviewPrefs } from "./filetree.js";
import { nextDiffLayout, type DiffLayout } from "./layouts.js";
import { changeStarts, cycle, diffRows, draftCounts, nextOf, parseReviewHash, placeComments, step, type DiffMode, type DiffRow, type ReviewTarget } from "./logic.js";
import { captureAnchor, restoreAnchor, type ViewAnchor } from "./anchor.js";
import { revealRow } from "./reveal.js";
import { diffText, useSelectAll } from "./selectAll.js";
import { commentsChanged, SendBar, useReviewComments } from "./comments.js";
import { dropDraft, editDraftKey, newDraftKey } from "./drafts.js";
import { FindBar } from "./FindBar.js";
import { editorLine } from "./splitview.js";
import { DiffCache, type DiffRequest } from "./diffcache.js";
import { diffTokensFor, useDiffTokens } from "./tokens.js";
import { findChangedFile } from "../viewer/logic.js";
import { OverviewRuler } from "./OverviewRuler.js";
import { markRuns, pairKinds, rowKinds } from "./overview.js";
import { splitRows } from "./splitview.js";
import { CommitPicker, readHistory } from "./CommitPicker.js";
import { openReview, switchReview } from "./open.js";
import { FileHead, ReviewHead } from "./ReviewHead.js";
import { Rehearsal } from "./Rehearsal.js";
import { inAmo } from "../lib/where.js";
import { VisualReview } from "./VisualReview.js";
import { WindowPlaceholder } from "../shell/WindowControls.js";
import { TurnReview } from "./TurnReview.js";
import { ReportReview } from "./ReportReview.js";
import { formalCommitFiles, planeDeliveryFiles, projectDeliveryFiles } from "../teamtasks/planeDeliveryFiles.js";
import { SessionChangesReview } from "./SessionChangesReview.js";
import { useReviewDrag } from "./useReviewDrag.js";
import { RemoteReviewScope, RemoteStaleBar, remoteProjectPath, remoteWorkspace, useRemoteReview } from "../remote/reviewer.js";

// The Git Review window (#review?workspace=…&session=…): a project's changed files on the left, one file's diff on
// the right, comments on lines, and "发给会话" to send the drafts to a session as one message. With `&commit=…`
// (S13-B, from 历史) it shows one commit's changes against its first parent instead, read-only.

export function ReviewApp() {
  return location.hash.startsWith("#review?report=") ? <ReportReview /> : <WorkspaceReview />;
}

function WorkspaceReview() {
  const host = useHostState();
  const [target, setTarget] = useState<ReviewTarget | null>(() => parseReviewHash(location.hash));
  const settings = useSettings(host.kind === "ready" && target?.planeDelivery ? host.link : { url: "", token: "" });
  // Opened again for another session: the window stays, the hash changes.
  useEffect(() => {
    const on = () => setTarget(parseReviewHash(location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  if (host.kind !== "ready") return <WindowPlaceholder title="Git Review">{host.kind === "connecting" ? "正在连接 Host…" : `未连接：${host.reason}`}</WindowPlaceholder>;
  if (!target) return <WindowPlaceholder title="Git Review">项目不存在或已移除。</WindowPlaceholder>;
  // 远程 Reviewer (2026-11-02): a remote task's project (`remote`), read through this Host from the computer it runs on.
  return (
    <RemoteReviewScope link={host.link} state={host.state} taskId={target.remote} gone={<WindowPlaceholder title="Git Review">这个远程任务已经不在这台电脑上了。</WindowPlaceholder>}>
      {(link, remote) => {
        const ws = remote ? remoteWorkspace(target.workspaceId, remote.device) : host.state.workspaces.find((w) => w.id === target.workspaceId);
        if (!ws) return <WindowPlaceholder title="Git Review">项目不存在或已移除。</WindowPlaceholder>;
        if (target.planeDelivery) return workbenchEntries(settings).teamTasksEnabled
          ? <PlaneDeliveryReview key={`${ws.id}:plane:${target.planeDelivery.taskId}:${target.planeDelivery.resultId}`} link={link} state={host.state} workspace={ws} delivery={target.planeDelivery} nonce={target.nonce ?? ""} />
          : <WindowPlaceholder title="Git Review">{settings ? "团队任务入口已关闭。" : "正在读取团队任务设置…"}</WindowPlaceholder>;
        if (target.sessionId && target.sessionChanges) {
          const session = !remote ? host.state.sessions.find((s) => s.id === target.sessionId && s.workspaceId === ws.id) : undefined;
          const cwd = session?.cwd;
          const canSend = !!session && !session.archivedAt && session.runtime !== "remote" && session.writer !== "terminal-handoff";
          return (
            <SessionChangesReview
              key={`${ws.id}:session:${target.sessionId}`}
              link={link}
              workspace={cwd ? { ...ws, path: cwd } : ws}
              sessionId={target.sessionId}
              file={target.file ?? null}
              nonce={target.nonce ?? ""}
              canSendToSession={canSend}
            />
          );
        }
        if (target.sessionId && target.turnItemId) {
          const cwd = !remote && host.state.sessions.find(s => s.id === target.sessionId && s.workspaceId === ws.id)?.cwd;
          return <TurnReview key={`${ws.id}:${target.sessionId}:${target.turnItemId}`} link={link} workspace={cwd ? { ...ws, path: cwd } : ws} sessionId={target.sessionId} turnItemId={target.turnItemId} file={target.file ?? null} nonce={target.nonce ?? ""} />;
        }
        const worktree = target.worktreeSessionId
          ? host.state.sessions.find((s) => s.id === target.worktreeSessionId && s.workspaceId === ws.id)?.cwd
          : undefined;
        if (target.worktreeSessionId && !worktree) return <WindowPlaceholder title="Git Review">找不到这个项目的会话工作树。</WindowPlaceholder>;
        return (
          <ReviewPage
            key={`${ws.id}@${target.worktreeSessionId ?? ""}@${target.commit ?? ""}@${target.base ?? ""}`}
            link={link}
            state={host.state}
            workspace={worktree ? { ...ws, path: worktree } : ws}
            worktreeSessionId={target.worktreeSessionId}
            sessionId={target.sessionId ?? null}
            commit={target.commit ?? null}
            base={target.base ? { sha: target.base, label: target.baseLabel ?? null } : null}
            select={target.file ? { path: target.file, nonce: target.nonce ?? "" } : null}
            refresh={target.nonce}
          />
        );
      }}
    </RemoteReviewScope>
  );
}

function PlaneDeliveryReview({ link, state, workspace, delivery, nonce }: {
  link: HostLink; state: StateSnapshot; workspace: Workspace; delivery: NonNullable<ReviewTarget["planeDelivery"]>; nonce: string;
}) {
  const [scope, setScope] = useState<"recorded" | { base: string; commit: string; files: Set<string>; nonce: string }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const load = async () => {
      const job = await call(link, "GET /api/team-board/local/:id/bot", { id: delivery.taskId });
      // Original-directory deliveries still use the Host's recorded edits.
      if (!job || job.useWorktree === false) return "recorded" as const;
      const { split } = planeDeliveryFiles(job);
      if (!split || job.rootTaskId !== delivery.taskId || job.workspaceId !== workspace.id || job.delivery?.resultId !== delivery.resultId) throw new Error("工单交付已变化，请回到工单重新打开。");
      const { root } = await call(link, "GET /api/workspaces/:id/git/status", { id: workspace.id });
      if (!root) throw new Error("无法确认项目的仓库根目录。");
      return { base: split.base, commit: split.commit, files: projectDeliveryFiles(root, workspace.path, split.formal), nonce };
    };
    setError("");
    load().then(value => { if (live) setScope(value); }, cause => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [link, workspace.id, workspace.path, delivery.taskId, delivery.resultId, nonce]);
  if (!scope || scope !== "recorded" && scope.nonce !== nonce) return <WindowPlaceholder title="Git Review">{error || "正在核对工单交付…"}</WindowPlaceholder>;
  if (scope === "recorded") return <TurnReview link={link} workspace={workspace} planeDelivery={delivery} file={null} nonce={nonce} />;
  return <ReviewPage link={link} state={state} workspace={workspace} sessionId={null} commit={scope.commit} base={{ sha: scope.base, label: null }} formalFiles={scope.files} />;
}

/** A file the page was asked to show (stage 13: 用 git diff 看, and the viewer's 改动 mode). */
export interface ReviewSelect {
  /** Absolute, or relative to the project. */
  path: string;
  /** A new value asks again (the same file opened twice). */
  nonce: string;
}

type Toast = { text: string; error?: boolean } | null;

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "");

type ChosenBase = { ref: string; mode: GitBaseMode };
const basePrefKey = (scope: string) => `amo:review:base:${scope}`;
function readChosenBase(scope: string): ChosenBase | null {
  const raw = readStoredJson(basePrefKey(scope));
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { ref?: unknown; mode?: unknown };
  if (typeof r.ref !== "string" || !r.ref.trim()) return null;
  return { ref: r.ref.trim(), mode: isGitBaseMode(r.mode) ? r.mode : "merge-base" };
}
function writeChosenBase(scope: string, next: ChosenBase | null): void {
  if (next) writeStoredJson(basePrefKey(scope), next);
  else writeStored(basePrefKey(scope), null);
}

export function ReviewPage({
  link,
  state,
  workspace,
  sessionId,
  worktreeSessionId,
  commit = null,
  formalFiles,
  base: given = null,
  select = null,
  refresh,
  embedded = false,
  inactive = false,
  only = null,
  highlights = null,
  fileKeys = "plain",
}: {
  link: HostLink;
  state: StateSnapshot;
  workspace: Workspace;
  sessionId: string | null;
  worktreeSessionId?: string;
  /** A commit's window (S13-B, from 历史): that commit's changes, read-only. */
  commit?: string | null;
  /** Only for a Plane delivery. An empty set must never expand to the whole candidate. */
  formalFiles?: ReadonlySet<string>;
  /**
   * 外部打开 Review (2026-10-18): what to compare with instead — the working tree against it (本分支 with this base,
   * comments as usual), or with `commit`, the commit against it.
   */
  base?: { sha: string; label: string | null } | null;
  select?: ReviewSelect | null;
  /** Reopening the whole project's working-tree review also reloads its listing and cached diffs. */
  refresh?: string;
  /** Inside the viewer window (its 改动 mode): the viewer names the window. */
  embedded?: boolean;
  /** Kept but not in front (the viewer's 文件 mode): keys are not its own. */
  inactive?: boolean;
  /**
   * 查看包 (2026-10-23): the files (relative to the project) the agent points at — a group of their own above the rest
   * of the changes; those without changes in it are named.
   */
  only?: readonly string[] | null;
  /** 查看包: the agent's 重点 on lines of the changed files, by path. */
  highlights?: ReadonlyMap<string, readonly ViewMark[]> | null;
  /**
   * Which keys switch files: `plain` j / k (and ↓ / ↑), or only Ctrl+J / Ctrl+K where j / k drive a list outside
   * (a 查看包 of several items). Ctrl+J / Ctrl+K always do.
   */
  fileKeys?: "plain" | "ctrl";
}) {
  // 远程 Reviewer (2026-11-02): a remote task's project — its history's commits open in remote windows too.
  const remote = useRemoteReview();
  const own = remote ? { remote: remote.taskId } : worktreeSessionId ? { worktreeSessionId } : {};
  const gitScope = useMemo((): Record<string, string> => {
    if (worktreeSessionId) return { worktree: worktreeSessionId };
    return {};
  }, [worktreeSessionId]);
  const draftScope = worktreeSessionId ? `${workspace.id}:${workspace.path}` : workspace.id;
  // The files a 查看包 asked for, by lower-cased path (a rename counts by either name).
  const onlyKeys = useMemo(() => (only?.length ? new Set(only.map((p) => p.toLowerCase())) : null), [only]);
  const isFocus = useCallback((f: GitChangedFile) => !!onlyKeys && (onlyKeys.has(f.path.toLowerCase()) || (!!f.oldPath && onlyKeys.has(f.oldPath.toLowerCase()))), [onlyKeys]);
  // The order j / k go through: the files pointed at first, then the rest.
  const orderOf = useCallback(
    (files: readonly GitChangedFile[], layout: ListLayout) => (onlyKeys ? [...fileOrder(files.filter(isFocus), layout), ...fileOrder(files.filter((f) => !isFocus(f)), layout)] : fileOrder(files, layout)),
    [onlyKeys, isFocus],
  );
  const [range, setRange] = useState<GitRange>(given && !commit ? "branch" : "working");
  // User-chosen comparison base branch for "本分支全部" (remembered per workspace/worktree; ignored initially when opened with an explicit `given` base).
  const [chosenBase, setChosenBase] = useState<ChosenBase | null>(() => (given || commit ? null : readChosenBase(draftScope)));
  const [clearedGiven, setClearedGiven] = useState(false);
  const [pickingBase, setPickingBase] = useState(false);
  const activeGiven = clearedGiven ? null : given;
  // The view choices stay on this machine.
  const [prefs, setPrefs] = useState<ReviewPrefs>(readPrefs);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  useEffect(() => writePrefs(prefs), [prefs]);
  const pref = useCallback(<K extends keyof ReviewPrefs>(key: K, value: ReviewPrefs[K]) => setPrefs((p) => ({ ...p, [key]: value })), []);
  const mode = prefs.mode;
  const layout = prefs.diffLayout;
  // A switch of view keeps the line being commented (or the one at the top) where it was on screen (S14-A).
  const scroller = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef<ViewAnchor | null>(null);
  const rowsRef = useRef<readonly DiffRow[]>([]);
  const keepPlace = () => {
    const el = scroller.current;
    pendingAnchor.current = el ? captureAnchor(el, rowsRef.current) : null;
  };
  const setMode = (m: DiffMode) => {
    if (m === mode) return;
    keepPlace();
    pref("mode", m);
  };
  const setModeRef = useRef(setMode);
  setModeRef.current = setMode;
  const setLayout = (next: DiffLayout) => {
    if (next === layout) return;
    keepPlace();
    pref("diffLayout", next);
  };
  const nextLayoutRef = useRef(() => setLayout(nextDiffLayout(layout)));
  nextLayoutRef.current = () => setLayout(nextDiffLayout(layout));
  const [menu, setMenu] = useState<FileMenuAt | null>(null);
  const [vscode, setVscode] = useState(false);
  const [changes, setChanges] = useState<GitChanges | null>(null);
  // A commit's window: the commit and its files (`changes` stays empty).
  const [shownCommit, setShownCommit] = useState<GitCommitChanges | null>(null);
  // 历史: from its button (typing into the search box) or from h (j / k pick, typing starts a search).
  const [picking, setPicking] = useState<null | "search" | "keys">(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [showSent, setShowSent] = useState(false);
  const [draftAt, setDraftAt] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const setToast = (t: Toast) => void (t && showToast(t));

  // Diffs once read stay (刷新 forgets them); neighbours and the file under the pointer are read ahead, and their
  // colours worked out ahead in the highlight worker.
  const cache = useMemo(
    () =>
      new DiffCache(
        ({ range: r, base, file: f, commit: sha }) =>
          sha
            ? call(link, "GET /api/workspaces/:id/git/commit-diff", { id: workspace.id }, undefined, { ...gitScope, sha, base, path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}) })
            : call(link, "GET /api/workspaces/:id/git/diff", { id: workspace.id }, undefined, {
                ...gitScope,
                range: r,
                path: f.path,
                ...(f.oldPath ? { oldPath: f.oldPath } : {}),
                base,
                untracked: f.untracked ? "1" : "0",
              }),
        (d) => void diffTokensFor(d),
      ),
    [link, workspace.id, gitScope],
  );

  useEffect(() => {
    if (embedded) return;
    const c = shownCommit?.commit;
    document.title = commit ? `提交 ${short(c?.sha ?? commit)}${c ? ` · ${c.subject}` : ""} · ${workspace.name}` : `Git Review · ${workspace.name}`;
  }, [workspace.name, commit, shownCommit, embedded]);

  const fail = (err: unknown, prefix = "") => setToast({ text: prefix + (err instanceof HostApiError ? err.message : String(err)), error: true });

  // "VS Code 打开" shows only when the machine has VS Code.
  useEffect(() => {
    let live = true;
    openInApps(link)
      .then((a) => live && setVscode(a.vscode))
      .catch(() => live && setVscode(false));
    return () => {
      live = false;
    };
  }, [link]);
  const absolutePath = (path: string) => {
    const sep = workspace.path.includes("\\") ? "\\" : "/";
    return `${workspace.path.replace(/[\\/]+$/, "")}${sep}${path.replace(/\//g, sep)}`;
  };
  const fileRef = (f: GitChangedFile) => worktreeSessionId ? { path: absolutePath(f.path) } : { path: f.path, workspaceId: workspace.id };
  const openFile = (f: GitChangedFile, app: FileMenuAction, line?: number) => {
    const ref = fileRef(f);
    // 远程 Reviewer (2026-11-02): a remote task's file opens in the remote viewer, fetched from its computer.
    if (app === "viewer" && remote) return openViewer({ path: remoteProjectPath(f.path), remote: remote.taskId, ...(line ? { line } : {}) });
    if (app === "viewer") return openViewer({ ...ref, ...(line ? { line } : {}) });
    if (app === "copy") return void copyText(absolutePath(f.path)).then(() => setToast({ text: "已复制路径" }));
    if (app === "browser") return void openInDefault(link, ref).catch((err: unknown) => fail(err, "浏览器打开失败："));
    (app === "vscode" ? openInEditor(link, ref, line) : revealInExplorer(link, ref)).catch((err: unknown) => fail(err, app === "vscode" ? "VS Code 打开失败：" : "在资源管理器中显示失败："));
  };

  const { closed, toggleFolder } = useFileFolders(selected, prefs.layout);

  // The changed files of the range; the selection stays on its file when it is still changed.
  useEffect(() => {
    if (commit) return;
    let live = true;
    setLoadError(null);
    const branchBase: Record<string, string> =
      range !== "branch"
        ? {}
        : chosenBase
          ? { baseRef: chosenBase.ref, baseMode: chosenBase.mode }
          : activeGiven
            ? { base: activeGiven.sha, ...(activeGiven.label ? { label: activeGiven.label } : {}) }
            : {};
    call(link, "GET /api/workspaces/:id/git/changes", { id: workspace.id }, undefined, { ...gitScope, range, ...branchBase })
      .then((c) => {
        if (!live) return;
        setChanges(c);
        setSelected((cur) => (cur && c.files.some((f) => f.path === cur) ? cur : (orderOf(c.files, prefsRef.current.layout)[0]?.path ?? null)));
      })
      .catch((err: unknown) => {
        if (!live) return;
        // If a remembered base branch was deleted or became invalid, fall back to the auto-detected default base.
        if (range === "branch" && chosenBase && err instanceof HostApiError && (err.status === 404 || err.status === 400)) {
          const gone = chosenBase.ref;
          writeChosenBase(draftScope, null);
          setChosenBase(null);
          showToast({ text: `对比分支「${gone}」不可用，已切回默认基准`, error: true });
          return;
        }
        setChanges(null);
        setLoadError(err instanceof HostApiError ? err.message : String(err));
      });
    return () => {
      live = false;
    };
  }, [link, workspace.id, gitScope, range, reload, commit, activeGiven?.sha, activeGiven?.label, chosenBase?.ref, chosenBase?.mode, draftScope]); // eslint-disable-line react-hooks/exhaustive-deps -- the base by value
  // 历史 & 分支 read ahead, once the window's own files are in (and again on 刷新): h / b open them at once.
  const hasHistory = !!commit || !!changes?.status.repo;
  useEffect(() => {
    if (!hasHistory) return;
    const t = setTimeout(() => {
      readHistory(link, workspace.id, worktreeSessionId).catch(() => undefined);
      if (!commit) readBranches(link, workspace.id, worktreeSessionId).catch(() => undefined);
    }, 300);
    return () => clearTimeout(t);
  }, [link, workspace.id, worktreeSessionId, hasHistory, commit, reload]);
  // A commit's files, once: a commit does not change.
  useEffect(() => {
    if (!commit) return;
    let live = true;
    call(link, "GET /api/workspaces/:id/git/commit", { id: workspace.id }, undefined, { ...gitScope, sha: commit, ...(given ? { base: given.sha } : {}) })
      .then((c) => {
        if (!live) return;
        const shown = formalFiles ? { ...c, files: formalCommitFiles(c.files, formalFiles) } : c;
        setShownCommit(shown);
        setSelected(orderOf(shown.files, prefsRef.current.layout)[0]?.path ?? null);
      })
      .catch((err: unknown) => live && setLoadError(err instanceof HostApiError ? err.message : String(err)));
    return () => {
      live = false;
    };
  }, [link, workspace.id, gitScope, commit, given?.sha, formalFiles]); // eslint-disable-line react-hooks/exhaustive-deps -- the base by value

  // Asked for a file (用 git diff 看): the uncommitted changes (or, opened with a base, the working tree against it), read
  // again, then that file, or a word that it has none.
  const wanted = useRef<ReviewSelect | null>(null);
  const lastOpen = useRef(refresh);
  useEffect(() => {
    if (lastOpen.current === refresh) return;
    lastOpen.current = refresh;
    if (select || commit) return;
    setRange(given ? "branch" : "working");
    cache.clear();
    setReload((n) => n + 1);
  }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps
  // The open that last read the changes: on mounting they are being read anyway, and the same open again (the viewer
  // resolving a relative path once the file is read) needs no second read (2026-10-20: git ran twice or three times).
  const readFor = useRef<string | null>(null);
  const pickWanted = (c: GitChanges) => {
    const want = wanted.current;
    if (!want || c.range !== (given ? "branch" : "working")) return;
    wanted.current = null;
    const hit = findChangedFile(c.files, want.path, workspace.path);
    if (hit) setSelected(hit.path);
    else if (c.status.repo) setToast({ text: "这个文件没有未提交的改动" });
  };
  // A commit is immutable, but reopening it may select a different file in its existing window.
  useEffect(() => {
    if (!commit || !select || !shownCommit) return;
    const hit = findChangedFile(shownCommit.files, select.path, workspace.path);
    if (hit) setSelected(hit.path);
    else setToast({ text: "这个文件在所选提交范围内没有改动" });
  }, [commit, shownCommit, select?.path, select?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!select || commit) return;
    wanted.current = select;
    const mounting = readFor.current === null;
    const sameOpen = !!select.nonce && readFor.current === select.nonce;
    readFor.current = select.nonce;
    setRange(given ? "branch" : "working");
    if (mounting) return;
    if (sameOpen) {
      if (changes) pickWanted(changes);
      return;
    }
    cache.clear();
    setReload((n) => n + 1);
  }, [select?.path, select?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (changes) pickWanted(changes);
  }, [changes]); // eslint-disable-line react-hooks/exhaustive-deps

  // What the list shows: the range's changes, or the commit's files.
  const all = commit ? shownCommit : changes;
  const listed = all;
  const groups = useMemo(() => (listed && onlyKeys ? { focus: listed.files.filter(isFocus), rest: listed.files.filter((f) => !isFocus(f)) } : null), [listed, onlyKeys, isFocus]);
  // Asked-for files that have no changes in this range.
  const unchanged = useMemo(() => (all && only?.length ? only.filter((p) => !all.files.some((f) => f.path.toLowerCase() === p.toLowerCase() || f.oldPath?.toLowerCase() === p.toLowerCase())) : []), [all, only]);
  const file = listed?.files.find((f) => f.path === selected) ?? null;
  const fileKey = file ? `${file.oldPath ?? ""}>${file.path}` : "";
  // The commit the listing compared with: a diff then takes one git call.
  const base = commit ? (shownCommit?.base ?? null) : changes?.status.repo && changes.range === range ? rangeBase(range, changes.status) : null;
  const sha = shownCommit?.commit.sha ?? null;
  const request = useCallback((f: GitChangedFile): DiffRequest | null => (base ? { range, base, file: f, ...(sha ? { commit: sha } : {}) } : null), [range, base, sha]);
  // Another file or range: start over. A refresh keeps the page (and a comment being written) until the new diff arrives.
  useEffect(() => {
    setDraftAt(null);
    setActive(null);
  }, [fileKey, range]);
  useEffect(() => {
    const req = file && request(file);
    if (!req) {
      if (!file) setDiff(null);
      return;
    }
    // Read before (or read ahead): at once, no request.
    const hit = cache.peek(req);
    if (hit) {
      setDiff(hit);
      return;
    }
    let live = true;
    cache
      .load(req)
      .then((d) => live && setDiff(d))
      .catch((err: unknown) => live && fail(err));
    return () => {
      live = false;
    };
    // The file object changes on every reload; its identity is its path and old path.
  }, [cache, request, fileKey, reload]);

  // A commit's window is read-only: no comments there. Shared with the window's other views of them (the viewer).
  const comments = useReviewComments(link, workspace.id, !commit, worktreeSessionId);
  const loadComments = () => commentsChanged(workspace.id);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  // The diff of the file and range in front (a refresh or a switch is on its way otherwise).
  const shown = diff && file && diff.path === file.path && (sha ? diff.commit === sha : !diff.commit && diff.range === range) ? diff : null;
  const rows = useMemo(() => (shown ? diffRows(shown, mode) : []), [shown, mode]);
  const changeRows = useMemo(() => changeStarts(rows), [rows]);
  // The overview ruler's items: rows, or side-by-side pairs.
  const pairs = useMemo(() => layout === "split" ? splitRows(rows) : null, [rows, layout]);
  const rulerKinds = useMemo(() => pairs ? pairKinds(pairs) : rowKinds(rows), [rows, pairs]);
  rowsRef.current = rows;
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (anchor && scroller.current) void restoreAnchor(scroller.current, rows, anchor);
  }, [rows, layout]);
  const { placed, elsewhere } = useMemo(() => placeComments(comments, selected ?? "", range, rows), [comments, selected, range, rows]);
  const order = useMemo(() => orderOf(listed?.files ?? [], prefs.layout), [listed, prefs.layout, orderOf]);
  // Syntax colours of both versions, from the highlight worker; plain text until they arrive.
  const tokens = useDiffTokens(shown);
  // Once the file in front is shown, the next files (and the one before) are read ahead.
  useEffect(() => {
    if (!shown) return;
    const i = order.findIndex((f) => f.path === shown.path);
    if (i < 0) return;
    cache.prefetch([order[i + 1], order[i + 2], order[i - 1], order[i + 3]].flatMap((f) => (f && request(f) ? [request(f)!] : [])));
  }, [shown, order, cache, request]);
  const readAhead = useCallback(
    (f: GitChangedFile) => {
      const req = request(f);
      if (req && !cache.peek(req)) cache.prefetch([req]);
    },
    [cache, request],
  );
  const drafts = comments.filter((c) => c.state === "draft");
  const sentCount = comments.length - drafts.length;
  const perFile = draftCounts(comments);

  // A row n / p moved to, or a located comment's line (by its key), scrolls into view; its chunk is drawn first.
  const [scrollTo, setScrollTo] = useState<{ row: number } | { key: string } | null>(null);
  useEffect(() => {
    if (!scrollTo) return;
    setScrollTo(null);
    const row = "row" in scrollTo ? scrollTo.row : rows.findIndex((r) => r.key === scrollTo.key);
    if (row < 0 || !scroller.current) return;
    void revealRow(scroller.current, row).then((el) => el?.scrollIntoView({ block: "center" }));
  }, [scrollTo, rows]);

  // The commented lines of the file in front, for Tab.
  const markRows = useMemo(() => rows.flatMap((r, i) => (r.kind === "line" && placed.has(r.key) ? [i] : [])), [rows, placed]);
  const reread = () => {
    cache.clear();
    setReload((n) => n + 1);
  };
  const rereadRef = useRef(reread);
  rereadRef.current = reread;
  const pickBase = (ref: string, mode: GitBaseMode) => {
    const next: ChosenBase = { ref, mode };
    writeChosenBase(draftScope, next);
    setChosenBase(next);
    setClearedGiven(false);
    setRange("branch");
    cache.clear();
  };
  const resetBase = () => {
    writeChosenBase(draftScope, null);
    setChosenBase(null);
    setClearedGiven(true);
    cache.clear();
  };

  // j / k (or ↓ / ↑) between files, n / p (or l / ;) between changes, h opens 历史, b picks base branch, w / s page the file up / down,
  // a / d 只看改动 / 完整文件 (2026-10-22); q through the ranges, e through layouts, r 刷新, Tab / Shift+Tab between
  // the commented lines (2026-10-23); not while typing or picking.
  useEffect(() => {
    if (inactive || picking || pickingBase) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.altKey || el?.closest?.("input, textarea, select, [contenteditable]") || document.querySelector(".rb-modal")) return;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      // Ctrl+J / Ctrl+K switch files always; plain j / k (↓ / ↑) unless a list outside takes them (2026-10-23).
      const ctrlFile = e.ctrlKey && (k === "j" || k === "k");
      if (e.ctrlKey && !ctrlFile) return;
      if (ctrlFile || (fileKeys === "plain" && (k === "j" || k === "k" || k === "ArrowDown" || k === "ArrowUp"))) {
        if (!order.length) return;
        e.preventDefault();
        setSelected((cur) => {
          const i = order.findIndex((f) => f.path === cur);
          const next = k === "j" || k === "ArrowDown" ? Math.min(order.length - 1, i + 1) : Math.max(0, i - 1);
          return order[next]!.path;
        });
      } else if (fileKeys === "ctrl" && (k === "j" || k === "k")) {
        // The list outside's.
        return;
      } else if (k === "n" || k === "p" || k === "l" || k === ";") {
        // l / ; sit next to j / k: l on to the next change like j, ; back like k.
        const on = k === "n" || k === "l";
        const to = step(changeRows, active ?? (on ? -1 : rows.length), on ? 1 : -1);
        if (to === null) return;
        e.preventDefault();
        setActive(to);
        setScrollTo({ row: to });
      } else if (k === "h" && (commit || changes?.status.repo)) {
        e.preventDefault();
        setPicking("keys");
      } else if (k === "b" && !commit && changes?.status.repo) {
        e.preventDefault();
        setPickingBase(true);
      } else if (k === "w" || k === "s") {
        const el = scroller.current;
        if (!el) return;
        e.preventDefault();
        // A page, less a few lines kept on screen to read on from.
        el.scrollBy({ top: (k === "s" ? 1 : -1) * Math.max(40, el.clientHeight - 60) });
      } else if (k === "a" || k === "d") {
        e.preventDefault();
        setModeRef.current(k === "a" ? "changes" : "full");
      } else if (k === "q" && !commit) {
        e.preventDefault();
        setRange((cur) => nextOf(GIT_RANGES.map((r) => r.id), cur));
      } else if (k === "e") {
        e.preventDefault();
        nextLayoutRef.current();
      } else if (k === "r" && !commit) {
        e.preventDefault();
        rereadRef.current();
      } else if (k === "Tab") {
        const to = cycle(markRows, active, e.shiftKey ? -1 : 1);
        // No comment here: Tab moves the focus as usual.
        if (to === null) return;
        e.preventDefault();
        setActive(to);
        setScrollTo({ row: to });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [order, changeRows, markRows, active, rows.length, inactive, picking, pickingBase, commit, changes, fileKeys]);

  // Ctrl+A selects the file's diff, not the file list and its key hints; Ctrl+C then copies all of its rows, drawn or
  // not, marked + / - as a diff (2026-11-05).
  useSelectAll(!inactive && !picking && !pickingBase, () => scroller.current?.querySelector<HTMLElement>(".gr-lines") ?? null, () => diffText(rows));

  const status = changes?.status;
  const listProps = {
    layout: prefs.layout,
    selected,
    active: !inactive,
    perFile,
    closed,
    onToggle: toggleFolder,
    onSelect: setSelected,
    onHover: readAhead,
    onMenu: (f: GitChangedFile, x: number, y: number) => setMenu({ file: f, x, y }),
  };
  // The 重点 of the file in front, and where they and the comments are on the ruler.
  const fileMarks = file ? (highlights?.get(file.path.toLowerCase()) ?? null) : null;
  const rulerMarks = useMemo(() => {
    const hl = new Set<string>();
    for (const h of fileMarks ?? []) for (let n = h.from; n <= h.to; n++) hl.add(`new:${n}`);
    const notes = new Set(placed.keys());
    if (pairs) {
      const keysOf = (i: number) => {
        const p = pairs[i]!;
        return p.kind === "hunk" ? [] : [p.left?.row.key, p.right?.row.key].filter((k): k is string => !!k);
      };
      return [...markRuns(pairs.length, keysOf, hl, "hl"), ...markRuns(pairs.length, keysOf, notes, "note")];
    }
    const keysOf = (i: number) => [rows[i]!.key];
    return [...markRuns(rows.length, keysOf, hl, "hl"), ...markRuns(rows.length, keysOf, notes, "note")];
  }, [rows, pairs, fileMarks, placed]);
  // VS Code opens at the line n / p moved to (or that was clicked), else at the line being commented, else at the top.
  const draftRow = draftAt ? rows.findIndex((r) => r.key === draftAt) : -1;
  const openLine = editorLine(rows, active ?? (draftRow >= 0 ? draftRow : null));
  const closeMenu = useCallback(() => setMenu(null), []);
  // Ctrl+F: the rows' text (hunk headers are not searched).
  const findTexts = useMemo(() => rows.map((r) => (r.kind === "line" ? r.line.text : "")), [rows]);
  const findCell = layout === "rider" ? ".gr-rider-code" : ".gr-text";

  const rangeName = GIT_RANGES.find(r => r.id === range)?.label;
  useReviewDrag(listed && !loadError && (commit || changes?.range === range && status?.repo) ? {
    workspace, files: listed.files, truncated: listed.truncated, selected: file?.path ?? null,
    scope: [sha ? "提交 " + sha : rangeName, status?.repo && status.branch, range === "branch" && status?.repo && status.base,
      base && "对比基准 " + base].filter(Boolean).join(" · "),
    async diff(f) {
      const req = request(f);
      const patch = f.path === shown?.path ? shown : req && await cache.load(req);
      if (!patch) return "暂时无法读取差异。";
      if (patch.tooLarge) return "文件太大，Review 未加载文字差异。";
      if (patch.binary) return "二进制文件，没有文字差异。";
      return diffText(diffRows(patch, "changes"));
    },
  } : null, embedded);

  return (
    <div className="gr-app" data-bot-surface={embedded ? undefined : ""}>
      <ReviewHead
        tools={!remote && !commit && !workspace.archivedAt && <>
          <VisualReview link={link} workspaceId={workspace.id} taskId={state.sessions.find(s => s.id === sessionId)?.taskId ?? undefined}/>
          {inAmo() && status?.repo && <Rehearsal link={link} workspaceId={workspace.id} worktree={worktreeSessionId} tasks={state.tasks} sessionTask={state.sessions.find(s => s.id === sessionId)?.taskId}/>}
        </>}
        workspaceName={formalFiles ? `正式改动 · ${workspace.name}` : workspace.name}
        worktreePath={worktreeSessionId ? workspace.path : undefined}
        commit={commit}
        shownCommit={shownCommit}
        status={status}
        range={range}
        mode={mode}
        layout={layout}
        onHistory={() => setPicking("search")}
        {...(!commit && status?.repo ? { onPickBase: () => setPickingBase(true) } : {})}
        onRange={setRange}
        onMode={setMode}
        onLayout={setLayout}
        onRefresh={reread}
        titleBar={!embedded}
      />
      {/* A remote task's Review, its computer away: the copy from last time (a pack's window says so itself). */}
      {remote && !embedded && <RemoteStaleBar taskId={remote.taskId} />}

      {status && !status.repo ? (
        <div className="placeholder" data-testid="review-not-git">
          {status.reason ?? "不是 git 仓库"}：{workspace.path} 不在 git 管理之下，没有可以 Review 的改动。
        </div>
      ) : (
        <div className="gr-body">
          <nav className="gr-files" aria-label="改动的文件" style={{ width: prefs.listWidth }}>
            <FileListHead summary={listed ? `${listed.files.length} 个文件` : loadError ? "" : "正在读取…"} layout={prefs.layout} onChange={(layout) => pref("layout", layout)} />
            <div className="gr-files-hint gr-dim" data-testid="review-keys">{fileKeys === "ctrl" ? "Ctrl+J / K" : "J / K"} 切换文件，L / ;（或 N / P）跳到改动，Tab 跳到批注，W / S 上下翻页，A 只看改动，D 完整文件，E 切换版式，Q 切换范围，B 切换对比分支，R 刷新，H 历史，Ctrl+A 全选这个文件的改动</div>
            {loadError && (
              <div className="gr-empty" data-testid="review-commit-error">
                {commit ? "读不到这个提交：" : "无法读取改动："}{loadError}
              </div>
            )}
            {unchanged.length > 0 && (
              <div className="gr-empty" data-testid="review-unchanged" title={unchanged.join("\n")}>
                {unchanged.length === only?.length ? "这几个文件" : unchanged.map((p) => p.split("/").pop()).join("、")}在这个范围里没有改动
              </div>
            )}
            {listed && !listed.files.length && !unchanged.length && <div className="gr-empty">{commit ? "这个提交没有改动这个项目里的文件。" : "这个范围没有改动。"}</div>}
            {listed?.truncated && <div className="gr-empty">改动的文件太多，只列出前 {listed.files.length} 个。</div>}
            {listed &&
              (groups ? (
                <>
                  {groups.focus.length > 0 && (
                    <>
                      <div className="gr-group-head focus" data-testid="review-group" data-group="focus">
                        重点文件 <span className="gr-dim">{groups.focus.length}</span>
                      </div>
                      <FileList group="focus" files={groups.focus} {...listProps} />
                    </>
                  )}
                  {groups.rest.length > 0 && (
                    <>
                      <div className="gr-group-head" data-testid="review-group" data-group="rest">
                        其他改动 <span className="gr-dim">{groups.rest.length}</span>
                      </div>
                      <FileList group="rest" files={groups.rest} {...listProps} />
                    </>
                  )}
                </>
              ) : (
                <FileList files={listed.files} {...listProps} />
              ))}
          </nav>
          <Splitter width={prefs.listWidth} onChange={(w) => pref("listWidth", w)} />

          <section className="gr-diff" aria-label="文件改动" data-bot-surface={!embedded && file ? "" : undefined}>
            {file && <FileHead link={link} fileRef={fileRef(file)} file={file} vscode={vscode} openLine={openLine} lineChosen={active !== null} onOpen={(app, line) => openFile(file, app, line)} />}
            <div className="gr-scroll-wrap">
              {file && shown && (
                <FindBar
                  active={!inactive}
                  container={scroller}
                  texts={findTexts}
                  rowSelector={(row) => `[data-row="${row}"] ${findCell}`} cellSelector={findCell}
                  fromRow={() => {
                    const el = scroller.current;
                    const a = el && captureAnchor(el, rows);
                    return a ? Math.max(0, rows.findIndex((r) => r.kind === "line" && r.side === a.side && r.number === a.number)) : 0;
                  }}
                  onCurrent={setActive}
                />
              )}
              {/* With the overview ruler, the ruler is the vertical scrollbar (B2). */}
              <div className={file && shown && rows.length > 0 ? "gr-scroll ruled" : "gr-scroll"} ref={scroller}>
                {!file && listed && <div className="gr-notice">选择左侧的文件查看改动。</div>}
                {file && !shown && <div className="gr-notice gr-loading">正在读取…</div>}
                {file && shown && (
                  <DiffView
                    diff={shown}
                    rows={rows}
                    layout={layout}
                    tokens={tokens}
                    placed={placed}
                    elsewhere={elsewhere}
                    showSent={showSent}
                    draftAt={draftAt}
                    active={active}
                    busy={busy}
                    readOnly={!!commit}
                    {...(fileMarks ? { highlights: fileMarks } : {})}
                    draftKey={(rowKey) => newDraftKey(draftScope, file.path, rowKey)}
                    onDraft={setDraftAt}
                    onActivate={setActive}
                    onAdd={(row, note) =>
                      run(async () => {
                        await call(link, "POST /api/workspaces/:id/review-comments", { id: workspace.id }, { range, path: file.path, side: row.side, line: row.number, lineText: row.line.text, note }, worktreeSessionId ? gitScope : undefined);
                        dropDraft(newDraftKey(draftScope, file.path, row.key));
                        setDraftAt(null);
                        loadComments();
                      })
                    }
                    onEdit={(id, note) =>
                      run(async () => {
                        await call(link, "PATCH /api/review-comments/:id", { id }, { note });
                        dropDraft(editDraftKey(id));
                        loadComments();
                      })
                    }
                    onDelete={(id) =>
                      run(async () => {
                        await call(link, "DELETE /api/review-comments/:id", { id });
                        dropDraft(editDraftKey(id));
                        loadComments();
                      })
                    }
                    onLocate={(c) => {
                      pref("mode", "full");
                      setScrollTo({ key: `${c.side}:${c.line}` });
                    }}
                  />
                )}
              </div>
              {file && shown && rows.length > 0 && <OverviewRuler scroller={scroller} kinds={rulerKinds} marks={rulerMarks} />}
            </div>
          </section>
        </div>
      )}

      {menu && <FileMenu at={menu} vscode={vscode} onOpen={(app) => openFile(menu.file, app)} onClose={closeMenu} />}

      {commit ? (
        <footer className="gr-bar gr-dim" data-testid="review-commit-footer">
          只读：{given ? `对比 ${short(given.sha)} 的改动` : `这个提交的改动，对比它的${shownCommit?.commit.parents.length ? "第一个父提交" : "空仓库"}`}。批注请在工作区改动里写。
        </footer>
      ) : (
        <SendBar link={link} workspace={workspace} comments={comments} busy={busy} run={run} sessionId={sessionId ?? null} worktree={worktreeSessionId}>
          {sentCount > 0 && (
            <label className="gr-check">
              <input type="checkbox" checked={showSent} onChange={(e) => setShowSent(e.target.checked)} />
              显示已发送（{sentCount}）
            </label>
          )}
        </SendBar>
      )}

      {picking && (
        // A commit's window switches to the picked commit (a right click opens a new window); the working tree's
        // window opens each commit in a window of its own.
        <CommitPicker
          link={link}
          workspaceId={workspace.id}
          worktree={worktreeSessionId}
          current={sha ?? commit}
          onPick={(c) => (commit ? switchReview({ workspaceId: workspace.id, commit: c, ...own }) : openReview({ workspaceId: workspace.id, commit: c, ...own }))}
          {...(commit ? { onPickNew: (c: string) => openReview({ workspaceId: workspace.id, commit: c, ...own }) } : {})}
          keys={picking === "keys"}
          onClose={() => setPicking(null)}
        />
      )}

      {pickingBase && !commit && (
        <BaseBranchPicker
          link={link}
          workspaceId={workspace.id}
          worktree={worktreeSessionId}
          activeBase={status?.base ?? chosenBase?.ref ?? null}
          initialMode={chosenBase?.mode ?? status?.baseMode ?? "merge-base"}
          isCustom={!!(chosenBase || activeGiven)}
          onPick={pickBase}
          onReset={resetBase}
          onClose={() => setPickingBase(false)}
        />
      )}
    </div>
  );
}
