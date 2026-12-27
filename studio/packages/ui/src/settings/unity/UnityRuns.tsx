import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FolderOpen, History as HistoryIcon, Layers } from "lucide-react";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneUnityTimings, type UnityConsole, type UnityConsoleRun, type UnityControl } from "@amo-studio/protocol";
import type { HostLink } from "../../host/client.js";
import { onHostReconnect } from "../../host/events.js";
import { ConfirmDialog } from "../../lib/ConfirmDialog.js";
import { revealInExplorer } from "../../lib/openin.js";
import { showToast } from "../../lib/toast.js";
import { SettingCard, SettingIconBadge, type SettingIconTone } from "../SettingField.js";
import { bytes, dateTime, duration, modeNames, projectLabel, projectPathKey, resultName, runMode, sourceNames } from "./format.js";
import { message } from "./useUnityConsole.js";
import { RunReport } from "./RunReport.js";

export const timingDetails = { transitionMs: "换版", testReadyMs: "测试准备", compileMs: "脚本编译", reloadMs: "域重载" } as const;
export const stageTimings: Record<Exclude<keyof PlaneUnityTimings, keyof typeof timingDetails>, string> = {
  freezeMs: "冻结", preflightWaitMs: "预检等待", preflightMs: "预检", queueMs: "排队", editorWaitMs: "等待 Editor",
  checkoutMs: "同步", frameworkMs: "框架", warmupMs: "首次预热", editorMs: "Editor", importMs: "导入", testMs: "测试", encodingMs: "编码",
};

export function formatTimingMs(ms: number) {
  return ms > 0 && ms < 1000 ? Math.max(1, Math.round(ms)) + " 毫秒" :
    ms >= 1000 && ms < 60_000 ? Number((ms / 1000).toFixed(1)) + " 秒" : duration(ms);
}

export function executionModeText(run: UnityConsoleRun) {
  return "申请" + modeNames[run.requested] + " · " + (run.reusedFrom ? "复用证据，未启动 Unity" : run.needsBackground ? "等待用户选择" :
    run.state === "queued" ? "等待执行" : run.actual !== "foreground" && !run.startedAt && !run.report?.pid && !run.timings?.editorMs ? "未启动 Unity" : run.actual ? "实际" + modeNames[run.actual] : "待确定");
}

function TimingRow({ values, detail }: { values?: PlaneUnityTimings; detail?: boolean }) {
  const labels: Partial<Record<keyof PlaneUnityTimings, string>> = detail ? timingDetails : stageTimings;
  const pieces = (Object.keys(labels) as (keyof PlaneUnityTimings)[]).flatMap(key => {
    const ms = values?.[key];
    if (ms == null) return [];
    return [<span key={key} style={{ whiteSpace: "nowrap" }}>{labels[key]} {formatTimingMs(ms)}</span>];
  });
  if (!pieces.length) return null;
  return <><dt>{detail ? "耗时明细" : "阶段耗时"}</dt>
    <dd style={{ display: "flex", flexWrap: "wrap", columnGap: 12 }}>
      {pieces}
      {detail && <div className="uv-hint">明细与同步、Editor 阶段的耗时有重叠，请勿相加。</div>}
    </dd>
  </>;
}

export const UnityTasks = createContext<{ ids: Set<string>; open?(taskId: string): void } | null>(null);
export const UnityProjectNames = createContext<ReadonlyMap<string, string> | undefined>(undefined);

// A pending gesture belongs to the displayed run. A reconnect or a lost status read retires it,
// even if the next snapshot happens to carry the same identifiers.
export function useRunConfirmation<T>(allowed: (choice: T) => boolean) {
  const [choice, setChoice] = useState<T>();
  const pending = useRef<T | undefined>(undefined);
  const valid = choice !== undefined && allowed(choice);
  const clear = useCallback(() => { pending.current = undefined; setChoice(undefined); }, []);
  useEffect(() => {
    if (choice === undefined) return;
    if (!valid) { clear(); return; }
    return onHostReconnect(clear);
  }, [choice, valid, clear]);
  return {
    choice: valid ? choice : undefined,
    request(next: T) { pending.current = next; setChoice(next); },
    clear,
    submit(send: (selected: T) => void) {
      if (choice === undefined || pending.current !== choice || !allowed(choice)) return;
      clear();
      send(choice);
    },
  };
}

export function runTone(run: UnityConsoleRun): string {
  return run.canceled ? "" : run.state === "failed" ? "bad" : run.state === "ready" ? (run.actual === "foreground" ? "" : "ok") : run.needsBackground ? "warn" : "brand";
}

function badgeToneForRun(run: UnityConsoleRun): SettingIconTone {
  if (run.canceled) return "neutral";
  if (run.state === "failed") return "red";
  if (run.state === "ready") return run.actual === "foreground" ? "neutral" : "green";
  if (run.needsBackground) return "amber";
  return run.actual === "foreground" ? "green" : "cyan";
}

export function RunInfo({ run, link }: { run: UnityConsoleRun; link: HostLink }) {
  const folder = run.evidenceDirectory;
  const tasks = useContext(UnityTasks);
  return <div className="uv-run-detail">
    <RunReport key={run.id} run={run} link={link} />
    <dl className="uv-defs">
      <dt>运行编号</dt><dd>{run.id}</dd>
      {run.project && <><dt>工程目录</dt><dd>{run.project}</dd></>}
      {run.editor && <><dt>Editor</dt><dd>{run.editor}</dd></>}
      {run.method && <><dt>测试方法</dt><dd>{run.method}</dd></>}
      {run.selfTest ? <><dt>证据范围</dt><dd>插件自检，仅用于诊断，不能用于业务验收。</dd></> : <><dt>版本</dt><dd>{run.commit || "未核实"}</dd></>}
      {run.ephemeral && <><dt>证据范围</dt><dd>仅供当前个人任务检查，不能用于正式交付。</dd></>}
      <dt>执行方式</dt><dd>{executionModeText(run)}</dd>
      {run.queuedAt != null && <><dt>申请时间</dt><dd>{dateTime(run.queuedAt)}</dd></>}
      {run.startedAt != null && <><dt>开始时间</dt><dd>{dateTime(run.startedAt)}</dd></>}
      {run.finishedAt != null && <><dt>结束时间</dt><dd>{dateTime(run.finishedAt)}</dd></>}
      {run.warmup?.pid && <><dt>预热进程</dt><dd>PID {run.warmup.pid} · 与用例分开执行</dd></>}
      {!!run.warmup?.exceptionLines && <><dt>预热异常</dt><dd>日志中有 {run.warmup.exceptionLines} 行异常，首处为 {run.warmup.firstException}。请核查导入结果。</dd></>}
      <TimingRow values={run.timings} />
      {!run.reusedFrom && <TimingRow values={run.timings} detail />}
      {run.peakBytes != null && <><dt>内存峰值</dt><dd>{bytes(run.peakBytes)}</dd></>}
      {run.failureStage && !run.canceled && <><dt>失败原因</dt><dd>{run.failureStage === "candidate" ? "候选版本" : "运行环境"}</dd></>}
      {run.reusedFrom && <><dt>证据来源</dt><dd>复用运行 {run.reusedFrom.runId}</dd></>}
      {folder && <><dt>证据目录</dt><dd>{folder}</dd></>}
    </dl>
    <div className="uv-controls">
      {run.warmupDirectory && <button type="button" className="btn-ghost small" onClick={() => void revealInExplorer(link, { path: run.warmupDirectory! }).catch(error => showToast({ text: message(error), error: true }))}>
        <FolderOpen size={14} />打开预热日志目录</button>}
      {!run.selfTest && tasks?.open && tasks.ids.has(run.taskId) && <button type="button" className="btn-ghost small" onClick={() => tasks.open?.(run.taskId)}>查看任务</button>}
      {folder && <button type="button" className="btn-ghost small" onClick={() => void revealInExplorer(link, { path: folder }).catch(error => showToast({ text: message(error), error: true }))}>
        <FolderOpen size={14} />打开证据目录</button>}
    </div>
  </div>;
}

export function RunRow({ run, link, now, current, change, disabled, onInspect }: {
  run: UnityConsoleRun;
  link: HostLink;
  now: number;
  current?: boolean;
  change?: (command: UnityControl) => void;
  disabled?: boolean;
  onInspect?(run: UnityConsoleRun): void;
}) {
  const pending = !!change && !run.selfTest && run.state === "queued" && run.actual !== "foreground" && !run.canceled;
  const cancel = useRunConfirmation<string>(id => pending && !disabled && run.id === id);
  const completed = !current && !change;
  const origin = run.actual ?? run.requested;
  const execution = run.reusedFrom ? "复用证据" : completed && run.actual === "background" && run.resident != null
    ? (run.report?.execution === "reused" ? "复用常驻进程" : run.resident ? "后台常驻" :
      run.report?.execution === "batch" || run.state === "ready" ? "后台按次" : "后台") : modeNames[origin];
  const tone = runTone(run);
  const elapsed = run.startedAt ?? run.queuedAt;
  const projName = projectLabel(run.project, useContext(UnityProjectNames));
  const meta = [
    projName,
    !run.selfTest && sourceNames[run.source],
    execution,
    runMode(run),
    run.buildTarget && PLANE_UNITY_BUILD_TARGETS[run.buildTarget],
    !run.selfTest && run.commit?.slice(0, 9),
    completed ? dateTime(run.finishedAt ?? elapsed) : elapsed != null && (run.startedAt != null ? "已运行 " : "已等待 ") + duration(now - elapsed),
  ].filter(Boolean).join(" · ");

  const runDuration = completed && run.startedAt != null && run.finishedAt != null ? duration(run.finishedAt - run.startedAt) : undefined;

  if (onInspect) {
    return <div className="uv-list-row" data-testid="unity-run">
      <div className="uv-list-row-main">
        <button type="button" className="uv-row-trigger" onClick={() => onInspect(run)}>
          <SettingIconBadge
            icon={completed ? <HistoryIcon size={15} /> : <Layers size={15} />}
            tone={badgeToneForRun(run)}
            size="sm"
          />
          <span className="uv-row-text">
            <span className="uv-row-title">
              {current && <span className="uv-current">当前</span>}
              {run.selfTest && <span className="settings-pill brand">插件自检</span>}
              {run.ephemeral && <span className="uv-current">个人快照</span>}
              <strong>{run.item}</strong>
            </span>
            <span className="uv-hint">{meta}</span>
            {run.message && <span className="uv-hint uv-row-note">{run.message}</span>}
          </span>
        </button>
        <div className="uv-list-row-side">
          {runDuration && <span className="uv-mono-dim">{runDuration}</span>}
          <span className={"settings-pill " + tone}>{resultName(run)}</span>
          {pending && run.needsBackground && (
            <button type="button" className="btn-primary small" disabled={disabled} onClick={() => change({ action: "background", runId: run.id })}>本次改用后台</button>
          )}
          {pending && (
            <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => cancel.request(run.id)}>取消申请</button>
          )}
        </div>
      </div>
      {pending && cancel.choice && <ConfirmDialog title="取消这次验收申请？" danger action="取消申请" onCancel={cancel.clear}
        onConfirm={() => cancel.submit(runId => change({ action: "cancel", runId }))}>
        <p>仅取消「{run.item}」这次排队，其他验收不受影响。</p>
      </ConfirmDialog>}
    </div>;
  }

  const href = "uv-run-" + run.id;
  return <div className="uv-run" data-testid="unity-run">
    <details>
      <summary aria-controls={href}>
        <ChevronRight size={15} aria-hidden="true" />
        <div className="uv-run-body">
          <strong>{current && <span className="uv-current">当前</span>}{run.selfTest && <span className="uv-current">插件自检</span>}{run.ephemeral && <span className="uv-current">个人快照</span>}{run.item}</strong>
          <span className="uv-hint">{meta}</span>
        </div>
        <span className={"settings-pill " + tone}>{resultName(run)}</span>
      </summary>
      <div id={href}><RunInfo run={run} link={link} /></div>
    </details>
    {run.message && <div className="uv-hint uv-run-note">{run.message}</div>}
    {pending && <div className="uv-run-actions">
      {run.needsBackground && <><span className="uv-hint">未选择时继续等待，默认设置不变。</span><button type="button" className="btn-primary small" disabled={disabled} onClick={() => change({ action: "background", runId: run.id })}>本次改用后台</button></>}
      <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => cancel.request(run.id)}>取消申请</button>
    </div>}
    {pending && cancel.choice && <ConfirmDialog title="取消这次验收申请？" danger action="取消申请" onCancel={cancel.clear}
      onConfirm={() => cancel.submit(runId => change({ action: "cancel", runId }))}>
      <p>仅取消「{run.item}」这次排队，其他验收不受影响。</p>
    </ConfirmDialog>}
  </div>;
}

export function History({ data, link, onInspect }: { data: UnityConsole; link: HostLink; onInspect?(run: UnityConsoleRun): void }) {
  const [source, setSource] = useState(""), [mode, setMode] = useState(""), [result, setResult] = useState(""), [project, setProject] = useState(""), [query, setQuery] = useState("");
  const names = useContext(UnityProjectNames);
  // A delayed storage scan can improve the display name without changing the selected path.
  const projects = useMemo(() => {
    const byPath = new Map<string, { path: string; name: string }>();
    for (const run of data.history) {
      if (run.project) byPath.set(projectPathKey(run.project), { path: run.project, name: projectLabel(run.project, names) ?? run.project });
    }
    const counts = new Map<string, number>();
    for (const { name } of byPath.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
    return [...byPath].map(([key, { path, name }]) => ({ key, label: counts.get(name) === 1 ? name : name + " · " + path }));
  }, [data.history, names]);
  const selected = projects.some(p => p.key === project) ? project : "";
  const term = query.trim().toLowerCase();
  const runs = data.history.filter(row =>
    (!source || (row.selfTest ? "self-test" : row.source) === source)
    && (!mode || row.actual === mode)
    && (!result || (row.canceled ? "canceled" : row.state) === result)
    && (!selected || row.project && projectPathKey(row.project) === selected)
    && (!term || [row.item, row.project, projectLabel(row.project, names), row.commit, row.id, row.method].some(text => text?.toLowerCase().includes(term))),
  );
  if (!data.history.length) return <div className="uv-empty-card"><HistoryIcon size={24} /><strong>还没有运行记录</strong><span>完成首次后台或前台验收后，这里会保留最近记录。</span></div>;
  return <>
    <div className="uv-filters">
      <input className="field" type="search" placeholder="查找工程、任务或版本" aria-label="查找运行记录" value={query} onChange={e => setQuery(e.target.value)} />
      {projects.length > 1 && (
        <select className="field" aria-label="按工程筛选" value={selected} onChange={e => setProject(e.target.value)}>
          <option value="">全部工程 ({projects.length})</option>
          {projects.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
      )}
      <select className="field" aria-label="任务来源" value={source} onChange={e => setSource(e.target.value)}>
        <option value="">全部来源</option><option value="team">团队工单</option><option value="personal">个人任务</option><option value="self-test">插件自检</option>
      </select>
      <select className="field" aria-label="实际执行方式" value={mode} onChange={e => setMode(e.target.value)}>
        <option value="">全部方式</option><option value="background">后台</option><option value="foreground">前台</option>
      </select>
      <select className="field" aria-label="运行结果" value={result} onChange={e => setResult(e.target.value)}>
        <option value="">全部结果</option><option value="ready">已完成</option><option value="failed">失败</option><option value="canceled">已取消</option>
      </select>
    </div>
    {runs.length ? (
      <SettingCard ariaLabel="运行记录列表">
        {runs.map(row => <RunRow key={row.id} link={link} run={row} now={data.sampledAt} onInspect={onInspect} />)}
      </SettingCard>
    ) : <div className="uv-empty-card" role="status"><strong>没有符合筛选条件的运行记录</strong></div>}
  </>;
}
