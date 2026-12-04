import { useState } from "react";
import type { PlaneUnityRun, TaskResult } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { planeUnityArtifactUrl } from "../teamtasks/planeUnityArtifact.js";

const evidenceLabels = {
  nunit: ["NUnit 结果", "tests.xml"],
  "frame-index": ["帧索引 TSV", "frame-index.tsv"],
  observations: ["逐帧观测 TSV", "observations.tsv"],
} as const;

export function DeliveryArtifacts({ link, result, run }: { link: HostLink; result: TaskResult; run?: PlaneUnityRun }) {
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
      <span className="dim">验证记录</span>
      <p className="workflow-text">{result.verification}</p>
    </div>}
  </section>;
}

export function DeliveryEvidence({ link, result, run, showWorktrees = true, compact = false }: { link: HostLink; result: TaskResult; run?: PlaneUnityRun; showWorktrees?: boolean; compact?: boolean }) {
  const [failedVideoId, setFailedVideoId] = useState<string>();
  const current = run?.resultId === result.id ? run : undefined;
  const video = current?.video ? current : undefined;
  const videoLabel = video?.state === "failed" ? "诊断录像" : "验收回放";
  const worktrees = showWorktrees ? result.worktrees : undefined;
  return <section className="workflow-evidence-panel" aria-label="交付证据" data-has-video={!!video}>
    <div className="workflow-evidence-head">
      <strong>{video ? videoLabel : "交付证据"}</strong>
      {video && <code className="workflow-evidence-commit" title={`本次运行提交 ${video.commit}`}>{video.commit.slice(0, 12)}</code>}
    </div>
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
    {result.verification.trim() && (video || worktrees?.length
      ? !compact && <details className="workflow-evidence-record"><summary>验证记录</summary><p className="workflow-text">{result.verification}</p></details>
      : <div className="workflow-evidence-record"><span className="dim">验证记录</span><p className="workflow-text">{result.verification}</p></div>)}
  </section>;
}
