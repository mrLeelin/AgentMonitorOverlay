import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, CircleCheck, CircleX, Clock3, Download, FileText, Film, History, Image as ImageIcon, Play } from "lucide-react";
import { PLANE_UNITY_BUILD_TARGETS, UNITY_PLAYMODE_TEST_NAME, type PlaneUnityBuildTarget, type PlaneUnityReview as Review, type PlaneUnityRun } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import { planeUnityArtifactUrl } from "./planeUnityArtifact.js";
import { UnityPicture } from "./UnityPicture.js";

const playModePrefix = "UnityTests.PlayMode.";

export function visualTestEntry(input: string) {
  const entry = input.trim();
  const name = entry.startsWith(playModePrefix) ? entry.slice(playModePrefix.length) : entry;
  return !/^UnityTests\.(?:EditMode|PlayMode)(?:\.|$)/.test(name) &&
    UNITY_PLAYMODE_TEST_NAME.test(name) && (playModePrefix + name).length <= 250 ? playModePrefix + name : undefined;
}

const labels: Record<PlaneUnityRun["state"], string> = {
  queued: "排队中", preparing: "正在接入验收提交", opening: "正在打开 Unity", recording: "正在保存图片",
  playing: "运行中", ready: "验证完成", failed: "运行未通过",
};
const timingDetails = { transitionMs: "换版", testReadyMs: "测试准备", compileMs: "脚本编译", reloadMs: "域重载" };
const timingLabels = {
  freezeMs: "冻结候选", queueMs: "排队", checkoutMs: "准备工作树", warmupMs: "首次预热", editorMs: "Editor 总耗时", importMs: "导入", testMs: "PlayMode 用例",
  ...timingDetails,
} as const;

type Preview = { summary: ReactNode; environment: string | undefined };

function Replay({ src, failed }: { src: string; failed: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [duration, setDuration] = useState(0);
  const label = failed ? "本轮 Unity 诊断录像" : "本版 Unity 验收录像";
  if (unavailable) return <div className="plane-unity-missing" role="status">
    <Film size={26} aria-hidden="true" />无法播放这段录像
    <div className="plane-unity-actions">
      <button type="button" className="btn-ghost small" onClick={() => { setStarted(false); setUnavailable(false); }}>重试</button>
      <a href={src} download="runtime.mp4"><Download size={15} aria-hidden="true" />下载录像</a>
    </div>
  </div>;
  return <div className="plane-unity-player">
    <video ref={video} tabIndex={started ? 0 : -1} controls={started} playsInline preload="metadata" src={src} aria-label={label}
      onLoadedMetadata={event => setDuration(Math.floor(event.currentTarget.duration))}
      onError={() => setUnavailable(true)} />
    {!started && <button className="plane-unity-play" type="button" aria-label={failed ? "播放诊断录像" : "播放验收录像"} onClick={() => {
      const player = video.current;
      if (!player) return;
      setStarted(true);
      player.focus();
      void player.play().catch(() => { if (player.error) setUnavailable(true); });
    }}>
      <Play size={22} fill="currentColor" aria-hidden="true" />
      {Number.isFinite(duration) && duration > 0 && <span>{Math.floor(duration / 60)}:{String(duration % 60).padStart(2, "0")}</span>}
    </button>}
  </div>;
}

function RunEvidence({ link, taskId, run, preview, directory }: {
  link: HostLink; taskId: string; run: PlaneUnityRun; preview?: Preview | undefined; directory?: string | undefined;
}) {
  const [showVisual, setShowVisual] = useState<boolean>();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const [copyStatus, setCopyStatus] = useState("");
  const expanded = showVisual ?? !!preview;
  const url = (kind: "video" | "log" | "capture") => planeUnityArtifactUrl(link, taskId, run.id, kind);
  const label = run.failureStage === "environment" ? "环境受阻" : run.failureStage === "candidate" ? "候选预检失败" :
    run.waitReason === "foreground" ? "等待确认验收方式" : run.waitReason === "paused" ? "后台已暂停接单" : labels[run.state];
  const tone = run.state === "failed" || run.failureStage ? "error" : run.state === "ready" ? "ok" : "pending";
  const timings = Object.entries(timingLabels).flatMap(([key, title]) => {
    const ms = run.timings?.[key as keyof typeof timingLabels];
    const detail = key in timingDetails;
    return ms === undefined || detail && run.reusedFrom ? [] : [{ detail, label: key === "testMs" && run.mode === "editmode" ? "EditMode 用例" : title,
      value: ms > 0 && ms < 1000 ? Math.max(1, Math.round(ms)) + " 毫秒" : `${(ms / 1000).toFixed(1)} 秒` }];
  });
  const copyProjectPath = async () => {
    if (!run.project) return;
    try { await navigator.clipboard.writeText(run.project); setCopyStatus("已复制"); }
    catch { setCopyStatus("复制失败"); }
    setTimeout(() => setCopyStatus(""), 1600);
  };
  const logs = run.project && <div className="plane-unity-run-links">
    <a href={url("log")} download="Unity-Editor.log"><Download size={14} aria-hidden="true" />Unity 日志</a>
    {(!run.mode || run.mode === "visual") && <a href={url("capture")} download="capture.log"><Download size={14} aria-hidden="true" />画面采集日志</a>}
  </div>;
  const meta = <div className="plane-unity-run-meta">
    {preview && <strong><ImageIcon size={15} aria-hidden="true" />{run.state === "failed" ? "Unity 诊断画面" : "Unity 运行画面"}</strong>}
    {run.buildTarget && <span>{PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}</span>}
    {!preview && <code title={run.commit}>{run.commit.slice(0, 10)}</code>}
    <span data-tone={tone}>{label}</span>
  </div>;
  const toggle = (run.image || run.video) && <button type="button" className="link-btn" aria-expanded={expanded} onClick={() => setShowVisual(!expanded)}>
    {run.image ? expanded ? "收起图片" : run.state === "failed" ? "查看诊断图片" : "查看图片"
      : expanded ? "收起视频" : run.state === "failed" ? "查看诊断录像" : "查看视频"}
  </button>;
  const player = expanded && (run.image ? <UnityPicture key={run.id} link={link} taskId={taskId} run={run} />
    : run.video && <Replay src={url("video")} failed={run.state === "failed"} />);
  const details = <>
    {!run.reusedFrom && run.report?.reuseReason && <div className="plane-unity-path-row"><span>Editor 进程</span>
      <span>{run.report.pid ? "PID " + run.report.pid + " · " : ""}{run.report.reuseReason}</span></div>}
    {!!timings.length && <dl className="plane-unity-timings" aria-label="运行耗时">
      {timings.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
    </dl>}
    {timings.some(item => item.detail) &&
      <span className="side-note">部分耗时已计入准备工作树或 Editor 总耗时，请勿相加。</span>}
    {preview && directory && <div className="plane-unity-path-row"><span>Unity 工程目录</span><code>{directory}</code></div>}
    {preview && run.method && <div className="plane-unity-path-row"><span>运行入口</span><code>{run.method}</code></div>}
    {run.project && <div className="plane-unity-path-row">
      <span>隔离工程</span>
      <code title={run.project}>{run.project}</code>
      <button type="button" className="btn-ghost small" onClick={() => void copyProjectPath()} aria-live="polite">{copyStatus || "复制"}</button>
    </div>}
    {preview?.environment && <div className="plane-unity-path-row"><span>验证环境</span><span>{preview.environment}</span></div>}
  </>;
  return <div className="plane-unity-evidence">
    {preview ? <div className="plane-unity-stage" data-expanded={expanded}>
      <div className="plane-unity-media">
        {player}
        <div className="plane-unity-run-head">{meta}{toggle}</div>
      </div>
      <div className="plane-unity-findings">{preview.summary}</div>
    </div> : <>
      <div className="plane-unity-run-head">{meta}<div className="plane-unity-actions">{toggle}{logs}</div></div>
      {player}
    </>}
    {run.message && <p className={tone === "error" ? "form-error" : "side-note"}>{run.message}</p>}
    {preview ? <div className="plane-unity-diagnostics">
      <div className="plane-unity-run-head">
        <button type="button" className="plane-unity-toggle" aria-controls={detailsId} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Clock3 size={16} aria-hidden="true" />运行详情
          <span>{[directory, run.commit.slice(0, 10), run.timings?.editorMs !== undefined && `Editor 总耗时 ${(run.timings.editorMs / 1000).toFixed(1)} 秒`].filter(Boolean).join(" · ")}</span>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
        {logs}
      </div>
      <div id={detailsId} hidden={!open} className="plane-unity-details">{details}</div>
    </div> : details}
  </div>;
}

export function PlaneUnityReview({ link, review, taskId, topicId, resultId, commit, available, pendingDecision, preview, onUpdate }: {
  link: HostLink; review: Review; taskId: string; topicId?: string | null; resultId: string; commit?: string; available: boolean;
  pendingDecision: boolean; preview?: Preview | undefined;
  onUpdate: (job: Awaited<ReturnType<typeof queueReview>>) => void;
}) {
  const current = review.current;
  const [editor, setEditor] = useState(current?.editor ?? review.history[0]?.editor ?? review.editorHint ?? "");
  const [buildTarget, setBuildTarget] = useState<PlaneUnityBuildTarget | "">(current?.buildTarget ?? review.buildTargetHint ?? "");
  const [method, setMethod] = useState(current?.method?.startsWith(playModePrefix) ? current.method.slice(playModePrefix.length) : "");
  const entry = visualTestEntry(method);
  const needsAction = current?.state === "queued" && (current.waitReason === "foreground" || current.waitReason === "paused");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [switchedId, setSwitchedId] = useState<string>();
  const [error, setError] = useState("");
  const [document, setDocument] = useState<{ id: string; body: string } | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const docRef = useRef<HTMLDivElement>(null);
  const report = review.botReport;
  const showingDoc = !!report && document?.id === report.docId;
  useEffect(() => {
    if (showingDoc) docRef.current?.scrollIntoView({ block: "nearest" });
  }, [showingDoc]);
  const openReport = async () => {
    if (!topicId || !report) return;
    setLoadingDoc(true);
    setError("");
    try {
      const docs = await call(link, "GET /api/topics/:id/docs", { id: topicId });
      const doc = docs.find((row) => row.id === report.docId);
      if (!doc) throw new Error("找不到本版验收文档，请刷新工单。");
      setDocument({ id: doc.id, body: doc.body });
    } catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setLoadingDoc(false); }
  };
  const queue = async () => {
    if (!commit || !entry) return;
    setBusy(true); setError("");
    try { onUpdate(await queueReview(link, taskId, { resultId, commit, editor: editor.trim(), buildTarget: buildTarget || undefined, method: entry })); setEditing(false); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  const record = async (runId: string) => {
    setBusy(true); setError("");
    try { const job = await call(link, "POST /api/team-board/local/:id/bot/unity-review/:runId/record", { id: taskId, runId }); if (job) onUpdate(job); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  const switchToBackground = async (runId: string) => {
    setBusy(true); setError("");
    try {
      await call(link, "POST /api/unity/control", {}, { action: "background", runId });
      setSwitchedId(runId);
      const job = await call(link, "GET /api/team-board/local/:id/bot", { id: taskId });
      if (job) onUpdate(job);
    } catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  const directory = review.projectDirectory === "." ? "Git 根目录" : review.projectDirectory;
  const verdict = report && <div className="plane-unity-verdict" data-passed={report.passed}>
    <strong>
      {report.passed ? <CircleCheck size={22} aria-hidden="true" /> : <CircleX size={22} aria-hidden="true" />}
      {!report.passed ? "机器人验收未通过" : pendingDecision && !preview ? "机器人验收通过，待人工最终验收" : "机器人验收通过"}
    </strong>
    {topicId && <button type="button" className="btn-ghost small" aria-expanded={showingDoc} disabled={loadingDoc}
      onClick={() => showingDoc ? setDocument(null) : void openReport()}><FileText size={15} aria-hidden="true" />{loadingDoc ? "正在读取…" : showingDoc ? "收起验收文档" : "查看验收文档"}</button>}
  </div>;
  const summary = <>
    {verdict}
    {needsAction && (current.waitReason === "foreground" ? <div className="plane-unity-head">
      {current.id === switchedId ? <span>本次已改用后台，正在刷新工单。</span> : <>
        <span>本次需要在隔离工程核对冻结版本。改用后台不会更改默认设置。</span>
        <button type="button" className="btn-primary small" disabled={busy} onClick={() => void switchToBackground(current.id)}>本次改用后台</button>
      </>}
    </div> : <p className="side-note">请在「设置 → 插件管理 → Unity 验收」中恢复后台接单。</p>)}
    {review.botVerification && !report && !needsAction && <p className="side-note plane-unity-wait" aria-live="polite">{current?.failureStage === "environment" ? "已保留本版候选，待环境恢复后重试。"
      : current?.state === "failed" ? "本轮已结束，等待机器人处理失败结果。" : "等待机器人跑完游戏并生成验收文档。"}</p>}
    {preview?.summary}
  </>;
  return <section className="plane-unity-review" aria-label="共享 Unity 验收">
    {!preview && <div className="plane-unity-head">
      <strong>共享 Unity 验收</strong>
      {directory && <span>Unity 工程目录 <code>{directory}</code></span>}
    </div>}
    {review.blocked && <p className="form-error" role="alert">{review.blocked}</p>}
    {review.occupant && <p className="side-note">当前工单 {review.occupant.item} · {labels[review.occupant.state]}</p>}
    {review.position && <p className="side-note">本单排队第 {review.position} 位</p>}
    {!preview && summary}
    {current && <RunEvidence key={current.id} link={link} taskId={taskId} run={current} directory={directory}
      preview={preview && { ...preview, summary }} />}
    {showingDoc && document && <div className="plane-unity-doc" ref={docRef}><Markdown source={document.body} /></div>}
    {!review.botVerification && current?.awaitingRecord && available && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void record(current.id)}>保存截图</button>}
    {!review.botVerification && (review.requiresVisual || review.requiresRecording) && current?.state !== "ready" && <p className="side-note">请先保存本版的共享验收截图或 GIF。</p>}
    {!review.botVerification && !current && !review.blocked && <p className="side-note">本版待运行。验收用独立完整工作树和私有 Library。</p>}
    {!review.botVerification && available && !review.blocked && (!current || current.state === "failed") && (editing ? <div className="plane-original-review-form">
      <label>Unity.exe 的完整路径<input value={editor} onChange={(event) => setEditor(event.target.value)} /></label>
      <label>构建目标<select value={buildTarget} onChange={(event) => setBuildTarget(event.target.value as PlaneUnityBuildTarget | "")}>
        <option value="">Unity 默认</option>
        {Object.entries(PLANE_UNITY_BUILD_TARGETS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>PlayMode 测试方法<input value={method} onChange={(event) => setMethod(event.target.value)} required aria-invalid={!!method.trim() && !entry} placeholder="命名空间.类名.方法名" /></label>
      <p className="side-note">请使用能输出逐项实测和 PNG 或 GIF 画面的测试用例。若工单选了前台，提交后需确认本次改用后台。</p>
      {method.trim() && !entry && <p className="form-error" role="alert">请填写完整的 PlayMode 方法名，可带 UnityTests.PlayMode. 前缀。</p>}
      <button type="button" className="btn-primary small" disabled={busy || !editor.trim() || !entry} onClick={() => void queue()}>加入验收队列</button>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </div> : <button type="button" className="btn-ghost small" onClick={() => setEditing(true)}>{current ? "重新排队运行" : "在共享验收树运行并截图"}</button>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!!review.history.length && <details className="plane-unity-history" onToggle={event => {
      if (!event.currentTarget.open) event.currentTarget.querySelectorAll("video").forEach(player => player.pause());
    }}>
      <summary className="plane-unity-toggle"><History size={16} aria-hidden="true" />以前的运行记录<span>{review.history.length} 项</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <div className="plane-unity-history-list">{review.history.map((run) => <RunEvidence key={run.id} link={link} taskId={taskId} run={run} />)}</div>
    </details>}
  </section>;
}

function queueReview(link: HostLink, taskId: string, input: Parameters<typeof call<"POST /api/team-board/local/:id/bot/unity-review">>[3]) {
  return call(link, "POST /api/team-board/local/:id/bot/unity-review", { id: taskId }, input);
}
