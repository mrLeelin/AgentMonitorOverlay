import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Session, StudioWorktreeEntry } from "@amo-studio/protocol";
import { ChevronDown, Folder, GitBranch, GitCompare, Lock, RefreshCw, Trash2 } from "lucide-react";
import { call, copyText, HostApiError, type HostLink } from "../host/client.js";
import { openReview } from "../gitreview/open.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import { readWorkflowPrefs } from "../lib/workflowPrefs.js";
import { physicalWorktreePath, worktreeTitle } from "../worktrees/locations.js";

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * Compact toolbar for sessions running in an isolated Git worktree:
 * Diff stays directly accessible. The branch opens the other worktree actions.
 */
export function WorktreeBar({
  link,
  session,
}: {
  link: HostLink;
  session: Session;
}) {
  const [entry, setEntry] = useState<StudioWorktreeEntry | null>(null);
  const [gitRoot, setGitRoot] = useState<string>();
  const [changedCount, setChangedCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanError, setCleanError] = useState("");
  const [removed, setRemoved] = useState(false);

  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const revision = useRef(0);
  const cwd = session.cwd;

  const refresh = useCallback(async () => {
    if (!cwd || session.runtime === "remote") return;
    const token = ++revision.current;
    setLoading(true);
    try {
      const [trees, changes] = await Promise.all([
        call(link, "GET /api/worktrees").catch(() => [] as StudioWorktreeEntry[]),
        call(link, "GET /api/workspaces/:id/git/changes", { id: session.workspaceId }, undefined, { range: "working", worktree: session.id }).catch(() => null),
      ]);
      if (revision.current !== token) return;
      setGitRoot(changes?.status.root);
      const matched = trees.find((t) => samePath(t.path, cwd)) ?? null;
      setEntry(matched);
      setChangedCount(changes ? changes.files.length : null);
    } finally {
      if (revision.current === token) setLoading(false);
    }
  }, [link, cwd, session.id, session.workspaceId, session.runtime]);

  useEffect(() => {
    setRemoved(false);
    setConfirmClean(false);
    void refresh();
  }, [refresh, session.status]);

  if (!cwd || session.runtime === "remote" || removed) return null;

  const directory = physicalWorktreePath(cwd, gitRoot) ?? cwd;
  const title = worktreeTitle(cwd, directory);
  const branchLabel = entry?.branch || (entry?.head ? entry.head.slice(0, 7) : "独立工作树");
  const isBusy = session.status === "running";
  const isDirty = changedCount !== null && changedCount > 0;
  const isClean = changedCount === 0;
  const state = isDirty ? `${changedCount} 处未提交改动` : isClean ? "工作区干净" : "改动状态未知";
  const review = () => {
    menu.current?.hidePopover();
    openReview({ workspaceId: session.workspaceId, sessionId: session.id, worktreeSessionId: session.id });
  };

  const removeWorktree = async (force: boolean) => {
    if (!entry || entry.kind === "baseline" || entry.kind === "unity" || isBusy || loading || cleaning) return;
    setCleaning(true);
    setCleanError("");
    try {
      const res = await call(link, "DELETE /api/worktrees/:id", { id: entry.id }, undefined, force ? { force: "1" } : undefined);
      setConfirmClean(false);
      setRemoved(true);
      showToast({ text: res.queued ? "工作树已加入后台强制清理队列" : "已清理独立工作树" });
    } catch (err) {
      setCleanError(err instanceof HostApiError ? err.message : String(err));
      setConfirmClean(true);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <>
      <div className="worktree-bar" data-testid="worktree-bar">
        <button type="button" className="worktree-branch" title={title} data-testid="session-worktree" aria-label={`工作树操作 · ${branchLabel}`} aria-haspopup="dialog" popoverTarget={menuId}>
          <GitBranch size={13} /><code>{branchLabel}</code><ChevronDown size={11} />
        </button>
        <button type="button" className="worktree-diff" data-state={isDirty ? "dirty" : isClean ? "clean" : "unknown"} data-testid="worktree-bar-diff"
          title={`${state} · 打开 AMO Reviewer`} aria-label={`${state} · 查看 Diff`} onClick={review}>
          {isDirty ? `${changedCount} · Diff` : isClean ? "干净 · Diff" : "Diff"}
        </button>
        <div className="worktree-menu" ref={menu} id={menuId} popover="auto" role="dialog" aria-label="工作树操作">
          <div><GitBranch size={14}/><strong>{branchLabel}</strong><span>{state}</span></div>
          <div className="worktree-path">
            <code title={title}>{directory}</code>
            <button type="button" className="link-btn" onClick={() => void copyText(directory).then(() => showToast({text:"已复制工作树路径"}), () => showToast({text:"路径复制失败",error:true}))}>复制</button>
          </div>
          <div className="worktree-tools">
            <button type="button" onClick={review}><GitCompare size={14}/>查看 Diff</button>
            <button type="button" onClick={() => {
              menu.current?.hidePopover();
              void revealInExplorer(link, { path: directory }).catch((err: unknown) => showToast({ text: `无法打开工作树文件夹：${err instanceof Error ? err.message : String(err)}`, error: true }));
            }}><Folder size={14}/>打开文件夹</button>
            <button type="button" aria-label="刷新" disabled={loading} onClick={() => void refresh()}>
              <RefreshCw size={14} className={loading ? "worktree-dock-spin" : undefined}/>刷新状态
            </button>
            {entry && entry.kind !== "baseline" && entry.kind !== "unity" && <button type="button" className="danger" disabled={isBusy || loading || cleaning} data-testid="worktree-bar-clean"
              title={isBusy ? "会话正在运行，结束后才能清理工作树" : "清理此独立工作树"} onClick={() => {
                menu.current?.hidePopover();
                setCleanError("");
                if (isClean && !readWorkflowPrefs().confirmDelete) void removeWorktree(false);
                else setConfirmClean(true);
              }}>
              {isBusy ? <Lock size={14}/> : <Trash2 size={14}/>}清理工作树
            </button>}
          </div>
        </div>
      </div>
      {confirmClean && entry && (
        <ConfirmDialog
          title={`清理工作树「${branchLabel}」？`}
          action={changedCount && changedCount > 0 ? "强制清理" : "清理"}
          danger
          busy={cleaning}
          onCancel={() => setConfirmClean(false)}
          onConfirm={() => void removeWorktree(!!(changedCount && changedCount > 0))}
          testId="worktree-bar-clean-confirm"
        >
          <p className="worktree-clean-path">{cwd}</p>
          {changedCount === null ? <p className="form-error">无法确认改动状态，只尝试普通清理。</p> : changedCount > 0 ? (
            <p className="form-error">检测到 {changedCount} 个未提交改动文件，继续将强制清理该工作目录。</p>
          ) : (
            <p className="settings-hint">工作区当前没有未提交改动，可以安全删除工作树目录。</p>
          )}
          {cleanError && <p className="form-error" role="alert">{cleanError}</p>}
        </ConfirmDialog>
      )}
    </>
  );
}
