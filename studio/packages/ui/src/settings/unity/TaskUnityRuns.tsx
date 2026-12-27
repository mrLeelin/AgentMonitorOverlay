import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { UnityConsoleRun } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { dateTime, duration, resultName, runMode } from "./format.js";
import { UnityDrawer } from "./UnityDrawer.js";
import { RunInfo } from "./UnityRuns.js";
import { useUnityConsole, message } from "./useUnityConsole.js";
import "./unity.css";

export function TaskUnityRuns({ link, taskId }: { link: HostLink; taskId: string }) {
  const { summary } = useUnityConsole(link, false);
  const [runs, setRuns] = useState<UnityConsoleRun[]>(), [error, setError] = useState("");
  const [selected, setSelected] = useState<string>();
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const rows = await call(link, "GET /api/unity/tasks/:taskId/runs", { taskId });
      if (request.current === seq) { setRuns(rows); setError(""); }
    } catch (e) { if (request.current === seq) setError(message(e)); }
  }, [link, taskId]);
  useEffect(() => { void refresh(); return () => { request.current++; }; }, [refresh, summary?.state, summary?.waiting]);
  const run = runs?.find(row => row.id === selected);
  return <section className="uv-task-runs" aria-label="本任务的 Unity 验收">
    <header><strong>Unity 验收记录</strong><button type="button" className="btn-ghost small" aria-label="刷新本任务验收记录" onClick={refresh}><RefreshCw size={14} /></button></header>
    {error && <div className="uv-hint" role="alert">{error}</div>}
    {!error && !runs?.length && <p className="uv-hint">{runs ? "本任务还没有已结束的后台验收。" : "正在读取验收记录…"}</p>}
    {runs?.map(row => <button key={row.id} type="button" className="uv-task-run" onClick={() => setSelected(row.id)} data-failed={row.state === "failed"}>
      <strong>{runMode(row)}<b>{resultName(row)}</b></strong>
      <span>{dateTime(row.finishedAt)} · {duration(row.timings?.editorMs)}</span>
      <span>{row.id.slice(0, 8)}{row.report?.pid ? " · PID " + row.report.pid : ""}{row.ephemeral ? " · 个人快照" : ""}</span>
    </button>)}
    {run && <UnityDrawer title={run.item} subtitle={runMode(run) + " · " + resultName(run)} onClose={() => setSelected(undefined)}>
      <RunInfo key={run.id} link={link} run={run} />
    </UnityDrawer>}
  </section>;
}
