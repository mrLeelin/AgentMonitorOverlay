import { useContext, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlertTriangle, Check, CheckCircle2, CircleAlert, CircleHelp, Clock3, Copy, Download,
  ExternalLink, FolderOpen, Image as ImageIcon, Info, Layers, Table2, Terminal, X,
} from "lucide-react";
import { PLANE_UNITY_BUILD_TARGETS, type UnityConsoleRun, type UnityRunDetail } from "@amo-studio/protocol";
import type { HostLink } from "../../host/client.js";
import { revealInExplorer } from "../../lib/openin.js";
import { showToast } from "../../lib/toast.js";
import { bytes, dateTime, duration, projectLabel, resultName, runMode, sourceNames, time } from "./format.js";
import {
  artifact, buildOutcomes, executionSummary, fileExts, fileLabels, fileNames, parseBinding,
  RunPictures, useRunDetail, verdictTitle,
} from "./RunReport.js";
import { UnityDrawer } from "./UnityDrawer.js";
import { executionModeText, formatTimingMs, stageTimings, timingDetails, UnityProjectNames, UnityTasks } from "./UnityRuns.js";
import { message } from "./useUnityConsole.js";

export type UnityRunPanelTab = "overview" | "data" | "timing" | "env";

const stageColors: Record<string, string> = {
  freezeMs: "#94a3b8",
  preflightWaitMs: "#f5b942",
  preflightMs: "#fb923c",
  queueMs: "#94a3b8",
  editorWaitMs: "#f5b942",
  checkoutMs: "#60a5fa",
  frameworkMs: "#818cf8",
  warmupMs: "#c084fc",
  editorMs: "#2ad1b2",
  importMs: "#38bdf8",
  testMs: "#4ade80",
  encodingMs: "#a78bfa",
  transitionMs: "#60a5fa",
  testReadyMs: "#38bdf8",
  compileMs: "#fb923c",
  reloadMs: "#a78bfa",
};

function copyField(value: string, label: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(value).then(
      () => showToast({ text: "已复制" + label }),
      () => showToast({ text: "复制" + label + "失败", error: true }),
    );
  }
}

function verdictTone(run: UnityConsoleRun, visualState?: string): "ok" | "bad" | "info" | "neutral" {
  if (run.canceled) return "neutral";
  if (run.state === "failed" || visualState === "failed") return "bad";
  if (run.reusedFrom && run.state === "ready") return "info";
  if (run.state === "ready") return run.actual === "foreground" ? "neutral" : "ok";
  return "info";
}

function TimingWaterfall({ title, entries, note, extra }: {
  title: string;
  entries: Array<{ key: string; label: string; ms: number; text: string }>;
  note?: string;
  extra?: string;
}) {
  if (!entries.length) return null;
  const maxMs = Math.max(...entries.map(e => e.ms), 1);
  return <section className="uv-p2-card uv-p2-wf" aria-label={title}>
    <div className="uv-p2-card-head">
      <strong>{title}</strong>
      {extra && <span className="uv-mono-dim">{extra}</span>}
    </div>
    <div className="uv-p2-wf-rows">
      {entries.map(item => {
        const pct = item.ms <= 0 ? 1.5 : Math.max(2, (item.ms / maxMs) * 100);
        return <div key={item.key} className="uv-p2-wf-row">
          <span className="uv-p2-wf-name">{item.label}</span>
          <div className="uv-p2-wf-track" aria-hidden>
            <div className="uv-p2-wf-fill" style={{ width: pct.toFixed(1) + "%", background: stageColors[item.key] ?? "var(--primary)" }} />
          </div>
          <span className="uv-p2-wf-val">{item.text}</span>
        </div>;
      })}
    </div>
    {note && <div className="uv-hint">{note}</div>}
  </section>;
}

function ArtifactCards({ link, taskId, runId, files }: {
  link: HostLink;
  taskId: string;
  runId: string;
  files: UnityRunDetail["files"];
}) {
  if (!files.length) return null;
  return <div className="uv-p2-files" aria-label="运行产物下载">
    {files.map(f => <div key={f} className="uv-p2-file-card">
      <div className="uv-p2-file-ext" aria-hidden>{fileExts[f]}</div>
      <div className="uv-p2-file-info">
        <strong>{fileLabels[f]}</strong>
        <span className="uv-mono-dim">{fileNames[f]}</span>
      </div>
      <a className="btn-ghost small" href={artifact(link, taskId, runId, f)} download={fileNames[f]}>
        <Download size={13} aria-hidden />下载
      </a>
    </div>)}
  </div>;
}

export function UnityRunPanel({ link, run, onClose, initialTab = "overview", initialDetail }: {
  link: HostLink;
  run: UnityConsoleRun;
  onClose?(): void;
  initialTab?: UnityRunPanelTab;
  initialDetail?: UnityRunDetail;
}) {
  const [tab, setTab] = useState<UnityRunPanelTab>(initialTab);
  const [onlyBad, setOnlyBad] = useState(false);
  const tasks = useContext(UnityTasks);
  const names = useContext(UnityProjectNames);
  const fetched = useRunDetail(link, run);
  const detail = initialDetail ?? fetched.detail;
  const error = initialDetail ? "" : fetched.error;
  const fetchDetail = fetched.fetchDetail;
  const reload = fetched.reload;

  const report = detail?.report ?? run.report;
  const outcomes = report && !run.reusedFrom ? buildOutcomes(run, report) : [];
  const passedCount = outcomes.filter(o => o.state === "passed").length;
  const tone = verdictTone(run, report?.visual);
  const title = report && !run.reusedFrom ? verdictTitle(run, report) : run.reusedFrom && run.state === "ready" ? "已复用同版本实测证据" : resultName(run);
  const execText = executionSummary(report);
  const modeText = executionModeText(run);
  const projName = projectLabel(run.project, names);
  const wallMs = run.startedAt != null && run.finishedAt != null ? Math.max(0, run.finishedAt - run.startedAt) : undefined;
  const wallText = wallMs != null ? duration(wallMs) : run.timings?.editorMs != null ? duration(run.timings.editorMs) : undefined;
  const notes = [...new Set([run.message, report?.reason, report?.visualIssue])].filter((s): s is string => !!s);
  const scopeNote = run.selfTest
    ? "插件自检，仅用于诊断，不能用于业务验收。"
    : run.ephemeral
      ? "仅供当前个人任务检查，不能用于正式交付。"
      : undefined;

  const stageEntries = (Object.keys(stageTimings) as (keyof typeof stageTimings)[]).flatMap(key => {
    const ms = run.timings?.[key];
    return ms == null ? [] : [{ key, label: stageTimings[key], ms, text: formatTimingMs(ms) }];
  });
  const detailEntries = !run.reusedFrom
    ? (Object.keys(timingDetails) as (keyof typeof timingDetails)[]).flatMap(key => {
      const ms = run.timings?.[key];
      return ms == null ? [] : [{ key, label: timingDetails[key], ms, text: formatTimingMs(ms) }];
    })
    : [];

  const samplesSummary = report?.assertions?.samples;
  const checks = detail?.checks ?? [];
  const pictures = detail?.pictures ?? [];
  const files = detail?.files ?? [];

  const openDir = (path: string) => void revealInExplorer(link, { path })
    .catch(err => showToast({ text: message(err), error: true }));

  const navItems: Array<{ id: UnityRunPanelTab; label: string; icon: ReactNode; badge: string }> = [
    {
      id: "overview",
      label: "总览与画面",
      icon: <ImageIcon size={15} aria-hidden />,
      badge: pictures.length ? pictures.length + " 张" : resultName(run),
    },
    {
      id: "data",
      label: "数据与断言",
      icon: <Table2 size={15} aria-hidden />,
      badge: samplesSummary ? `${samplesSummary.matched}/${samplesSummary.total}` : checks.length ? `${checks.length} 条` : "—",
    },
    {
      id: "timing",
      label: "耗时与产物",
      icon: <Clock3 size={15} aria-hidden />,
      badge: wallText ?? (files.length ? files.length + " 份" : "—"),
    },
    {
      id: "env",
      label: "环境与路径",
      icon: <Terminal size={15} aria-hidden />,
      badge: run.commit ? run.commit.slice(0, 7) : "详情",
    },
  ];

  function onNavKeyDown(event: KeyboardEvent<HTMLElement>) {
    const idx = navItems.findIndex(item => item.id === tab);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? navItems.length - 1
      : event.key === "ArrowDown" || event.key === "ArrowRight" ? (idx + 1) % navItems.length
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? (idx + navItems.length - 1) % navItems.length
      : -1;
    if (next < 0) return;
    event.preventDefault();
    setTab(navItems[next]!.id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  const VerdictIcon = tone === "bad" ? CircleAlert : tone === "info" ? Layers : tone === "ok" ? CheckCircle2 : CircleHelp;

  const envRows: Array<{ label: string; value: string; copyable?: boolean }> = [
    { label: "运行编号", value: run.id, copyable: true },
    ...(run.method ? [{ label: "测试方法", value: run.method, copyable: true }] : []),
    ...(!run.selfTest ? [{ label: "版本", value: run.commit || "未核实", copyable: !!run.commit }] : []),
    ...(scopeNote ? [{ label: "证据范围", value: scopeNote }] : []),
    { label: "执行方式", value: execText ? `${modeText}（${execText}）` : modeText },
    ...(run.failureStage && !run.canceled ? [{ label: "失败原因", value: run.failureStage === "candidate" ? "候选版本" : "运行环境" }] : []),
    ...(run.reusedFrom ? [{ label: "证据来源", value: "复用运行 " + run.reusedFrom.runId, copyable: true }] : []),
    ...(run.editor ? [{ label: "Editor", value: run.editor, copyable: true }] : []),
    ...(run.project ? [{ label: "工程目录", value: run.project, copyable: true }] : []),
    ...(run.evidenceDirectory ? [{ label: "证据目录", value: run.evidenceDirectory, copyable: true }] : []),
  ];

  const clockCards = [
    run.queuedAt != null && { label: "申请时间", value: time(run.queuedAt), title: dateTime(run.queuedAt) },
    run.startedAt != null && { label: "开始时间", value: time(run.startedAt), title: dateTime(run.startedAt) },
    run.finishedAt != null && { label: "结束时间", value: time(run.finishedAt), title: dateTime(run.finishedAt) },
    run.peakBytes != null && { label: "内存峰值", value: bytes(run.peakBytes), title: bytes(run.peakBytes) },
  ].filter((x): x is { label: string; value: string; title: string } => !!x);

  return <div className="uv-p2 uv-run-detail" data-testid={fetchDetail ? "unity-run-report" : undefined}>
    {/* 左侧导航栏（方案 2 · 导航分栏工作台） */}
    <aside className="uv-p2-rail">
      <div className="uv-p2-verdict" data-tone={tone}>
        <div className="uv-p2-verdict-head">
          <VerdictIcon size={17} aria-hidden />
          <strong>{title}</strong>
        </div>
        {(execText || modeText) && <div className="uv-p2-verdict-sub">{execText || modeText}</div>}
        <div className="uv-p2-verdict-pills">
          {outcomes.length > 0 && <span className={`uv-p2-pill ${tone}`}>{passedCount}/{outcomes.length} 项</span>}
          {wallText && <span className="uv-p2-pill">{wallText}</span>}
          {run.peakBytes != null && <span className="uv-p2-pill">{bytes(run.peakBytes)}</span>}
        </div>
        <button type="button" className="uv-p2-runid" onClick={() => copyField(run.id, "运行编号")} title={"复制运行编号：" + run.id}>
          <Copy size={11} aria-hidden />
          <code>{run.id}</code>
        </button>
      </div>

      <nav className="uv-p2-nav" role="tablist" aria-label="验收报告分区" onKeyDown={onNavKeyDown}>
        {navItems.map(item => {
          const selected = tab === item.id;
          return <button
            key={item.id}
            type="button"
            role="tab"
            id={"uv-p2-tab-" + item.id}
            aria-selected={selected}
            aria-controls="uv-p2-panel"
            tabIndex={selected ? 0 : -1}
            className="uv-p2-nav-btn"
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
            <span className="uv-p2-nav-badge">{item.badge}</span>
          </button>;
        })}
      </nav>

      <div className="uv-p2-rail-foot">
        {!run.selfTest && tasks?.open && tasks.ids.has(run.taskId) && (
          <button type="button" className="btn-primary small uv-p2-foot-btn" onClick={() => { tasks.open?.(run.taskId); onClose?.(); }}>
            <ExternalLink size={14} aria-hidden />查看任务
          </button>
        )}
        {run.evidenceDirectory && (
          <button type="button" className="btn-ghost small uv-p2-foot-btn" onClick={() => openDir(run.evidenceDirectory!)}>
            <FolderOpen size={14} aria-hidden />打开证据目录
          </button>
        )}
        {run.warmupDirectory && (
          <button type="button" className="btn-ghost small uv-p2-foot-btn" onClick={() => openDir(run.warmupDirectory!)}>
            <FolderOpen size={14} aria-hidden />打开预热日志目录
          </button>
        )}
      </div>
    </aside>

    {/* 右侧宽屏主内容区 */}
    <section className="uv-p2-main">
      <header data-dialog-grip="" className="uv-p2-head">
        <div className="uv-p2-head-titles">
          <div className="uv-p2-eyebrow">
            {projName && <strong>{projName}</strong>}
            <span>{run.selfTest ? "插件自检" : sourceNames[run.source]}</span>
            <span>{runMode(run)}</span>
            {run.buildTarget && <span>{PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}</span>}
            {run.ephemeral && <span className="uv-p2-pill warn">个人快照</span>}
            {(run.finishedAt ?? run.startedAt ?? run.queuedAt) != null && (
              <span className="uv-mono-dim">{dateTime(run.finishedAt ?? run.startedAt ?? run.queuedAt)}</span>
            )}
          </div>
          <h3>{run.item}</h3>
        </div>
        {onClose && (
          <button type="button" className="uv-drawer-close" onClick={onClose} aria-label="关闭详情" title="关闭详情">
            <X size={16} aria-hidden />
          </button>
        )}
      </header>

      <div className="uv-p2-body" id="uv-p2-panel" role="tabpanel" aria-labelledby={"uv-p2-tab-" + tab}>
        {tab === "overview" && <>
          {outcomes.length > 0 && (
            <div className="uv-p2-outcomes" style={{ gridTemplateColumns: `repeat(${outcomes.length}, minmax(0, 1fr))` }}>
              {outcomes.map(item => {
                const jumpData = item.key === "samples" && checks.length > 0;
                const Icon = item.state === "passed" ? Check : item.state === "failed" ? CircleAlert : CircleHelp;
                return jumpData ? (
                  <button key={item.key} type="button" className="uv-p2-out-cell is-clickable" data-state={item.state}
                    onClick={() => setTab("data")} title="点击查看绑定数据明细">
                    <span>{item.title}</span>
                    <strong><Icon size={13} aria-hidden />{item.text}</strong>
                  </button>
                ) : (
                  <div key={item.key} className="uv-p2-out-cell" data-state={item.state}>
                    <span>{item.title}</span>
                    <strong><Icon size={13} aria-hidden />{item.text}</strong>
                  </div>
                );
              })}
            </div>
          )}

          {detail?.historical && (
            <div className="uv-p2-banner is-info">
              <Info size={14} aria-hidden />
              <span>已只读复核历史证据，保留原验收结论。</span>
            </div>
          )}

          {!run.reusedFrom && report?.reuseReason && <div className="uv-hint">{report.reuseReason}</div>}

          {(scopeNote || notes.length > 0) && (
            <div className={`uv-p2-callout${run.state === "failed" ? " is-bad" : ""}`}>
              {run.state === "failed" ? <CircleAlert size={15} aria-hidden /> : <AlertTriangle size={15} aria-hidden />}
              <div className="uv-p2-callout-lines">
                {scopeNote && <strong className="uv-p2-callout-lead">{scopeNote}</strong>}
                {notes.map((note, i) => <div key={i} className="uv-p2-callout-note" data-error={run.state === "failed"}>{note}</div>)}
              </div>
            </div>
          )}

          {!!run.warmup?.exceptionLines && (
            <div className="uv-p2-callout">
              <AlertTriangle size={15} aria-hidden />
              <div className="uv-p2-callout-lines">
                <strong className="uv-p2-callout-lead">
                  预热异常{run.warmup.pid ? `（PID ${run.warmup.pid}）` : ""}
                </strong>
                <div className="uv-p2-callout-note">
                  日志中有 {run.warmup.exceptionLines} 行异常，首处为 {run.warmup.firstException}。请核查导入结果。
                </div>
              </div>
            </div>
          )}

          {fetchDetail && (error ? (
            <div className="uv-hint" role="alert">{error} <button type="button" className="link-btn" onClick={reload}>重试</button></div>
          ) : !detail ? (
            <span className="uv-hint" role="status">正在读取本轮证据…</span>
          ) : <>
            <RunPictures link={link} taskId={run.taskId} runId={run.id} pictures={pictures} gallery />
            <ArtifactCards link={link} taskId={run.taskId} runId={run.id} files={files} />
          </>)}

          {(!fetchDetail || (!!detail && pictures.length === 0)) && <>
            <TimingWaterfall
              title="阶段耗时"
              entries={stageEntries}
              extra={[wallText && "墙钟 " + wallText, run.timings?.testMs != null && "纯测试 " + formatTimingMs(run.timings.testMs)].filter(Boolean).join(" · ") || undefined}
            />
            <section className="uv-p2-card">
              <div className="uv-p2-card-head">
                <strong>运行摘要</strong>
                <button type="button" className="uv-text-btn" onClick={() => setTab("env")}>完整环境与路径 ›</button>
              </div>
              <dl className="uv-p2-env-dl">
                {envRows.slice(0, 4).map(row => <div key={row.label} className="uv-p2-env-row">
                  <dt>{row.label}</dt>
                  <dd>{row.copyable ? <code>{row.value}</code> : row.value}</dd>
                  {row.copyable && (
                    <button type="button" className="uv-p2-copy" onClick={() => copyField(row.value, row.label)} aria-label={"复制" + row.label} title={"复制" + row.label}>
                      <Copy size={12} aria-hidden />复制
                    </button>
                  )}
                </div>)}
              </dl>
            </section>
          </>}
        </>}

        {tab === "data" && <>
          {fetchDetail && error ? (
            <div className="uv-hint" role="alert">{error} <button type="button" className="link-btn" onClick={reload}>重试</button></div>
          ) : fetchDetail && !detail ? (
            <span className="uv-hint" role="status">正在读取实测数据…</span>
          ) : checks.length > 0 ? checks.map(check => {
            const binding = parseBinding(check.observed);
            if (!binding) {
              return <section key={check.index} className="uv-p2-card">
                <div className="uv-p2-card-head"><strong>检查 {check.index} · 实测记录</strong></div>
                <pre className="uv-p2-plain">{check.observed}</pre>
              </section>;
            }
            const mismatchCount = binding.samples.filter(s => s.expected !== s.display).length;
            const rows = onlyBad ? binding.samples.filter(s => s.expected !== s.display) : binding.samples;
            return <section key={check.index} className="uv-p2-card uv-p2-obs">
              <div className="uv-p2-card-head">
                <div className="uv-p2-obs-title">
                  <strong>检查 {check.index} · <code>{binding.entry}</code></strong>
                  <span className={`uv-p2-pill ${mismatchCount ? "bad" : "ok"}`}>
                    {binding.samples.length - mismatchCount} / {binding.samples.length} 匹配
                  </span>
                </div>
                <div className="uv-p2-filters">
                  <button type="button" className={`uv-p2-filter-btn${!onlyBad ? " is-active" : ""}`} onClick={() => setOnlyBad(false)}>
                    全部 ({binding.samples.length})
                  </button>
                  <button type="button" className={`uv-p2-filter-btn${onlyBad ? " is-active" : ""}`} onClick={() => setOnlyBad(true)}>
                    仅看异常 ({mismatchCount})
                  </button>
                </div>
              </div>
              {rows.length > 0 ? (
                <div className="uv-p2-table-wrap">
                  <table className="uv-p2-table">
                    <thead><tr><th>输入</th><th>预期</th><th>实测</th></tr></thead>
                    <tbody>
                      {rows.map((s, i) => <tr key={i}>
                        <td>{s.input}</td>
                        <td>{s.expected}</td>
                        <td data-mismatch={s.expected !== s.display}>{s.display}</td>
                      </tr>)}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="uv-p2-empty-inline">全部 {binding.samples.length} 组实测均与预期一致，无异常项。</div>
              )}
            </section>;
          }) : (
            <div className="uv-empty-card">
              <Table2 size={22} aria-hidden />
              <strong>本轮没有结构化实测记录</strong>
              <span>{outcomes.length > 0 ? "可在「总览与画面」查看分项结论，或在「耗时与产物」下载完整 NUnit 报告。" : "本次运行未产出数据绑定对照表。"}</span>
            </div>
          )}
        </>}

        {tab === "timing" && <>
          {clockCards.length > 0 && (
            <div className="uv-p2-kpis" style={{ gridTemplateColumns: `repeat(${clockCards.length}, minmax(0, 1fr))` }}>
              {clockCards.map(card => <div key={card.label} className="uv-p2-kpi" title={card.title}>
                <span>{card.label}</span>
                <strong>{card.value}</strong>
              </div>)}
            </div>
          )}

          <TimingWaterfall
            title="阶段耗时"
            entries={stageEntries}
            extra={[wallText && "墙钟 " + wallText, run.timings?.testMs != null && "纯测试 " + formatTimingMs(run.timings.testMs)].filter(Boolean).join(" · ") || undefined}
          />

          <TimingWaterfall
            title="耗时明细"
            entries={detailEntries}
            note="明细与同步、Editor 阶段的耗时有重叠，请勿相加。"
          />

          {(run.warmup?.pid || !!run.warmup?.exceptionLines) && (
            <section className="uv-p2-card">
              <div className="uv-p2-card-head">
                <strong>预热信息</strong>
                {run.warmupDirectory && (
                  <button type="button" className="btn-ghost small" onClick={() => openDir(run.warmupDirectory!)}>
                    <FolderOpen size={13} aria-hidden />打开预热日志目录
                  </button>
                )}
              </div>
              <dl className="uv-p2-env-dl">
                {run.warmup?.pid && <div className="uv-p2-env-row"><dt>预热进程</dt><dd>PID {run.warmup.pid} · 与用例分开执行</dd></div>}
                {!!run.warmup?.exceptionLines && (
                  <div className="uv-p2-env-row">
                    <dt>预热异常</dt>
                    <dd>日志中有 {run.warmup.exceptionLines} 行异常，首处为 {run.warmup.firstException}。请核查导入结果。</dd>
                  </div>
                )}
              </dl>
            </section>
          )}

          {stageEntries.length === 0 && detailEntries.length === 0 && files.length === 0 && clockCards.length === 0 && (
            <div className="uv-empty-card">
              <Clock3 size={22} aria-hidden />
              <strong>暂无耗时与产物记录</strong>
              <span>本次运行尚未记录阶段耗时或可下载日志。</span>
            </div>
          )}

          <ArtifactCards link={link} taskId={run.taskId} runId={run.id} files={files} />
        </>}

        {tab === "env" && (
          <section className="uv-p2-card">
            <dl className="uv-p2-env-dl">
              {envRows.map(row => <div key={row.label} className="uv-p2-env-row">
                <dt>{row.label}</dt>
                <dd>{row.copyable ? <code>{row.value}</code> : row.value}</dd>
                {row.copyable && (
                  <button type="button" className="uv-p2-copy" onClick={() => copyField(row.value, row.label)} aria-label={"复制" + row.label} title={"复制" + row.label}>
                    <Copy size={12} aria-hidden />复制
                  </button>
                )}
              </div>)}
            </dl>
          </section>
        )}
      </div>
    </section>
  </div>;
}

export function UnityRunModal({ link, run, onClose }: {
  link: HostLink;
  run: UnityConsoleRun;
  onClose(): void;
}) {
  return <UnityDrawer variant="wide" ariaLabel={run.item} onClose={onClose}>
    <UnityRunPanel key={run.id} link={link} run={run} onClose={onClose} />
  </UnityDrawer>;
}
