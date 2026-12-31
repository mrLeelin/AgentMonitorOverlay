import { useEffect, useMemo, useState } from "react";
import { GitPullRequest } from "lucide-react";
import { isCommitRef, isObjectId, type PlaneBotJob, type Task, type TaskWorkflow } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { DeliveryGitReview, ReviewFiles } from "../task/DeliveryGitReview.js";
import { planeDeliveryFiles } from "./planeDeliveryFiles.js";

export function OrderGitReview({ job, link, active, tasks, workflow }: {
  job: PlaneBotJob; link: HostLink; active: boolean; tasks: readonly Task[]; workflow?: TaskWorkflow;
}) {
  const [visited, setVisited] = useState(active);
  const [fixtures, showFixtures] = useState(false);
  const [working, setWorking] = useState(false);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  const frozen = job.originalReview?.resultId === job.delivery?.resultId ? job.originalReview : undefined;
  const { split } = planeDeliveryFiles(job);
  const paths = split && (fixtures ? split.fixtures : split.formal);
  const serialized = paths && JSON.stringify(paths);
  const project = job.project?.path;
  const filter = useMemo(() => serialized ? { paths: JSON.parse(serialized) as string[], project } : undefined, [serialized,project]);
  const id = job.rootTaskId ?? job.taskId;
  const resultId = job.delivery?.resultId;
  const recorded = useMemo(() => id && resultId ? {taskId:id, resultId} : undefined, [id,resultId]);
  if (!active && !visited || !job.delivery) return null;
  if (job.useWorktree === false) return recorded ? <section className="delivery-git" aria-label="工单 Git Review">
    <div className="delivery-git-top"><strong><GitPullRequest size={16}/>专题文件 Review</strong>
      <span className="delivery-range">本版执行会话的编辑记录 · 只读</span>
    </div>
    <ReviewFiles key={JSON.stringify([job.workspaceId, recorded])} link={link} workspaceId={job.workspaceId} recorded={recorded}/>
  </section> : null;
  const result = workflow?.results.find(r => r.id === job.delivery?.resultId && r.taskId === id);
  const trees = job.mode === "managed" ? job.delivery.worktrees : result?.worktrees;
  const hasCheckout = !!trees?.length;
  const allowLive = !!result && hasCheckout && !job.archiveReason && job.state === "review" && !result.withdrawn && !result.reopened;
  const candidate = isObjectId(frozen?.target) && isCommitRef(frozen?.commit);
  if (!candidate && !split) {
    return result && hasCheckout ? <DeliveryGitReview key={result.id} result={{...result, worktrees:trees}} tasks={tasks} link={link} active={active} current={allowLive}>{null}</DeliveryGitReview> : null;
  }
  if (!candidate || !frozen?.commit || !frozen.target) return <p className="side-note">验收提交范围不完整，请核对下方的交付清单。</p>;
  const live = working && allowLive;
  return <section className="delivery-git" aria-label="工单 Git Review">
    <div className="delivery-git-top">
      <strong><GitPullRequest size={16}/> Git Review</strong>
      {!live && <span className="delivery-range">验收快照 · {frozen.target.slice(0,8)} → {frozen.commit.slice(0,8)} · 只读</span>}
      {!live && split && <div role="group" className="order-file-tabs" aria-label="工单文件范围">
        <button type="button" aria-pressed={!fixtures} onClick={() => showFixtures(false)}>正式改动 {split.formal.length}</button>
        <button type="button" aria-pressed={fixtures} onClick={() => showFixtures(true)}>验收专用 {split.fixtures.length}</button>
      </div>}
      {allowLive && <button className="btn-ghost small" type="button" onClick={() => setWorking(!live)}>{live ? "返回验收快照" : "查看执行工作树"}</button>}
    </div>
    {live && result ? <DeliveryGitReview key={result.id} result={{...result, worktrees:trees}} tasks={tasks} link={link} active={active} current>{null}</DeliveryGitReview> :
      <ReviewFiles key={JSON.stringify([job.workspaceId, frozen.target, frozen.commit, project, serialized])} link={link} workspaceId={job.workspaceId} base={frozen.target} commit={frozen.commit} filter={filter}/>}
  </section>;
}
