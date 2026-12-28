import { useEffect } from "react";
import type { StudioSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { WorktreeSettingsPending } from "../settings/worktreeSettings.js";
import type { TaskDraft } from "./draft.js";

/** Both draft entry points must agree whether independent checkout is required or only a preference for other projects. */
export function useLeadCheckout(link: HostLink, settings: StudioSettings | null, draft: TaskDraft, lead: boolean, showBranchFor?: string) {
  const project = lead && settings?.leadTrees && settings.leadBranches && settings.worktrees?.checkoutMode && draft.leadWorktree !== false ? draft.projectId : null;
  // The full composer already reads this for its branch label. Quick start only needs it for a lead.
  const id = showBranchFor ?? project;
  const [check, , retry] = useLiveResource<{ id: string; head?: boolean; branches?: string[]; label?: string; failed?: boolean } | null>({
    initial: null, reset: true,
    load: id ? async () => {
      try {
        const { git } = await call(link, "GET /api/workspaces/:id/git-options", { id });
        const label = git?.branch ? `当前分支 · ${git.branch}` : git?.head ? `分离 HEAD · ${git.head.slice(0, 7)}` : "";
        return { id, head: !!git?.head, branches: git?.branches, label };
      } catch { return { id, failed: true }; }
    } : null,
  }, [link, id]);
  useEffect(() => {
    if (!id) return;
    window.addEventListener("focus", retry);
    return () => window.removeEventListener("focus", retry);
  }, [id, retry]);
  const commit = check?.id === project && !check.failed ? !!check.head || !!draft.leadBranch && !!check.branches?.includes(draft.leadBranch) : undefined;
  const explicit = draft.leadWorktree === true || !!draft.leadCheckoutMode;
  const incompatible = lead && settings && (draft.leadCheckoutMode && !settings.worktrees?.checkoutMode || explicit && !settings.leadTrees);
  const missing = commit === false && explicit;
  const pending = lead && !settings || !!project && commit === undefined;
  const blocked = !!(pending || incompatible || missing);
  const notice = !lead ? null : !settings ? <WorktreeSettingsPending link={link} />
    : incompatible ? "当前后台不支持草稿中的工作树选择。请更新后台或展开新建任务重新确认。"
    : project && commit === undefined ? check?.failed ? <>读取项目版本失败。<button type="button" className="btn-ghost small" onClick={retry}>重试</button></> : "正在核对项目版本…"
    : missing ? <>草稿要求独立工作树，当前项目没有可用提交。请重新确认工作目录。<button type="button" className="btn-ghost small" onClick={retry}>重试</button></>
    : commit === false ? "当前项目没有可用的 Git 提交，主控和执行卡将在原目录工作。" : null;
  return { blocked, notice, inPlace: commit === false, leadWorktree: commit ? true : draft.leadWorktree, retry, label: check?.id === id ? check.label : undefined };
}
