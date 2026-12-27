import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, CircleAlert, CircleHelp, Download, Maximize2, X } from "lucide-react";
import type { UnityCheckState, UnityConsoleRun, UnityRunDetail, UnityRunReport } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { message } from "./useUnityConsole.js";
import "./run-report.css";

type Picture = UnityRunDetail["pictures"][number];
type Sample = { input: string; expected: string; display: string };
const fileLabels = { nunit: "NUnit 报告", log: "Editor 日志", "frame-index": "帧索引" };
const fileNames = { nunit: "tests.xml", log: "editor.log", "frame-index": "frame-index.tsv" };
const modes = { batch: "后台按次", resident: "后台常驻", reused: "复用常驻进程" };

function artifact(link: HostLink, taskId: string, runId: string, kind: string) {
  return link.url + "/api/unity/tasks/" + encodeURIComponent(taskId) + "/runs/" + encodeURIComponent(runId) + "/" + kind + "?token=" + encodeURIComponent(link.token);
}

export function RunPictures({ link, taskId, runId, pictures }: { link: HostLink; taskId: string; runId: string; pictures: Picture[] }) {
  const [index, setIndex] = useState(0);
  const [pinned, setPinned] = useState<number>();
  const [broken, setBroken] = useState<number[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const src = (i: number) => artifact(link, taskId, runId, "picture-" + i);
  const current = pictures[index];
  if (!current) return null;
  const shift = (offset: number) => setIndex(i => {
    const next = (i + pictures.length + offset) % pictures.length;
    return next === pinned ? (next + pictures.length + offset) % pictures.length : next;
  });
  const toggleCompare = () => {
    if (pinned !== undefined) return setPinned(undefined);
    setPinned(index);
    shift(1);
  };
  const navigate = pictures.length > (pinned === undefined ? 1 : 2);
  return <section className="uv-pictures" aria-label="运行画面">
    <div className="uv-evidence-head"><strong>{current.diagnostic ? "诊断画面" : "验收画面"} · {pictures.length} 张</strong>
      <span>{current.diagnostic ? "仅供排查，点击放大" : "点击放大"}</span></div>
    <div className="uv-picture-grid">
      {pictures.map((picture, i) => <button key={i} type="button" className="uv-thumb" disabled={broken.includes(i)}
        onClick={() => { setIndex(i); setPinned(undefined); dialog.current?.showModal(); }} aria-label={"放大" + picture.label}>
        {broken.includes(i) ? <span>图片不可用</span> : <img src={src(i)} alt={picture.label} loading="lazy" onError={() => setBroken(old => [...old, i])} />}
        <span>{picture.label}<Maximize2 size={12} aria-hidden /></span>
      </button>)}
    </div>
    <dialog className="uv-picture-dialog" aria-label="查看运行图片" ref={dialog} onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); dialog.current?.close(); }
        if (e.key === "ArrowRight") shift(1);
        if (e.key === "ArrowLeft") shift(-1);
      }}>
      <div className="uv-image-shell">
        <div><strong>{pinned === undefined ? current.label : navigate ? "固定左图，左右方向键切换右图" : "并排对比"}</strong>
          {pictures.length > 1 && <button type="button" className="uv-compare" onClick={toggleCompare} aria-pressed={pinned !== undefined}>{pinned === undefined ? "并排对比" : "返回单图"}</button>}
          <span>{index + 1} / {pictures.length}</span>
          <a href={src(index)} download={current.label} aria-label={pinned === undefined ? "保存原图" : "保存右图"} title={pinned === undefined ? "保存原图" : "保存右图"}><Download size={18} aria-hidden /></a>
          <button type="button" aria-label="关闭大图" onClick={() => dialog.current?.close()}><X size={19} aria-hidden /></button>
        </div>
        <div>{navigate && <button type="button" aria-label="上一张" onClick={() => shift(-1)}><ChevronLeft aria-hidden /></button>}
          {pinned === undefined ? <img key={index} src={src(index)} alt={current.label} /> :
            <div className="uv-comparison">{[pinned, index].map(i => <figure key={i}>
              <img src={src(i)} alt={pictures[i]!.label} /><figcaption>{i + 1} · {pictures[i]!.label}</figcaption>
            </figure>)}</div>}
          {navigate && <button type="button" aria-label="下一张" onClick={() => shift(1)}><ChevronRight aria-hidden /></button>}</div>
      </div>
    </dialog>
  </section>;
}

function Outcome({ title, state, text }: { title: string; state: UnityCheckState; text?: string }) {
  const Icon = state === "passed" ? CheckCircle2 : state === "failed" ? CircleAlert : CircleHelp;
  return <div className="uv-outcome" data-state={state}><Icon size={15} aria-hidden /><span>{title}</span>
    <strong>{text ?? (state === "passed" ? "通过" : state === "failed" ? "未通过" : "未核实")}</strong></div>;
}

function Observation({ check }: { check: UnityRunDetail["checks"][number] }) {
  let binding: { entry: string; samples: Sample[] } | undefined;
  try {
    const b = JSON.parse(check.observed);
    if (typeof b?.entry === "string" && Array.isArray(b.samples) && b.samples.length &&
      b.samples.every((s: Sample) => typeof s?.input === "string" && typeof s.expected === "string" && typeof s.display === "string")) binding = b;
  } catch { /* Plain text observations need no transformation. */ }
  return <details className="uv-observation">
    <summary><ChevronRight size={14} />检查 {check.index} · {binding ? binding.entry + " · " + binding.samples.length + " 组" : "实测记录"}</summary>
    {binding ? <table><thead><tr><th>输入</th><th>预期</th><th>实测</th></tr></thead><tbody>
      {binding.samples.map((s, i) => <tr key={i}><td>{s.input}</td><td>{s.expected}</td><td data-mismatch={s.expected !== s.display}>{s.display}</td></tr>)}
    </tbody></table> : <p>{check.observed}</p>}
  </details>;
}

function Outcomes({ report, run }: { report: UnityRunReport; run: UnityConsoleRun }) {
  const checks = report.assertions, samples = checks?.samples;
  const title = run.canceled ? "已取消" : run.state !== "ready" ? "验收未通过" :
    report.visual === "failed" ? "原记录通过，当前图片无法核对" : run.ephemeral ? "个人快照检查通过" : "验收通过";
  return <>
    <div className="uv-report-caption">
      <strong>{title}</strong>
      {report.execution && <span>{modes[report.execution]}{report.pid ? " · PID " + report.pid : ""}{report.released ? " · 已释放" : report.released === false ? " · 收尾时保留" : ""}</span>}
    </div>
    <div className="uv-outcomes">
      {run.mode !== "compile" && <Outcome title="NUnit 用例" state={report.nunit ?? "unverified"}
        text={report.nunit === "passed" && report.nunitCount ? report.nunitCount + " / " + report.nunitCount + " 通过" : undefined} />}
      {checks && <Outcome title="业务断言" state={checks.state} text={checks.state === "unverified" ? undefined : checks.passed + " / " + checks.total + " 通过"} />}
      {samples && <Outcome title="绑定数据" state={samples.total === samples.matched ? "passed" : "failed"} text={samples.matched + " / " + samples.total + " 匹配"} />}
      {(run.mode === "visual" || report.visual) && <Outcome title="画面证据" state={report.visual ?? "unverified"} />}
      {report.environment && <Outcome title="环境恢复" state={report.environment} />}
    </div>
  </>;
}

export function RunReport({ link, run }: { link: HostLink; run: UnityConsoleRun }) {
  const [detail, setDetail] = useState<UnityRunDetail>(), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  const { id: runId, taskId } = run;
  const fetchDetail = !!run.evidenceDirectory && !run.canceled && !run.selfTest && run.actual === "background" && (run.state === "failed" || run.state === "ready");
  useEffect(() => {
    if (!fetchDetail) return;
    let stopped = false;
    setError("");
    void call(link, "GET /api/unity/tasks/:taskId/runs/:runId", { taskId, runId }).then(data => {
      if (!stopped) setDetail(data);
    }, e => { if (!stopped) setError(message(e)); });
    return () => { stopped = true; };
  }, [fetchDetail, link, taskId, runId, retry]);
  if (!fetchDetail) return run.message ? <div className="uv-run-message">{run.message}</div> : null;
  const report = detail?.report ?? run.report;
  const notes = [...new Set([run.message, report?.reason, report?.visualIssue])].filter((s): s is string => !!s);
  return <div className="uv-report" data-testid="unity-run-report">
    {report && !run.reusedFrom && <Outcomes report={report} run={run} />}
    {notes.map((note, i) => <div key={i} className="uv-run-message" data-error={run.state === "failed"}>{note}</div>)}
    {error ? <div className="uv-hint" role="alert">{error} <button className="link-btn" onClick={() => setRetry(i => i + 1)}>重试</button></div>
      : !detail ? <span className="uv-hint" role="status">正在读取本轮证据…</span> : <>
        {detail.historical && <div className="uv-hint">已只读复核历史证据，保留原验收结论。</div>}
        <RunPictures link={link} taskId={taskId} runId={runId} pictures={detail.pictures} />
        {detail.checks.map(check => <Observation key={check.index} check={check} />)}
        {detail.files.length > 0 && <div className="uv-report-files">{detail.files.map(f =>
          <a key={f} href={artifact(link, taskId, runId, f)} download={fileNames[f]}><Download size={13} aria-hidden />{fileLabels[f]}</a>)}</div>}
      </>}
  </div>;
}
