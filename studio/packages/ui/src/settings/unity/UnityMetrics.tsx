import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { PLANE_UNITY_BUILD_TARGETS, type UnityConsole, type UnityMetrics, type UnityProcessUsage } from "@amo-studio/protocol";
import { bytes, dateTime, duration, percent, rate, time } from "./format.js";

const roles: Record<UnityProcessUsage["role"], string> = {
  editor: "Editor", compiler: "编译", import: "导入", encoder: "编码", packages: "包管理器",
};
const counters = { privateWorkingSetBytes: "专用工作集", cpuPercent: "CPU", gpuPercent: "GPU" };

export function trendPoints(metrics: UnityMetrics, kind: keyof typeof counters) {
  const cutoff = metrics.sampledAt - 15 * 60_000;
  const points = metrics.history.filter(point => point.sampledAt >= cutoff && point.sampledAt <= metrics.sampledAt);
  const start = points[0]?.sampledAt ?? cutoff;
  const range = Math.max(1, metrics.sampledAt - start);
  const peak = Math.max(1, ...points.map(point => point[kind] ?? 0));
  const scale = kind === "privateWorkingSetBytes" ? peak : 100;
  // Unavailable samples and long gaps must not look like interpolation through real measurements.
  let prev: number | undefined, count = 0;
  const path: string[] = [];
  for (const p of points) {
    const value = p[kind];
    if (value == null || !Number.isFinite(value)) { prev = undefined; continue; }
    const x = 600 * (p.sampledAt - start) / range;
    const y = 70 - 64 * Math.max(0, Math.min(value / scale, 1));
    path.push((prev == null || p.sampledAt - prev > 30_000 ? "M" : "L") + x.toFixed(2) + " " + y.toFixed(2));
    prev = p.sampledAt;
    count++;
  }
  return { start, path: path.join(" "), count, scale };
}

function Trend({ metrics }: { metrics: UnityMetrics }) {
  const [kind, select] = useState<keyof typeof counters>("privateWorkingSetBytes");
  const { start, count, path, scale } = trendPoints(metrics, kind);
  const max = kind === "privateWorkingSetBytes" ? bytes(scale) : "100%";
  return <div className="uv-trend">
    <div className="uv-section-title"><strong>最近 15 分钟</strong>
      <div role="group" aria-label="切换趋势指标" className="uv-inline">
        {(Object.keys(counters) as (keyof typeof counters)[]).map(key => <button className="uv-text-btn" type="button"
          key={key} aria-pressed={key === kind} onClick={() => select(key)}>{counters[key]}</button>)}
      </div>
    </div>
    {count < 2 || !path.includes("L") ? <div className="uv-hint">暂无连续的{counters[kind]}采样</div> : <>
      <div className="uv-plot">
        <svg role="img" aria-label={counters[kind] + "趋势，从 " + time(start) + " 到 " + time(metrics.sampledAt) + "，共 " + count + " 个采样点"}
          viewBox="0 0 600 76" preserveAspectRatio="none">
          {[6, 38, 70].map(y => <path key={y} d={"M0 " + y + " H600"} stroke="var(--settings-border-strong)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />)}
          <path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span>{max}</span><span>0</span>
      </div>
      <div className="uv-section-title uv-hint"><span>{time(start)}</span><span>{time(metrics.sampledAt)}</span></div>
    </>}
  </div>;
}

function ProcessTable({ metrics, defaultOpen }: { metrics: UnityMetrics; defaultOpen?: boolean }) {
  return <details className="uv-processes" open={defaultOpen}>
    <summary><ChevronRight size={15} />进程明细 · {metrics.processes.length} 个</summary>
    <div className="uv-table-wrap">
      <table>
        <thead><tr><th>进程</th><th>PID</th><th>专用工作集</th><th>工作集</th><th>专用提交</th><th>CPU</th></tr></thead>
        <tbody>{metrics.processes.map(proc => <tr key={proc.pid + "-" + proc.startedAt}>
          <td title={proc.name + " · " + dateTime(proc.startedAt) + " 启动"}>{roles[proc.role]}</td>
          <td>{proc.pid}</td><td>{bytes(proc.privateWorkingSetBytes)}</td><td>{bytes(proc.workingSetBytes)}</td>
          <td>{bytes(proc.privateBytes)}</td><td>{percent(proc.cpuPercent)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="uv-hint">内存按后台 Editor 及其专属子进程的专用工作集统计。CPU 按整机算，不含主工程。</div>
  </details>;
}

export function Metrics({ data, embedded }: { data: UnityConsole; embedded?: boolean }) {
  const { metrics: m, editorVersion, editorStartedAt, runnerPid, instance } = data;
  if (!instance && !m && !data.pid && !runnerPid && !editorStartedAt) {
    return embedded ? <div className="uv-empty-card"><strong>暂无后台进程采样</strong><span>后台 Unity 启动后，这里会显示 15 分钟资源曲线与进程明细。</span></div> : null;
  }
  const idle = !data.current && instance;
  const since = editorStartedAt ?? data.current?.startedAt;
  const reading = since != null && data.sampledAt - since <= 15_000;
  return <section className={embedded ? "uv-stats is-embedded" : "uv-card uv-stats"} aria-label="后台进程资源占用">
    {idle && <>
      <div className="uv-section-title">
        <h3>常驻工程 · {idle.buildTarget ? PLANE_UNITY_BUILD_TARGETS[idle.buildTarget] : "平台未知"}</h3>
        <span>本进程已完成 {idle.completed} 轮{idle.idleSince != null && " · 已空闲 " + duration(data.sampledAt - idle.idleSince)}</span>
      </div>
      <dl className="uv-defs">
        <dt>工程目录</dt><dd>{idle.project}</dd>
        <dt>Editor 程序</dt><dd>{idle.editor}</dd>
      </dl>
    </>}
    <div className="uv-section-title"><h3>资源占用</h3><span>{m ? time(m.sampledAt) + " 采样" : reading ? "等待采样" : "采样暂不可用"}</span></div>
    {m?.stale && <div className="uv-alert" role="status">采样已过期，以下为最后一次读数。</div>}
    <div className={embedded ? "uv-grid is-two" : "uv-grid"}>
      <div title="专用工作集"><span>内存</span><strong>{bytes(m?.privateWorkingSetBytes ?? data.memoryBytes)}</strong></div>
      <div><span>{idle ? "进程峰值" : "本轮峰值"}</span><strong>{bytes(idle ? m?.peakBytes : m?.runPeakBytes)}</strong></div>
      <div><span>CPU</span><strong>{percent(m?.cpuPercent ?? data.cpuPercent)}</strong></div>
      <div><span>GPU</span><strong>{percent(m?.gpuPercent)}</strong></div>
    </div>
    {m && <Trend metrics={m} />}
    <dl className="uv-stats-defs">
      {editorVersion && <div><dt>Unity 版本</dt><dd>{editorVersion}</dd></div>}
      {editorStartedAt != null && <div><dt>运行时长</dt><dd title={dateTime(editorStartedAt) + " 启动"}>{duration(data.sampledAt - editorStartedAt)}</dd></div>}
      {runnerPid && <div><dt>运行器 PID</dt><dd>{runnerPid}</dd></div>}
      {data.pid && <div><dt>Editor PID</dt><dd>{data.pid}</dd></div>}
      {instance && !idle && <div><dt>本进程已完成</dt><dd>{instance.completed} 轮</dd></div>}
      {m && <>
        {!idle && <div><dt>进程峰值</dt><dd>{bytes(m.peakBytes)}</dd></div>}
        <div><dt>系统可用内存</dt><dd>{bytes(m.availableBytes)}</dd></div>
        <div><dt>专用提交量</dt><dd>{bytes(m.privateBytes)}</dd></div>
        <div><dt>可用提交额度</dt><dd>{bytes(m.commitAvailableBytes)}</dd></div>
        <div><dt>显存</dt><dd>{bytes(m.gpuBytes)}</dd></div>
        <div><dt>可用磁盘</dt><dd>{bytes(m.freeDiskBytes)}</dd></div>
        <div><dt>读取速率</dt><dd>{rate(m.readBytesPerSecond)}</dd></div>
        <div><dt>写入速率</dt><dd>{rate(m.writeBytesPerSecond)}</dd></div>
      </>}
    </dl>
    {!!m?.processes.length && <ProcessTable metrics={m} defaultOpen={embedded} />}
  </section>;
}
