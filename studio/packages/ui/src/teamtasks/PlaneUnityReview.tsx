import { useState } from "react";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneUnityBuildTarget, type PlaneUnityReview as Review, type PlaneUnityRun } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";

const labels: Record<PlaneUnityRun["state"], string> = {
  queued: "排队中", preparing: "正在接入验收提交", opening: "正在打开 Unity", recording: "正在录制",
  playing: "试玩占用中", ready: "录像已保存", failed: "运行受阻",
};

function RunEvidence({ link, taskId, run }: { link: HostLink; taskId: string; run: PlaneUnityRun }) {
  const [playing, setPlaying] = useState(false);
  const url = (kind: string) => `${link.url}/api/team-board/local/${encodeURIComponent(taskId)}/bot/unity-review/${encodeURIComponent(run.id)}/${kind}?token=${encodeURIComponent(link.token)}`;
  return <div className="plane-unity-evidence">
    <p className="side-note">{labels[run.state]}{run.buildTarget && ` · ${PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}`} · <code title={run.commit}>{run.commit.slice(0, 12)}</code>{run.state === "recording" && ` · 计划录制 ${run.seconds} 秒`}</p>
    {run.project && <p className="side-note">隔离工程 <code>{run.project}</code></p>}
    {run.message && <p className={run.state === "failed" ? "form-error" : "side-note"}>{run.message}</p>}
    <div className="plane-bot-card-actions">
      {run.video && <button type="button" className="btn-ghost small" onClick={() => setPlaying(!playing)}>{playing ? "收起视频" : "查看视频"}</button>}
      {run.project && <><a href={url("log")} download="Unity-Editor.log">Unity 日志</a><a href={url("capture")} download="capture.log">录制日志</a></>}
    </div>
    {playing && <video controls preload="metadata" src={url("video")} aria-label="本版 Unity 验收录像" />}
  </div>;
}

export function PlaneUnityReview({ link, review, taskId, topicId, resultId, commit, available, onUpdate }: {
  link: HostLink; review: Review; taskId: string; topicId?: string | null; resultId: string; commit?: string; available: boolean;
  onUpdate: (job: Awaited<ReturnType<typeof queueReview>>) => void;
}) {
  const current = review.current;
  const [editor, setEditor] = useState(current?.editor ?? review.history[0]?.editor ?? review.editorHint ?? "");
  const [buildTarget, setBuildTarget] = useState<PlaneUnityBuildTarget | "">(current?.buildTarget ?? review.buildTargetHint ?? "");
  const [method, setMethod] = useState(current?.method ?? "");
  const [seconds, setSeconds] = useState(current?.seconds ?? 20);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [document, setDocument] = useState<{ id: string; body: string } | null>(null);
  const report = review.botReport;
  const openReport = async () => {
    if (!topicId || !report) return;
    setError("");
    try {
      const docs = await call(link, "GET /api/topics/:id/docs", { id: topicId });
      const doc = docs.find((row) => row.id === report.docId);
      if (!doc) throw new Error("找不到本版验收文档，请刷新工单。");
      setDocument({ id: doc.id, body: doc.body });
    } catch (cause) { setError(teamBoardMessage(cause)); }
  };
  const queue = async () => {
    if (!commit) return;
    setBusy(true); setError("");
    try { onUpdate(await queueReview(link, taskId, { resultId, commit, editor: editor.trim(), buildTarget: buildTarget || undefined, method: method.trim() || undefined, seconds })); setEditing(false); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  const record = async (runId: string) => {
    setBusy(true); setError("");
    try { const job = await call(link, "POST /api/team-board/local/:id/bot/unity-review/:runId/record", { id: taskId, runId }); if (job) onUpdate(job); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  return <section className="plane-unity-review" aria-label="共享 Unity 验收">
    <strong>共享 Unity 验收</strong>
    {review.projectDirectory && <p className="side-note">Unity 工程目录 <code>{review.projectDirectory === "." ? "Git 根目录" : review.projectDirectory}</code></p>}
    {review.blocked && <p className="form-error" role="alert">{review.blocked}</p>}
    {review.occupant && <p className="side-note">当前工单 {review.occupant.item} · {labels[review.occupant.state]}</p>}
    {review.position && <p className="side-note">本单排队第 {review.position} 位</p>}
    {current && <RunEvidence key={current.id} link={link} taskId={taskId} run={current} />}
    {review.botVerification && !report && <p className="side-note" aria-live="polite">等待机器人跑完游戏并生成验收文档。</p>}
    {report && <div className="plane-unity-evidence">
      <strong>{report.passed ? "机器人验收通过，待人工最终验收" : "机器人验收未通过"}</strong>
      {topicId && <div className="plane-bot-card-actions"><button type="button" className="btn-ghost small"
        onClick={() => document?.id === report.docId ? setDocument(null) : void openReport()}>{document?.id === report.docId ? "收起验收文档" : "查看验收文档"}</button></div>}
      {document?.id === report.docId && <Markdown source={document.body} />}
    </div>}
    {!review.botVerification && current?.awaitingRecord && available && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void record(current.id)}>开始录制</button>}
    {!review.botVerification && review.requiresRecording && current?.state !== "ready" && <p className="side-note">请保存本版的共享验收录像，再通过交付。</p>}
    {!review.botVerification && !current && !review.blocked && <p className="side-note">本版待运行。验收用独立完整工作树和私有 Library。</p>}
    {!review.botVerification && available && !review.blocked && (!current || current.state === "failed") && (editing ? <div className="plane-original-review-form">
      <label>Unity.exe 的完整路径<input value={editor} onChange={(event) => setEditor(event.target.value)} /></label>
      <label>构建目标<select value={buildTarget} onChange={(event) => setBuildTarget(event.target.value as PlaneUnityBuildTarget | "")}>
        <option value="">Unity 默认</option>
        {Object.entries(PLANE_UNITY_BUILD_TARGETS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>项目运行入口（选填）<input value={method} onChange={(event) => setMethod(event.target.value)} placeholder="类名.方法名" /></label>
      <p className="side-note">留空可手动试玩。指定入口时，项目就绪后须在 Unity 日志输出 AMO_UNITY_RUN_READY。</p>
      <label>录制秒数<input type="number" min={3} max={600} value={seconds} onChange={(event) => setSeconds(event.target.valueAsNumber)} /></label>
      <button type="button" className="btn-primary small" disabled={busy || !editor.trim() || !Number.isInteger(seconds) || seconds < 3 || seconds > 600} onClick={() => void queue()}>加入验收队列</button>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </div> : <button type="button" className="btn-ghost small" onClick={() => setEditing(true)}>{current ? "重新排队运行" : "在共享验收树运行并录制"}</button>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!!review.history.length && <details><summary>以前的运行记录 · {review.history.length} 项</summary>
      {review.history.map((run) => <RunEvidence key={run.id} link={link} taskId={taskId} run={run} />)}
    </details>}
  </section>;
}

function queueReview(link: HostLink, taskId: string, input: Parameters<typeof call<"POST /api/team-board/local/:id/bot/unity-review">>[3]) {
  return call(link, "POST /api/team-board/local/:id/bot/unity-review", { id: taskId }, input);
}
