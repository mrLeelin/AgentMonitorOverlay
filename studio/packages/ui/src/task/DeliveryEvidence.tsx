import { useState } from "react";
import type { PlaneUnityRun, Task, TaskResult } from "@amo-studio/protocol";
import { openReview } from "../gitreview/open.js";
import type { HostLink } from "../host/client.js";
import { planeUnityArtifactUrl } from "../teamtasks/planeUnityArtifact.js";
import { UnityPicture } from "../teamtasks/UnityPicture.js";
import { worktreeKey, worktreeTitle, type WorktreeLocations } from "../worktrees/locations.js";

/** A long-running task can have many revisions. Materialize path lists only for the expanded evidence. */
export function DeliveryWorktrees({ result, tasks }: { result: TaskResult; tasks: readonly Task[] }) {
  const [opened, setOpened] = useState(false);
  if (!result.worktrees?.length) return null;
  return <details className="delivery-worktrees" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>工作树证据 · {result.worktrees.length} 项</summary>
    {opened && result.worktrees.map((tree) => {
      const task = tasks.find((item) => item.id === tree.taskId);
      // A top lead's frozen tree (2026-12-02) names itself and its project; it may be in another project than the lead.
      // When no session ever ran in that tree, the Host leaves the lead's own session in the row: nothing to open it with.
      const workspaceId = tree.workspaceId ?? task?.workspaceId;
      const reviewable = !!workspaceId && !(tree.workspaceId && tree.workspaceId !== task?.workspaceId && tree.sessionId === result.sessionId);
      // Every frozen file is listed (2026-12-02): Git Review opens in the project's folder, so a project in a subfolder of its
      // repository does not show the root files (a lock file) its tree's evidence holds.
      const paths = tree.changedPaths;
      return <div className="lead-workflow-row" key={`${tree.taskId}:${tree.sessionId}:${tree.cwd}`}>
        <strong>{tree.title || task?.title || "执行任务"}</strong><span className="side-note">{tree.cwd}</span><span className="side-note">基准 {tree.baseCommit}{tree.headCommit ? ` · 提交 ${tree.headCommit}` : ""}{paths?.length === 0 ? " · 没有改动文件" : ""}</span>
        {!!paths?.length && <details className="lead-workflow-files"><summary>改动 {paths.length} 个文件{tree.workingTreeDirty ? "（含未提交）" : ""}</summary>
          <span className="side-note">路径从仓库根目录算起。「查看实际改动」只显示项目文件夹里的改动，文件夹外的以这份清单为准。</span>
          <ul>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
        </details>}
        {reviewable && <button type="button" className="link-btn" onClick={() => openReview({ workspaceId: workspaceId!, sessionId: tree.sessionId, worktreeSessionId: tree.sessionId, base: tree.baseCommit })}>查看实际改动</button>}
      </div>;
    })}
  </details>;
}

const evidenceLabels = {
  nunit: ["NUnit 结果", "tests.xml"],
  "frame-index": ["帧索引 TSV", "frame-index.tsv"],
  observations: ["逐帧观测 TSV", "observations.tsv"],
} as const;

export function DeliveryArtifacts({ link, result, run, locations }: { link: HostLink; result: TaskResult; run?: PlaneUnityRun; locations?: WorktreeLocations }) {
  const current = run?.resultId === result.id ? run : undefined;
  const hasFiles = !!current?.evidenceFiles?.length;
  const hasVerification = !!result.verification.trim();
  if (!hasFiles && !hasVerification) return null;
  return <section className="workflow-diag-card" aria-label="交付附件与验证记录">
    <strong>交付附件与验证记录</strong>
    {hasFiles && <div className="workflow-evidence-downloads">
      {current.evidenceFiles!.map((kind) => <a className="workflow-evidence-chip" key={kind} href={planeUnityArtifactUrl(link, result.taskId, current.id, kind)} download={evidenceLabels[kind][1]}>
        <svg className="workflow-evidence-chip-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" /><path d="M9.5 2v3.5H13" /></svg>
        <span>{evidenceLabels[kind][0]}</span>
      </a>)}
    </div>}
    {hasVerification && <div className="workflow-evidence-record">
      {result.worktrees?.map(tree => {
        const path = locations?.get(worktreeKey(tree.cwd));
        return path && <div key={tree.sessionId + tree.cwd} className="workflow-tree-location" title={worktreeTitle(tree.cwd, path)}>
          <strong>工作树实际位置</strong>
          <code>{path}</code>
          <span className="dim">原记录中的 {tree.cwd.slice(0, 2)} 路径是同一目录的入口。</span>
        </div>;
      })}
      <span className="dim">{locations?.size ? "验证记录原文" : "验证记录"}</span>
      <p className="workflow-text">{result.verification}</p>
    </div>}
  </section>;
}

export function DeliveryEvidence({ link, result, run, showWorktrees = true, compact = false }: { link: HostLink; result: TaskResult; run?: PlaneUnityRun; showWorktrees?: boolean; compact?: boolean }) {
  const [failedVideoId, setFailedVideoId] = useState<string>();
  const current = run?.resultId === result.id ? run : undefined;
  const video = current?.video && !current.image ? current : undefined;
  const videoLabel = video?.state === "failed" ? "诊断录像" : "验收回放";
  const worktrees = showWorktrees ? result.worktrees : undefined;
  return <section className="workflow-evidence-panel" aria-label="交付证据" data-has-video={!!video}>
    <div className="workflow-evidence-head">
      <strong>{current?.image ? current.state === "failed" ? "诊断图片" : "验收图片" : video ? videoLabel : "交付证据"}</strong>
      {current && (video || current.image) && <code className="workflow-evidence-commit" title={`本次运行提交 ${current.commit}`}>{current.commit.slice(0, 12)}</code>}
    </div>
    {current?.image && <UnityPicture key={current.id} link={link} taskId={result.taskId} run={current} />}
    {video && <figure className="workflow-evidence-video">
      {failedVideoId === video.id
        ? <p className="side-note" role="status">回放加载失败。请到「诊断与日志」查看验证记录，或<a href={planeUnityArtifactUrl(link, result.taskId, video.id, "video")} download="runtime.mp4">下载回放</a>。</p>
        : <video key={video.id} controls playsInline preload="metadata" aria-label={`本次交付的 Unity ${videoLabel}`}
          src={planeUnityArtifactUrl(link, result.taskId, video.id, "video")} onError={() => setFailedVideoId(video.id)} />}
    </figure>}
    {!compact && !!current?.evidenceFiles?.length && <div className="workflow-evidence-downloads">
      {current.evidenceFiles.map((kind) => <a className="workflow-evidence-chip" key={kind} href={planeUnityArtifactUrl(link, result.taskId, current.id, kind)} download={evidenceLabels[kind][1]}>
        <svg className="workflow-evidence-chip-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" /><path d="M9.5 2v3.5H13" /></svg>
        <span>{evidenceLabels[kind][0]}</span>
      </a>)}
    </div>}
    {!!worktrees?.length && <dl className="workflow-evidence-trees">
      {worktrees.map((tree) => <div key={tree.taskId}>
        <dt>{tree.title || "执行工作树"}{tree.changedPaths && ` · ${tree.changedPaths.length} 个变更路径`}</dt>
        <dd><span className="dim">批准基准</span> <code title={tree.baseCommit}>{tree.baseCommit.slice(0, 12)}</code></dd>
        {tree.headCommit && <dd><span className="dim">实际 HEAD</span> <code title={tree.headCommit}>{tree.headCommit.slice(0, 12)}</code>{tree.workingTreeDirty && <span className="dim"> · 含未提交改动</span>}</dd>}
      </div>)}
    </dl>}
    {result.verification.trim() && (current?.image || video || worktrees?.length
      ? !compact && <details className="workflow-evidence-record"><summary>验证记录</summary><p className="workflow-text">{result.verification}</p></details>
      : <div className="workflow-evidence-record"><span className="dim">验证记录</span><p className="workflow-text">{result.verification}</p></div>)}
  </section>;
}
