import { useCallback, useEffect, useState } from "react";
import type { Session, StudioWorktreeEntry } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { openReview } from "../gitreview/open.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import { readWorkflowPrefs } from "../lib/workflowPrefs.js";

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * Compact inline bar shown under SessionHead when a session runs in an isolated Git worktree:
 * displays branch + changed file count, and provides one-click Diff review and worktree cleanup.
 */
export function WorktreeBar({
  link,
  session,
  onArchiveSession,
}: {
  link: HostLink;
  session: Session;
  onArchiveSession?: () => void;
}) {
  const [entry, setEntry] = useState<StudioWorktreeEntry | null>(null);
  const [changedCount, setChangedCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanError, setCleanError] = useState("");
  const [removed, setRemoved] = useState(false);

  const cwd = session.cwd;

  const refresh = useCallback(async () => {
    if (!cwd || session.runtime === "remote") return;
    setLoading(true);
    try {
      const [trees, changes] = await Promise.all([
        call(link, "GET /api/worktrees").catch(() => [] as StudioWorktreeEntry[]),
        call(link, "GET /api/workspaces/:id/git/changes", { id: session.workspaceId }, undefined, { range: "working", worktree: session.id }).catch(() => null),
      ]);
      const matched = trees.find((t) => samePath(t.path, cwd)) ?? null;
      setEntry(matched);
      setChangedCount(changes ? changes.files.length : null);
    } finally {
      setLoading(false);
    }
  }, [link, cwd, session.id, session.workspaceId, session.runtime]);

  useEffect(() => {
    setRemoved(false);
    void refresh();
  }, [refresh, session.status]);

  if (!cwd || session.runtime === "remote" || removed) return null;

  const branchLabel = entry?.branch || (entry?.head ? entry.head.slice(0, 7) : "独立工作树");
  const isBusy = session.status === "running";
  const isDirty = changedCount !== null && changedCount > 0;
  const isClean = changedCount === 0;
  const diffLabel = isDirty ? `${changedCount} 处改动 · 查看 Diff` : isClean ? "工作区干净 · Diff" : "查看 Diff";

  const removeWorktree = async (force: boolean) => {
    if (!entry) return;
    setCleaning(true);
    setCleanError("");
    try {
      const res = await call(link, "DELETE /api/worktrees/:id", { id: entry.id }, undefined, force ? { force: "1" } : undefined);
      setConfirmClean(false);
      setRemoved(true);
      showToast({ text: res.queued ? "工作树已加入后台强制清理队列" : "已清理独立工作树" });
    } catch (err) {
      setCleanError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  };

  return (
    <>
      <div className="worktree-bar" data-testid="worktree-bar">
        <div className="worktree-dock">
          <span className="worktree-dock-branch" title={cwd}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="4.5" cy="3.5" r="1.6" />
              <circle cx="4.5" cy="12.5" r="1.6" />
              <circle cx="11.5" cy="5" r="1.6" />
              <path d="M4.5 5.1v5.8M11.5 6.6c0 2.8-3.4 2.9-6.2 4.3" />
            </svg>
            <code>{branchLabel}</code>
          </span>
          <span className="worktree-dock-sep" aria-hidden="true" />
          <button
            type="button"
            className={`worktree-dock-diff${isDirty ? " dirty" : isClean ? " clean" : ""}`}
            onClick={() => openReview({ workspaceId: session.workspaceId, sessionId: session.id, worktreeSessionId: session.id })}
            title="打开 AMO Reviewer 查看改动 Diff"
            data-testid="worktree-bar-diff"
          >
            {(isDirty || isClean) && <span className={`worktree-dock-dot${isDirty ? " dirty" : " clean"}`} aria-hidden="true" />}
            <span>{diffLabel}</span>
          </button>
          <span className="worktree-dock-sep" aria-hidden="true" />
          <div className="worktree-dock-tools">
            <button
              type="button"
              className="worktree-dock-tool"
              aria-label="打开文件夹"
              onClick={() => void revealInExplorer(link, { path: cwd }).catch((err: unknown) => {
                showToast({ text: `无法打开工作树文件夹：${err instanceof Error ? err.message : String(err)}`, error: true });
              })}
              title={`在资源管理器中打开工作树：${cwd}`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6a1.5 1.5 0 0 1 1.1.5l.7.8a1 1 0 0 0 .8.4h3.8A1.5 1.5 0 0 1 14 6.2v5.3a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7z" />
              </svg>
            </button>
            <button
              type="button"
              className="worktree-dock-tool"
              aria-label="刷新"
              disabled={loading}
              onClick={() => void refresh()}
              title="刷新工作树状态"
            >
              <svg className={loading ? "worktree-dock-spin" : undefined} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.5" />
                <path d="M13.2 2.8v2.7h-2.7" />
              </svg>
            </button>
            {entry && (
              <button
                type="button"
                className="worktree-dock-tool danger"
                aria-label="清理工作树"
                disabled={isBusy}
                title={isBusy ? "会话正在运行，结束后才能清理工作树" : "清理此独立工作树"}
                onClick={() => {
                  setCleanError("");
                  const dirty = !!(changedCount && changedCount > 0);
                  if (!dirty && !readWorkflowPrefs().confirmDelete) {
                    void removeWorktree(false);
                  } else {
                    setConfirmClean(true);
                  }
                }}
                data-testid="worktree-bar-clean"
              >
                {isBusy ? (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
                    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
                  </svg>
                ) : (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.8 4.2h10.4M6 4.2V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.2M4.3 4.2l.6 8.3a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.6-8.3" />
                  </svg>
                )}
              </button>
            )}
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
          {changedCount && changedCount > 0 ? (
            <p className="form-error">检测到 {changedCount} 个未提交改动文件，继续将强制清理该工作目录。</p>
          ) : (
            <p className="settings-hint">工作区当前没有未提交改动，可以安全删除工作树目录。</p>
          )}
          {onArchiveSession && !session.archivedAt && (
            <p className="settings-hint">清理后你也可以顺手归档当前会话。</p>
          )}
          {cleanError && <p className="form-error" role="alert">{cleanError}</p>}
        </ConfirmDialog>
      )}
    </>
  );
}
