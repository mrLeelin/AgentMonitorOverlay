import { useEffect, useState } from "react";
import type { GitStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { openReview } from "./open.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { showError } from "../lib/toast.js";
import { openWorktreeDir, useProjectSharedTrees } from "../worktrees/ProjectSharedTrees.js";

export interface ProjectMenuAt {
  workspaceId: string;
  x: number;
  y: number;
}

/** 项目分组 / 专题分组 in a menu (2026-10-22, 10-27): the groups, the entry's own, and what picking one does. */
export interface MenuGroups {
  groups: ReadonlyArray<{ id: string; name: string }>;
  current: string | null;
  onJoin(groupId: string): void;
  onNew(): void;
  onLeave(): void;
}

/** 加入分组 (its list unfolding in place, with 新建分组…) and 移出分组, for a project's or a topic's menu. */
export function GroupItems({ groups, what, onClose }: { groups: MenuGroups; what: string; onClose(): void }) {
  const [joining, setJoining] = useState(false);
  const pick = (run: () => void) => () => {
    run();
    onClose();
  };
  return (
    <>
      <button type="button" role="menuitem" aria-expanded={joining} onClick={() => setJoining((v) => !v)} title={`把${what}放进一个分组，左栏里按分组折叠`} data-testid="join-group-item">
        加入分组
        <span className="menu-sub-arrow" aria-hidden="true">
          {joining ? "▾" : "▸"}
        </span>
      </button>
      {joining && (
        <div className="menu-sub" role="group" aria-label="分组">
          {groups.groups.map((g) => (
            <button key={g.id} type="button" role="menuitemradio" aria-checked={g.id === groups.current} onClick={pick(() => g.id !== groups.current && groups.onJoin(g.id))} data-testid="join-group">
              <span className="menu-check" aria-hidden="true">
                {g.id === groups.current ? "✓" : ""}
              </span>
              {g.name}
            </button>
          ))}
          {groups.groups.length > 0 && <hr className="menu-rule" />}
          <button type="button" role="menuitem" className="menu-new" onClick={pick(groups.onNew)} data-testid="new-group-item">
            ＋ 新建分组…
          </button>
        </div>
      )}
      {groups.current && (
        <button type="button" role="menuitem" onClick={pick(groups.onLeave)} title={`${what}回到没分组的那一段`} data-testid="leave-group-item">
          移出分组
        </button>
      )}
    </>
  );
}

/**
 * Right-click menu of a project in the left column: Git Review and the configured Git editor, and
 * 编辑项目, 加入分组 / 移出分组 and 归档项目 when the caller offers them.
 */
export function ProjectReviewMenu({ link, at, onClose, onArchive, onEdit, onWorktrees, groups }: { link: HostLink; at: ProjectMenuAt; onClose(): void; onArchive?: () => void; onEdit?: () => void; onWorktrees?: () => void; groups?: MenuGroups }) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const { entries: sharedTrees } = useProjectSharedTrees(link, at.workspaceId);
  useEffect(() => {
    let live = true;
    setStatus(null);
    call(link, "GET /api/workspaces/:id/git/status", { id: at.workspaceId })
      .then((s) => live && setStatus(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [link, at.workspaceId]);

  const notGit = status !== null && !status.repo;
  const primaryShared = sharedTrees[0];
  return (
    <ContextMenu at={at} label="项目" onClose={onClose}>
      <button
        type="button"
        role="menuitem"
        disabled={!status?.repo}
        title={notGit ? status.reason : "查看项目的改动并逐行批注"}
        onClick={() => {
          openReview({ workspaceId: at.workspaceId });
          onClose();
        }}
      >
        Git Review{notGit ? `（${status.reason ?? "不是 git 仓库"}）` : ""}
      </button>
      {status?.repo && (
        <button
          type="button"
          role="menuitem"
          title="用设置 → Git 编辑器中选择的程序打开这个仓库"
          onClick={() => {
            void call(link, "POST /api/workspaces/:id/git/open", { id: at.workspaceId }).catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)));
            onClose();
          }}
          data-testid="project-git-open"
        >
          用 Git 编辑器打开
        </button>
      )}
      {primaryShared && (
        <button
          type="button"
          role="menuitem"
          title={`在资源管理器中打开：${primaryShared.path}`}
          onClick={() => {
            openWorktreeDir(link, primaryShared.path);
            onClose();
          }}
          data-testid="project-open-shared-tree"
        >
          {primaryShared.kind === "unity" ? "打开共享验收树目录" : "打开共享树目录"}
        </button>
      )}
      {sharedTrees.length > 0 && onWorktrees && (
        <button
          type="button"
          role="menuitem"
          title="打开 设置 → 工作树管理，定位到这个项目的共享树"
          onClick={() => {
            onWorktrees();
            onClose();
          }}
          data-testid="project-manage-shared-trees"
        >
          查看项目共享树（{sharedTrees.length}）…
        </button>
      )}
      {onEdit && (
        <button
          type="button"
          role="menuitem"
          title="改项目在 AMO 里的名字，写一段说明（agent 也能读到）"
          onClick={() => {
            onEdit();
            onClose();
          }}
          data-testid="edit-project-item"
        >
          编辑项目…
        </button>
      )}
      {groups && <GroupItems groups={groups} what="项目" onClose={onClose} />}
      {onArchive && (
        <button
          type="button"
          role="menuitem"
          className="menu-danger"
          title="项目和它的任务、会话一起归档，从列表里隐藏；可以在 设置 → 数据管理 里恢复"
          onClick={() => {
            onArchive();
            onClose();
          }}
          data-testid="archive-project"
        >
          归档项目…
        </button>
      )}
    </ContextMenu>
  );
}
