import { useCallback, useEffect, useRef, useState } from "react";
import type { Id, StudioWorktreeEntry, StudioWorktreeKind, StudioWorktreeState } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { openInApps, openInEditor, revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import "./project-shared-trees.css";

export const SHARED_WORKTREE_KINDS: ReadonlySet<StudioWorktreeKind> = new Set(["unity", "lead", "plane"]);

const KIND_ORDER: Record<StudioWorktreeKind, number> = { baseline: -1, unity: 0, lead: 1, plane: 2, task: 3, fork: 4 };

export const SHARED_KIND_LABELS: Record<StudioWorktreeKind, string> = {
  baseline: "Git 基准树",
  unity: "项目级共享验收树",
  lead: "主控共享执行树",
  plane: "工单共享执行树",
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
