import { useState } from "react";
import { GitBranch, GitCommitHorizontal } from "lucide-react";
import type { PlaneBotJob, PlaneOriginalReviewAction, PlaneReviewEvidence } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { useWorkbenchEntry } from "../lib/features.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import { PlaneUnityReview } from "./PlaneUnityReview.js";
import { needsUnityEvidence, unityStage } from "./unityEvidence.js";
import { planeIntegrateAction, PlaneRemoteNotice, usePlaneRemotePush } from "./PlaneRemotePush.js";

const fields = { environment: "验证环境", tested: "已测操作、预期和实际结果", untested: "未测项目和原因", artifacts: "截图、GIF 或测试记录链接" };
const noEvidence = { environment: "", tested: "", untested: "", artifacts: "" };
const labels = { pending: "待准备", blocked: "准备受阻", ready: "待验收", testing: "正在验证", stale: "需要复测", integrating: "接入待核对", integrated: "已接入" };

function Evidence({ evidence, separateEnvironment = false, method }: { evidence: PlaneReviewEvidence; separateEnvironment?: boolean; method?: string }) {
  // Unity includes the fully qualified test name in its sentence. Keep the full path in 运行详情.
  const name = method?.split(".").at(-1);
  const tested = method && name && method.length > 40 ? evidence.tested.replace(method, () => name) : evidence.tested;
  return <dl className="plane-original-review-evidence">
    {!separateEnvironment && <div><dt>验证环境</dt><dd>{evidence.environment}</dd></div>}
    <div><dt>已测</dt><dd>{tested}</dd></div>
    <div><dt>未测</dt><dd>{evidence.untested || "无记录"}</dd></div>
    {evidence.artifacts && <div><dt>截图、GIF 和测试记录</dt><dd><Markdown source={evidence.artifacts} /></dd></div>}
    {evidence.commandLog && <div><dt>实测输出</dt><dd><details><summary>查看命令和退出码</summary><pre className="plane-bot-evidence">{evidence.commandLog}</pre></details></dd></div>}
  </dl>;
}

export function PlaneOriginalReview({ link, job, onJobChange, onReload, onOpen, hidePrimaryDecision = false, showReplay = false }: {
  link: HostLink; job: PlaneBotJob; onJobChange(job: PlaneBotJob): void; onReload?(): void; onOpen?(taskId: string, sessionId?: string): void; hidePrimaryDecision?: boolean; showReplay?: boolean;
}) {
  const review = job.originalReview;
  const unity = useWorkbenchEntry("unity");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [branch, setBranch] = useState("");
  const [savedUnity, setSavedUnity] = useState(false);
  const [editor, setEditor] = useState<"evidence" | "return" | null>(null);
  const [evidence, setEvidence] = useState<PlaneReviewEvidence>(review?.evidence ?? noEvidence);
  const [reason, setReason] = useState("");
  const remote = usePlaneRemotePush(review, !job.deliveryTarget && !hidePrimaryDecision && !!review?.evidence && job.delivery?.resultId === review.resultId && editor !== "return", busy);
  if (!review || !job.rootTaskId) return null;
  const taskId = job.rootTaskId, { resultId, commit } = review;
  const botVerifies = !!review.unity?.botVerification;
  const botPassed = !!review.unity?.botReport?.passed;
  const waitingForBot = botVerifies && !botPassed;
  const failedUnity = review.unity?.botReport?.passed === false || (job.unityFailure?.runId === review.unity?.current?.id && !!job.unityFailure);
  const submitted = job.delivery?.state === "submitted" && job.delivery.resultId === resultId;
  const canPrepare = submitted && !review.canReturn && ["pending", "blocked", "stale"].includes(review.state);
  const canTest = submitted && (review.state === "ready" || review.state === "testing") && !!commit;
  const canRecord = !botVerifies && (canTest || submitted && !!commit && review.state === "integrating" && !review.evidence);
  const canReturnDelivery = submitted && review.state !== "integrating" && review.state !== "integrated";
  const confirmGit = review.state !== "integrating" || review.needsCheckoutConfirmation !== false;
  const selfTest = review.selfTest;
  const selfTestBlocked = selfTest?.state === "blocked" || selfTest?.state === "failed" || selfTest?.state === "unverified";
  const update = async (input: PlaneOriginalReviewAction) => {
    if (input.action === "integrate" && review.preserveLocal && !remote.confirmed) return;
    remote.reset();
    setBusy(true);
    setError("");
    try {
      onJobChange(await call(link, "POST /api/team-board/local/:id/bot/original-review", { id: taskId }, input));
      setEditor(null);
      if (input.action === "switch" || input.action === "back" || input.action === "return" || input.action === "integrate") setSavedUnity(false);
    } catch (cause) {
      setError(teamBoardMessage(cause));
      if (onReload) onReload();
      else {
        const latest = await call(link, "GET /api/team-board/local/:id/bot", { id: taskId }).catch(() => null);
        if (latest) onJobChange(latest);
      }
    } finally { setBusy(false); }
  };
  const reviewStatus = failedUnity ? "Unity 验收未通过" : waitingForBot && review.state === "ready" ? unityStage(review.unity?.current)
    : review.preserveLocal && review.state === "integrating" ? "远端推送待核对" : review.preserveLocal && review.state === "integrated" ? "已推送远端" : labels[review.state];
  const reviewTone = failedUnity || review.state === "blocked" ? "error" : review.state === "integrated" ? "ok" : "pending";
  // Only the job detail owns a preview. The review dialog already has its own player in the runtime tab.
  const replay = unity && showReplay && !!(review.unity?.current?.image || review.unity?.current?.video);
  const record = review.evidence ?? selfTest?.evidence;
  const findings = record ? <Evidence evidence={record} separateEnvironment={replay} method={replay && review.evidenceSource === "unity" ? review.unity?.current?.method : undefined} />
    : commit && !selfTest && !botVerifies && <p className="side-note">这版还没有实测记录。执行工作树的验证见交付记录。</p>;
  const heading = review.preserveLocal ? "独立验收" : "原工程验收";
  const version = <div className="plane-original-version">
    <div className="plane-original-review-title">
      <strong>{heading}</strong>
      <span className="plane-original-review-badge" data-tone={reviewTone}>{reviewStatus}</span>
    </div>
    {(review.branch || commit) && <div className="plane-original-review-meta">
      {review.branch && <p><GitBranch size={14} aria-hidden="true" />{review.preserveLocal ? "远端验收基准" : "目标开发分支"} <code>{review.preserveLocal ? "origin/" : ""}{review.branch}</code>{review.target && <code title={review.target}>{review.target.slice(0, 10)}</code>}</p>}
      {commit && <p><GitCommitHorizontal size={14} aria-hidden="true" />验收提交 <code title={commit}>{commit.slice(0, 10)}</code></p>}
    </div>}
    {review.message && <p className="side-note">{review.message}</p>}
  </div>;
  return <section className="plane-original-review" aria-label={heading}>
    {!hidePrimaryDecision && review.preserveLocal && <PlaneRemoteNotice review={review} />}
    {!replay && version}
    {review.canReturn && <p className="side-note">正在验证 {job.item.number}。退出 Unity 的运行模式并保存场景后切回开发。</p>}
    {!!review.localEdits?.length && <details><summary>原工程携带的本地改动 · {review.localEdits.length} 项</summary><ul>{review.localEdits.map((path) => <li key={path}>{path}</li>)}</ul></details>}
    {selfTest?.state === "running" && <p className="side-note" aria-live="polite">Bot 正在隔离目录验证这版提交…</p>}
    {selfTest?.state === "passed" && <strong>Bot 自测通过</strong>}
    {selfTest?.state === "failed" && <strong>Bot 自测失败</strong>}
    {selfTest?.state === "unverified" && <strong>功能未验证</strong>}
    {selfTestBlocked && <p className="form-error">{selfTest.message}</p>}
    {review.evidenceSource === "manual" && <strong>人工实测</strong>}
    {review.evidenceSource === "unity" && !review.unity && <strong>Unity 运行画面</strong>}
    {unity && review.unity && <PlaneUnityReview key={commit ?? resultId} link={link} review={review.unity} taskId={taskId} topicId={job.topicId} resultId={resultId} commit={commit} available={canTest} onUpdate={onJobChange}
      pendingDecision={submitted && job.state === "review" && review.state !== "integrated"}
      preview={replay ? { summary: <>{findings}{version}</>, environment: record?.environment } : undefined} />}
    {!replay && findings}
    {review.evidenceSource === "manual" && selfTest?.evidence && <details><summary>查看自动自测记录</summary><Evidence evidence={selfTest.evidence} /></details>}
    {!!review.previousSelfTests?.length && <details><summary>同版重跑前的记录 · {review.previousSelfTests.length} 项</summary>
      {review.previousSelfTests.map((run, index) => <section key={run.sessionId ?? index}>
        {run.message && <p className="side-note">{run.message}</p>}
        {run.evidence && <Evidence evidence={run.evidence} />}
        {onOpen && run.taskId && <button type="button" className="btn-ghost small" onClick={() => onOpen(run.taskId!, run.sessionId)}>打开这次自测会话</button>}
      </section>)}
    </details>}
    {!!review.previous?.length && <details><summary>旧版验证记录 · {review.previous.length} 项</summary>
      {review.previous.map((entry) => <div key={`${entry.resultId}:${entry.commit}`}><p className="side-note">验收提交 <code>{entry.commit}</code></p><Evidence evidence={entry.evidence} />
        {onOpen && entry.selfTest?.taskId && <button type="button" className="btn-ghost small" onClick={() => onOpen(entry.selfTest!.taskId!, entry.selfTest!.sessionId)}>打开旧版自测会话</button>}
      </div>)}
    </details>}
    {canPrepare && (!review.branch || review.state === "blocked") && <label>本地开发分支 <input value={branch} placeholder={review.branch} onChange={(event) => setBranch(event.target.value)} /></label>}
    {editor === "evidence" && canRecord && <div className="plane-original-review-form">
      {(Object.keys(fields) as Array<keyof typeof fields>).map((field) => <label key={field}>{fields[field]}<textarea value={evidence[field]} maxLength={4000}
        onChange={(event) => setEvidence({ ...evidence, [field]: event.target.value })} /></label>)}
      <button type="button" className="btn-primary small" disabled={busy || !evidence.environment.trim() || !evidence.tested.trim()}
        onClick={() => void update({ action: "evidence", resultId, commit: commit!, evidence })}>保存这版实测记录</button>
    </div>}
    {editor === "return" && canReturnDelivery && <div className="plane-original-review-form">
      <label>实际表现与退回原因<textarea value={reason} maxLength={6000} onChange={(event) => setReason(event.target.value)} /></label>
      <button type="button" className="btn-primary small" disabled={busy || !reason.trim() || !!review.canReturn && !savedUnity}
        onClick={() => void update({ action: "return", resultId, commit, text: reason })}>确认退回</button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {(() => {
      const showSwitch = canTest && !review.preserveLocal && !review.canReturn && !review.unity?.requiresRecording && !review.unity?.requiresVisual;
      const showBack = review.canReturn && review.state !== "integrating" && !!commit;
      const showIntegrate = !job.deliveryTarget && !hidePrimaryDecision && !waitingForBot && !!review.evidence && (canTest || review.state === "integrating") && !!commit;
      const showReturn = !hidePrimaryDecision && canReturnDelivery && editor !== "return";
      const showCheckbox = (!review.preserveLocal && !hidePrimaryDecision && (!waitingForBot && canTest || review.state === "integrating" && confirmGit)) || showSwitch || showBack;
      const hasAnyAction = (onOpen && !!selfTest?.taskId) || (canRecord && selfTestBlocked && !review.unity?.usesSharedRunner) || canPrepare || showSwitch || showBack || (canRecord && editor !== "evidence") || showReturn || showIntegrate;
      if (!showCheckbox && !hasAnyAction) return null;
      return <div className="plane-original-review-footer">
        {showIntegrate && review.preserveLocal && remote.confirmation}
        {showCheckbox && <label className="plane-original-review-confirm">
          <input type="checkbox" checked={savedUnity} onChange={(event) => setSavedUnity(event.target.checked)} />
          <span>已保存工程，Unity 已退出运行模式或未打开</span>
        </label>}
        <div className="plane-bot-card-actions">
          {onOpen && selfTest?.taskId && <button type="button" className="btn-ghost small" onClick={() => onOpen(selfTest.taskId!, selfTest.sessionId)}>打开自测会话</button>}
          {canRecord && selfTestBlocked && !review.unity?.usesSharedRunner && <button type="button" className="btn-ghost small" disabled={busy}
            onClick={() => void update({ action: "self-test", resultId, commit: commit! })}>重跑这版自测</button>}
          {canPrepare && <button type="button" className="btn-primary small" disabled={busy || !review.branch && !branch.trim()}
            onClick={() => void update({ action: "prepare", resultId, branch: branch.trim() })}>{review.state === "stale" ? "准备最新版本" : "准备验收版本"}</button>}
          {showSwitch && <button type="button" className="btn-ghost small" disabled={busy || !savedUnity}
            onClick={() => void update({ action: "switch", resultId, commit: commit! })}>在我的工程里验证</button>}
          {showBack && <button type="button" className="btn-ghost small" disabled={busy || !savedUnity}
            onClick={() => void update({ action: "back", resultId, commit })}>切回开发</button>}
          {canRecord && editor !== "evidence" && <button type="button" className="btn-ghost small" disabled={busy}
            onClick={() => { setEvidence(review.evidenceSource === "manual" ? review.evidence ?? noEvidence : noEvidence); setEditor("evidence"); }}>登记这版实测</button>}
          {showReturn && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setEditor("return")}>退回修改</button>}
          {showIntegrate && <button type="button" className="btn-primary small" disabled={busy || (review.preserveLocal ? !remote.confirmed : confirmGit && !savedUnity) || needsUnityEvidence(review)}
            onClick={() => void update(planeIntegrateAction(review))}>{review.preserveLocal ? remote.label : review.state === "integrating" ? "核对推送并继续" : "接入并推送后通过"}</button>}
        </div>
      </div>;
    })()}
  </section>;
}
