import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Id, StudioWorktreeEntry, StudioWorktreeKind, StudioWorktreeState } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { openReview } from "../gitreview/open.js";
import { openInApps, openInEditor, revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import "./project-shared-trees.css";

export const SHARED_WORKTREE_KINDS: ReadonlySet<StudioWorktreeKind> = new Set(["unity", "lead", "plane"]);

const KIND_ORDER: Record<StudioWorktreeKind, number> = { unity: 0, lead: 1, plane: 2, task: 3, fork: 4 };

export const SHARED_KIND_LABELS: Record<StudioWorktreeKind, string> = {
  unity: "项目级共享验收树",
  lead: "主控共享执行树",
  plane: "Plane 共享执行树",
  task: "任务独立工作树",
  fork: "会话分支工作树",
};

export const SHARED_STATE_LABELS: Record<StudioWorktreeState, string> = {
  using: "使用中",
  ready: "空闲可用",
  dirty: "有本地改动",
  unmerged: "待接入",
  blocked: "暂不可删",
};

export function isSharedWorktree(entry: StudioWorktreeEntry): boolean {
  return SHARED_WORKTREE_KINDS.has(entry.kind);
}

export function sortSharedWorktrees(entries: readonly StudioWorktreeEntry[]): StudioWorktreeEntry[] {
  return [...entries].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
}

export function sharedTreeTone(entries: readonly StudioWorktreeEntry[]): "error" | "attention" | "ok" {
  if (entries.some((entry) => entry.state === "blocked" || entry.removal?.error !== undefined)) return "error";
  if (entries.some((entry) => entry.state === "using" || entry.state === "dirty" || entry.state === "unmerged")) return "attention";
  return "ok";
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function openWorktreeDir(link: HostLink, path: string): void {
  void revealInExplorer(link, { path }).catch((err: unknown) => showToast({ text: errorText(err), error: true }));
}

export function openWorktreeCode(link: HostLink, path: string): void {
  void openInEditor(link, { path }).catch((err: unknown) => showToast({ text: errorText(err), error: true }));
}

export function copyWorktreePath(path: string): void {
  void copyText(path).then(
    () => showToast({ text: "已复制共享树路径" }),
    (err: unknown) => showToast({ text: errorText(err), error: true }),
  );
}

export function useHasVsCode(link: HostLink): boolean {
  const [vscode, setVscode] = useState(false);
  useEffect(() => {
    if (!link.url) return;
    let live = true;
    void openInApps(link).then((apps) => { if (live) setVscode(apps.vscode); }).catch(() => undefined);
    return () => { live = false; };
  }, [link]);
  return vscode;
}

export function useProjectSharedTrees(link: HostLink, workspaceId: Id | null | undefined) {
  const [entries, setEntries] = useState<StudioWorktreeEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const req = useRef(0);

  const refresh = useCallback(async () => {
    if (!workspaceId || !link.url) {
      setEntries([]);
      setLoading(false);
      return;
    }
    const id = ++req.current;
    setLoading(true);
    try {
      const list = await call(link, "GET /api/worktrees", {}, undefined, { workspaceId });
      if (id === req.current) setEntries(sortSharedWorktrees(list.filter(isSharedWorktree)));
    } catch {
      if (id === req.current) setEntries([]);
    } finally {
      if (id === req.current) setLoading(false);
    }
  }, [link, workspaceId]);

  useEffect(() => {
    void refresh();
    return () => { req.current++; };
  }, [refresh]);

  return { entries, loading, refresh };
}

function TreeIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.6" />
      <circle cx="4.5" cy="12.5" r="1.6" />
      <circle cx="11.5" cy="5.5" r="1.6" />
      <path d="M4.5 5.1v5.8M11.5 7.1c0 2.5-3.2 2.6-6.2 4" />
    </svg>
  );
}

/**
 * 顶栏项目名旁的「共享树」胶囊与浮层（方案 C）：
 * 仅在当前项目存在共享树（Unity 共享验收树 / 主控或 Plane 共享执行树）时出现，点击展开可直接跳转目录、Diff、任务或工作树管理。
 */
export function TopBarSharedTrees({
  link,
  workspaceId,
  workspaceName,
  onOpenTask,
  onManage,
}: {
  link: HostLink;
  workspaceId: Id | null | undefined;
  workspaceName: string;
  onOpenTask?: (taskId: Id, sessionId?: Id) => void;
  onManage?: (workspaceId: Id) => void;
}) {
  const { entries, loading, refresh } = useProjectSharedTrees(link, workspaceId);
  const vscode = useHasVsCode(link);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 56, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setOpen(false); }, [workspaceId]);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = btnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxLeft = Math.max(12, window.innerWidth - 520);
      setPos({ top: Math.round(rect.bottom + 6), left: Math.round(Math.min(Math.max(12, rect.left), maxLeft)) });
    };
    place();
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  if (!workspaceId || !entries.length) return null;

  const tone = sharedTreeTone(entries);
  const label = entries.length === 1 && entries[0]!.kind === "unity" ? "共享验收树" : `共享树 · ${entries.length}`;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="topbar-shared-pill"
        data-tone={tone}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={`${workspaceName} 有 ${entries.length} 棵项目共享树，点击查看路径与快捷跳转`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void refresh();
        }}
        data-testid="topbar-shared-trees"
      >
        <span className="shared-tree-dot" data-tone={tone} aria-hidden="true" />
        <TreeIcon />
        <span>{label}</span>
        <span className="topbar-shared-caret" aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open && createPortal(
        <div
          ref={popRef}
          className="shared-tree-popover"
          role="dialog"
          aria-label={`${workspaceName} 项目共享树`}
          style={{ top: pos.top, left: pos.left }}
          data-testid="topbar-shared-trees-popover"
        >
          <div className="shared-tree-pop-head">
            <div className="shared-tree-pop-title">
              <TreeIcon />
              <strong>{workspaceName} · 项目共享树</strong>
              <span className="shared-tree-count">{entries.length}</span>
            </div>
            <div className="shared-tree-actions">
              <button type="button" className="btn-ghost small" disabled={loading} onClick={() => void refresh()}>刷新</button>
              {onManage && (
                <button
                  type="button"
                  className="btn-ghost small"
                  onClick={() => { setOpen(false); onManage(workspaceId); }}
                  data-testid="shared-trees-open-settings"
                >
                  工作树管理 ↗
                </button>
              )}
            </div>
          </div>
          <div className="shared-tree-pop-list">
            {entries.map((entry) => (
              <div key={entry.id} className="shared-tree-card" data-kind={entry.kind}>
                <div className="shared-tree-card-top">
                  <div className="shared-tree-card-name">
                    <strong>{entry.name}</strong>
                    <span className="shared-tree-kind" data-kind={entry.kind}>{SHARED_KIND_LABELS[entry.kind]}</span>
                  </div>
                  <span className="worktree-status" data-state={entry.state}>{SHARED_STATE_LABELS[entry.state]}</span>
                </div>
                <div className="shared-tree-meta">
                  <span>{entry.branch ?? "分离 HEAD"} · <code>{entry.head.slice(0, 7)}</code></span>
                  {entry.occupants.length > 0 && (
                    <span>占用：{entry.occupants.map((o) => `${o.name}(${o.status})`).join("、")}</span>
                  )}
                </div>
                <div className="shared-tree-path-row">
                  <button
                    type="button"
                    className="shared-tree-path-btn"
                    title={`点击在资源管理器中打开：${entry.path}`}
                    onClick={() => openWorktreeDir(link, entry.path)}
                  >
                    {entry.path}
                  </button>
                  <button type="button" className="btn-ghost small" onClick={() => copyWorktreePath(entry.path)}>复制</button>
                </div>
                <div className="shared-tree-actions">
                  <button type="button" className="btn-ghost small shared-tree-primary" onClick={() => openWorktreeDir(link, entry.path)}>
                    打开目录
                  </button>
                  {vscode && (
                    <button type="button" className="btn-ghost small" onClick={() => openWorktreeCode(link, entry.path)}>
                      VS Code
                    </button>
                  )}
                  {entry.sessionId && (
                    <button
                      type="button"
                      className="btn-ghost small"
                      onClick={() => {
                        setOpen(false);
                        openReview({ workspaceId: entry.workspaceId, sessionId: entry.sessionId, worktreeSessionId: entry.sessionId });
                      }}
                    >
                      查看 Diff
                    </button>
                  )}
                  {entry.taskId && onOpenTask && (
                    <button
                      type="button"
                      className="btn-ghost small"
                      onClick={() => { setOpen(false); onOpenTask(entry.taskId!, entry.sessionId); }}
                    >
                      跳到任务 →
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/**
 * 编辑项目弹窗里的「本项目共享树」只读摘要（方案 C 配套）：展示路径并支持一键打开目录 / 复制 / 跳到工作树管理。
 */
export function ProjectEditSharedTrees({
  link,
  workspaceId,
  onManage,
}: {
  link: HostLink;
  workspaceId: Id;
  onManage?: () => void;
}) {
  const { entries } = useProjectSharedTrees(link, workspaceId);
  if (!entries.length) return null;
  return (
    <div className="edit-project-shared" data-testid="edit-project-shared-trees">
      <div className="edit-project-shared-head">
        <span className="settings-hint">本项目共享树（{entries.length}）</span>
        {onManage && (
          <button type="button" className="link-btn" onClick={onManage}>
            在工作树管理中查看 ↗
          </button>
        )}
      </div>
      <div className="edit-project-shared-list">
        {entries.map((entry) => (
          <div key={entry.id} className="edit-project-shared-row">
            <div className="edit-project-shared-meta">
              <strong>{entry.name}</strong>
              <span className="shared-tree-kind" data-kind={entry.kind}>{SHARED_KIND_LABELS[entry.kind]}</span>
              <span className="worktree-status" data-state={entry.state}>{SHARED_STATE_LABELS[entry.state]}</span>
            </div>
            <div className="shared-tree-path-row">
              <button
                type="button"
                className="shared-tree-path-btn"
                title={`点击在资源管理器中打开：${entry.path}`}
                onClick={() => openWorktreeDir(link, entry.path)}
              >
                {entry.path}
              </button>
              <button type="button" className="btn-ghost small" onClick={() => copyWorktreePath(entry.path)}>复制</button>
              <button type="button" className="btn-ghost small" onClick={() => openWorktreeDir(link, entry.path)}>打开目录</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
