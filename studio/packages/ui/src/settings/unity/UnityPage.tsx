import { useContext, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Activity,
  Box,
  ChevronRight,
  CircleAlert,
  CircleStop,
  HardDrive,
  History as HistoryIcon,
  Layers,
  Pause,
  Play,
  Power,
  RefreshCw,
  Unplug,
  UserRound,
  UsersRound,
} from "lucide-react";
import {
  PLANE_UNITY_BUILD_TARGETS,
  type Task,
  type UnityAcceptanceMode,
  type UnityAcceptanceSettings,
  type UnityAcceptanceSource,
  type UnityConsole,
  type UnityConsoleRun,
  type UnityControl,
} from "@amo-studio/protocol";
import type { HostLink } from "../../host/client.js";
import { ConfirmDialog } from "../../lib/ConfirmDialog.js";
import { SettingsPageActions } from "../PageActions.js";
import { SettingCard, SettingField, SettingIconBadge, SettingSwitch, type SettingIconTone } from "../SettingField.js";
import { bytes, duration, modeNames, projectLabel, projectPathKey, resultName, runMode, sourceNames, statusNames, statusTone, time } from "./format.js";
import { UnityDrawer } from "./UnityDrawer.js";
import { Metrics } from "./UnityMetrics.js";
import { UnityRunModal } from "./UnityRunPanel.js";
import { History, RunRow, UnityProjectNames, UnityTasks, runTone, useRunConfirmation } from "./UnityRuns.js";
import { UnityStorageChoice, UnityStoragePanel, summarizeStorage, useUnityStorage, type UnityStorageState } from "./UnityStorage.js";
import { SelfTestLauncher, SelfTestResult, selfTestOccupied } from "./UnitySelfTest.js";
import { useUnityConsole } from "./useUnityConsole.js";
import "./unity.css";

export type UnityPanelTab = "instances" | "queue" | "storage" | "history";
type Control = (command: UnityControl) => void;
type EngineAction = { action: "stop"; runId: string } | { action: "release"; runId?: string; pid?: number; startedAt?: number };
type DrawerState = null | { kind: "metrics" } | { kind: "run"; runId: string };

const sourceHints: Record<UnityAcceptanceSource, string> = {
  team: "后台在独立验收工程执行，不打断原工程编辑",
  personal: "前台借用已打开的原工程，播放或编译时自动等待",
};

export function AcceptanceModes({ settings, disabled, change }: { settings: UnityAcceptanceSettings; disabled: boolean; change: Control }) {
  const row = (source: UnityAcceptanceSource) => {
    const value = settings[source];
    return <SettingField
      key={source}
      icon={source === "team" ? <UsersRound size={16} /> : <UserRound size={16} />}
      iconTone={source === "team" ? "cyan" : "purple"}
      label={sourceNames[source]}
      hint={sourceHints[source]}
    >
      <div className="settings-seg" role="group" aria-label={sourceNames[source] + "验收方式"}>
        {(["background", "foreground"] as const).map((mode: UnityAcceptanceMode) => (
          <button
            type="button"
            key={mode}
            aria-pressed={mode === value}
            className="chip"
            disabled={disabled}
            onClick={() => mode !== value && change({ action: "configure", source, mode, revision: settings.revision })}
          >
            {modeNames[mode]}验收
          </button>
        ))}
      </div>
    </SettingField>;
  };

  return <SettingCard title="默认验收方式" ariaLabel="验收方式" extra={<span>仅对本机新申请生效</span>}>
    {row("team")}
    {row("personal")}
    {(settings.team === "foreground" || settings.personal === "foreground") && (
      <div className="settings-card-footer uv-hint">
        原工程版本不符或无法完成指定测试时，需要你确认本次是否改用后台。
      </div>
    )}
  </SettingCard>;
}

function engineBadgeTone(state: UnityConsole["state"]): SettingIconTone {
  if (state === "error") return "red";
  if (state === "paused" || state === "blocked" || state === "stopping") return "amber";
  if (state === "idle") return "green";
  if (state === "busy" || state === "starting") return "cyan";
  return "neutral";
}

function StandbySettings({ data, disabled, change }: { data: UnityConsole; disabled: boolean; change: Control }) {
  const status = data.standby;
  if (!status) return null;
  const { enabled, revision, projectKey, projects, phase, retryAt, lastExit } = status;
  const selected = projectKey ? projects.find(p => p.key === projectKey) : projects[0];
  const missing = !!projectKey && !selected;
  const update = (on: boolean, key?: string) => change({ action: "standby", enabled: on, revision, ...(key && { projectKey: key }) });
  const retry = phase === "blocked" || phase === "retrying";
  const detail = selected && [selected.name, selected.buildTarget && PLANE_UNITY_BUILD_TARGETS[selected.buildTarget],
    selected.noGraphics && "无图形", selected.commit.slice(0, 8)].filter(Boolean).join(" · ");
  return <SettingCard ariaLabel="后台常驻" testId="unity-standby">
    <SettingField label="一直常驻" htmlFor="uv-standby" icon={<Power size={16} />} iconTone={enabled ? "green" : "neutral"}
      hint={enabled ? "启动工作台时预热隔离工程。资源不足时让出内存，恢复后自动重试。" :
        "按需启动，验收后可复用空闲进程。开启后，工作台会自动预热并在异常退出后恢复。"}>
      <SettingSwitch id="uv-standby" checked={enabled} disabled={disabled || !enabled && missing}
        onChange={on => update(on, projectKey)} />
    </SettingField>
    {(!!projects.length || !!projectKey) && <SettingField label="常驻工程" htmlFor="uv-standby-project" icon={<Box size={16} />}
      hint={missing ? "原工程已不可用，请重新选择。" : <span title={selected?.source}>{detail}</span>}>
      <select className="field uv-standby-target" id="uv-standby-project" value={projectKey ?? ""} disabled={disabled}
        onChange={e => update(enabled, e.target.value || undefined)}>
        <option value="">跟随最近的验收工程</option>
        {missing && <option value={projectKey} disabled>工程不可用</option>}
        {projects.map(p => <option key={p.key} value={p.key} title={p.source}>
          {p.name}{projects.some(other => other.key !== p.key && other.name === p.name) ? " · " + p.source : ""}
        </option>)}
      </select>
    </SettingField>}
    {enabled && (status.message || lastExit) && <div className="settings-card-footer uv-hint uv-standby-note">
      <div role="status">
        {status.message && <div>{status.message}{retryAt && " 将在 " + time(retryAt) + " 重试。"}</div>}
        {lastExit && lastExit.reason !== status.message && <div>上次退出 · {time(lastExit.at)} · {lastExit.reason}</div>}
      </div>
      {retry && !missing && <button type="button" className="btn-ghost small" disabled={disabled || data.paused}
        onClick={() => change({ action: "retry-standby", revision })}><RefreshCw size={13}/>立即重试</button>}
    </div>}
  </SettingCard>;
}

function BackgroundInstanceSection({ data, disabled, change, onOpenMetrics, onInspectRun }: {
  data: UnityConsole;
  disabled: boolean;
  change: Control;
  onOpenMetrics(): void;
  onInspectRun(run: UnityConsoleRun): void;
}) {
  const tasks = useContext(UnityTasks);
  const current = data.current;
  const instance = data.instance;
  const hasBg = !!(current || instance || data.pid || data.runnerPid || data.state === "busy" || data.state === "starting" || data.state === "idle" || data.state === "stopping");
  const canRelease = !current?.selfTest && !!(data.pid || current || data.runnerPid) && data.state !== "stopping";
  const running = !!(current && current.actual !== "foreground" && !current.canceled);
  const label = data.stage || statusNames[data.state];
  const confirm = useRunConfirmation<EngineAction>(target => !disabled && target.runId === current?.id &&
    (target.action === "stop" ? running : canRelease && target.pid === data.pid && target.startedAt === data.editorStartedAt));
  const releasing = confirm.choice?.action === "release";

  const projectPath = current?.project ?? instance?.project;
  const projectName = projectLabel(projectPath, useContext(UnityProjectNames)) ?? "后台 Unity";
  const buildTarget = current?.buildTarget ?? instance?.buildTarget;
  const platformLabel = buildTarget ? PLANE_UNITY_BUILD_TARGETS[buildTarget] : undefined;
  const memValue = data.metrics?.privateWorkingSetBytes ?? data.memoryBytes;
  const elapsed = current ? (current.startedAt ?? current.queuedAt) : undefined;
  const idle = !current && data.state !== "starting" && data.state !== "stopping" && instance;
  const engineNote = data.message && data.message !== label && data.message !== current?.message && !data.queue.some(row => row.message === data.message)
    ? data.message : undefined;

  return <section className="uv-section" aria-label="受管后台进程">
    <div className="uv-sec-head">
      <h3>受管后台进程</h3>
      <SelfTestLauncher data={data} disabled={disabled} change={change} />
    </div>

    {hasBg ? (
      <div className="uv-entity-grid">
        <article className="uv-entity-card" data-testid="unity-bg-instance">
          <div className="uv-entity-head">
            <div className="uv-entity-lead">
              <SettingIconBadge icon={<Box size={16} />} tone={engineBadgeTone(data.state)} size="md" />
              <div className="uv-entity-titles">
                <div className="uv-inline">
                  <strong>{projectName}</strong>
                  {current?.selfTest && <span className="settings-pill brand">插件自检</span>}
                  {current?.ephemeral && <span className="settings-pill brand">个人快照</span>}
                </div>
                <div className="uv-hint">
                  {[
                    data.editorVersion && "Unity " + data.editorVersion,
                    platformLabel,
                    data.resident ? data.standby?.enabled ? "一直常驻" : "可复用" : data.standby?.phase === "starting" ? "预热中" : "按次运行",
                    data.pid && "PID " + data.pid,
                    data.editorStartedAt && "已运行 " + duration(data.sampledAt - data.editorStartedAt),
                  ].filter(Boolean).join(" · ")}
                </div>
              </div>
            </div>
            <div className="uv-inline">
              <span className={"settings-pill " + statusTone(data.state)}>{label}</span>
              {data.paused && data.state !== "paused" && <span className="settings-pill warn">已暂停接单</span>}
              {data.metrics?.stale && <span className="settings-pill warn">采样已过期</span>}
            </div>
          </div>

          <div className="uv-entity-body">
            {current ? (
              <>
                <div className="uv-entity-task">
                  <button type="button" className="uv-link-title" onClick={() => onInspectRun(current)}>
                    {current.item}
                  </button>
                  <span className="uv-hint">
                    {[
                      !current.selfTest && sourceNames[current.source],
                      runMode(current),
                      elapsed != null && (current.startedAt != null ? "已运行 " : "已等待 ") + duration(data.sampledAt - elapsed),
                      instance && "本进程已完成 " + instance.completed + " 轮",
                    ].filter(Boolean).join(" · ")}
                  </span>
                </div>
                {current.message && <p className="uv-hint uv-entity-note">{current.message}</p>}
              </>
            ) : idle ? (
              <>
                <p className="uv-entity-sub">
                  {data.standby?.enabled === false ? "空闲工程" : "常驻工程"} · {platformLabel ?? "平台未知"} · 本进程已完成 {idle.completed} 轮
                  {idle.idleSince != null && " · 已空闲 " + duration(data.sampledAt - idle.idleSince)}
                </p>
                <div className="uv-hint uv-mono-ellipsis" title={idle.project}>{idle.project}</div>
              </>
            ) : (
              <p className="uv-entity-sub">{engineNote ?? (data.standby?.phase === "starting" ? "正在连接 Unity，尚未确认就绪。" : data.residentReason ?? "后台进程准备中")}</p>
            )}
            {data.residentReason && (current || idle) && <p className="uv-hint uv-entity-note">{data.residentReason}</p>}
            {engineNote && (current || idle) && <p className="uv-hint uv-entity-note">{engineNote}</p>}
          </div>

          <div className="uv-entity-foot">
            <div className="uv-inline">
              <button type="button" className="uv-metric-trigger" onClick={onOpenMetrics} data-testid="unity-open-metrics">
                <Activity size={14} aria-hidden="true" />
                <span>{memValue != null ? bytes(memValue) : "查看资源"} · 曲线与进程</span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
              {current && !current.selfTest && tasks?.open && tasks.ids.has(current.taskId) && (
                <button type="button" className="btn-ghost small" onClick={() => tasks.open?.(current.taskId)}>查看任务</button>
              )}
            </div>
            <div className="uv-controls">
              {canRelease && (
                <button
                  className="btn-ghost small"
                  type="button"
                  disabled={disabled}
                  onClick={() => confirm.request({ action: "release", runId: current?.id, pid: data.pid, startedAt: data.editorStartedAt })}
                >
                  <Unplug size={13} />{running ? "本轮后退出" : "释放内存"}
                </button>
              )}
              {running && current && (
                <button
                  className="btn-ghost small uv-cancel"
                  type="button"
                  disabled={disabled}
                  onClick={() => confirm.request({ action: "stop", runId: current.id })}
                >
                  <CircleStop size={13} />停止本轮
                </button>
              )}
            </div>
          </div>
        </article>
      </div>
    ) : data.selfTest || data.standby?.enabled ? null : (
      <div className="uv-empty-card" data-testid="unity-bg-empty">
        <SettingIconBadge icon={<Box size={17} />} tone={data.paused ? "amber" : "neutral"} size="md" />
        <strong>{data.paused ? "后台验收已暂停接单" : "暂无后台验收进程"}</strong>
        <span>{data.paused ? "当前不启动新后台实例，点击右上角「恢复接单」后将继续按需执行。" : "收到验收请求后启动。符合复用条件时保留一个后台进程，内存不足时自动释放。"}</span>
        {data.residentReason && <span className="uv-hint">{data.residentReason}</span>}
        {engineNote && <span className="uv-hint">{engineNote}</span>}
      </div>
    )}

    {confirm.choice && <ConfirmDialog
      danger={!releasing}
      title={releasing ? "退出后台 Unity 并暂停接单？" : "停止本轮后台验收？"}
      action={releasing ? (running ? "本轮后退出" : "释放内存") : "停止本轮"}
      onCancel={confirm.clear}
      onConfirm={() => confirm.submit(target => change(target.action === "release"
        ? { action: "release", expected: { runId: target.runId, pid: target.pid, startedAt: target.startedAt } }
        : target))}
    >
      <p>{releasing ? "如有正在执行的测试，将等它结束再退出。下次需要验收时请手动恢复接单。" : current?.selfTest ? "将停止自检并暂停接单。已生成的诊断资料可在自检目录查看。" :
        "将取消「" + current?.item + "」本轮验收并暂停后台接单，其他排队项会保留。"} 你的原工程不会被关闭。</p>
    </ConfirmDialog>}
  </section>;
}

function ForegroundBorrowsSection({ runs, now, onInspectRun }: {
  runs: readonly UnityConsoleRun[];
  now: number;
  onInspectRun(run: UnityConsoleRun): void;
}) {
  const tasks = useContext(UnityTasks);
  if (!runs.length) return null;
  return <SettingCard
    title="前台原工程借用"
    ariaLabel="前台原工程借用"
    extra={<span>仅借用已打开的原工程，不提供停止或释放</span>}
    testId="unity-foreground-section"
  >
    {runs.map(run => {
      const acquired = run.state === "opening";
      const elapsed = run.startedAt ?? run.queuedAt;
      const proj = projectLabel(run.project);
      return <div className="uv-list-row" key={run.id} data-testid="unity-run" data-kind="foreground">
        <div className="uv-list-row-main">
          <button type="button" className="uv-row-trigger" onClick={() => onInspectRun(run)}>
            <SettingIconBadge icon={<Layers size={15} />} tone={acquired ? "green" : "amber"} size="sm" />
            <span className="uv-row-text">
              <span className="uv-row-title">
                <strong>{proj ?? run.item}</strong>
                <span className={"settings-pill " + (acquired ? "ok" : runTone(run))}>
                  {resultName(run)}{elapsed != null && run.state !== "ready" && run.state !== "failed" ? " · " + duration(now - elapsed) : ""}
                </span>
              </span>
              <span className="uv-hint">
                {[proj ? run.item : undefined, run.project].filter(Boolean).join(" · ")}
              </span>
            </span>
          </button>
          <div className="uv-list-row-side">
            {tasks?.open && tasks.ids.has(run.taskId) && (
              <button type="button" className="btn-ghost small" onClick={() => tasks.open?.(run.taskId)}>查看任务</button>
            )}
          </div>
        </div>
      </div>;
    })}
  </SettingCard>;
}

function PendingDecisionBanner({ runs, disabled, change, onInspectRun }: {
  runs: readonly UnityConsoleRun[];
  disabled: boolean;
  change: Control;
  onInspectRun(run: UnityConsoleRun): void;
}) {
  const cancel = useRunConfirmation<UnityConsoleRun>(target => !disabled && runs.some(r => r.id === target.id));
  const names = useContext(UnityProjectNames);
  if (!runs.length) return null;
  return <>
    {runs.map(run => {
      const proj = projectLabel(run.project, names);
      return <div className="uv-decision-strip" role="region" aria-label="等待确认验收方式" key={run.id} data-testid="unity-decision-banner">
        <div className="uv-decision-lead">
          <SettingIconBadge icon={<Layers size={15} />} tone="amber" size="sm" />
          <div className="uv-decision-text">
            <button type="button" className="uv-link-title" onClick={() => onInspectRun(run)}>
              {proj ? proj + " · " : ""}{run.item}
            </button>
            <span className="uv-hint">{run.message || "前台原工程暂不可用；未选择时继续等待，默认设置不变。"}</span>
          </div>
        </div>
        <div className="uv-controls">
          <button type="button" className="btn-primary small" disabled={disabled} onClick={() => change({ action: "background", runId: run.id })}>
            本次改用后台
          </button>
          <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => cancel.request(run)}>
            取消申请
          </button>
        </div>
      </div>;
    })}
    {cancel.choice && <ConfirmDialog title="取消这次验收申请？" danger action="取消申请" onCancel={cancel.clear}
      onConfirm={() => cancel.submit(target => change({ action: "cancel", runId: target.id }))}>
      <p>仅取消「{cancel.choice.item}」这次排队，其他验收不受影响。</p>
    </ConfirmDialog>}
  </>;
}

export function UnityPanel({ link, data, version, disabled, submitting = false, change, storage, refsEnabled, reload, initialPanel = "instances" }: {
  refsEnabled?: boolean;
  reload?: () => void;
  link: HostLink;
  data: UnityConsole;
  version: string;
  disabled: boolean;
  submitting?: boolean;
  change: Control;
  storage?: UnityStorageState;
  initialPanel?: UnityPanelTab;
}) {
  const [panel, setPanel] = useState<UnityPanelTab>(initialPanel);
  const [drawer, setDrawer] = useState<DrawerState>(null);

  const foregroundRuns = useMemo(() => data.queue.filter(r => r.actual === "foreground"), [data.queue]);
  const bgQueue = useMemo(() => data.queue.filter(r => r.actual !== "foreground"), [data.queue]);
  const pendingConfirm = useMemo(() => bgQueue.filter(r => r.needsBackground && !r.canceled), [bgQueue]);

  const hasBg = !!(data.current || data.instance || data.pid || data.runnerPid || data.state === "busy" || data.state === "starting" || data.state === "idle" || data.state === "stopping");
  const activeCount = (hasBg ? 1 : 0) + foregroundRuns.length;
  const memValue = data.metrics?.privateWorkingSetBytes ?? data.memoryBytes;
  const statusLabel = data.stage || statusNames[data.state];

  const storageSummary = useMemo(() => storage?.data ? summarizeStorage(storage.data) : undefined, [storage?.data]);
  const names = useMemo(() => {
    const index = new Map<string, string>();
    for (const entry of storage?.data?.entries ?? []) {
      if (entry.kind === "project" && entry.projectName) index.set(projectPathKey(entry.path), entry.projectName);
    }
    return index;
  }, [storage?.data]);
  const storageValue = storageSummary
    ? storageSummary.totalBytes != null
      ? (storageSummary.anyPartial ? "至少 " : "") + bytes(storageSummary.totalBytes)
      : storageSummary.projects.length === 0 ? "0" : storage?.data?.scanning ? "统计中" : "用量未知"
    : storage?.loading ? "读取中" : "查看目录";
  const storageUnit = storageSummary
    ? storageSummary.projects.length > 0 ? `· ${storageSummary.projects.length} 工程` : "个工程"
    : "";
  const storageLabel = storage?.data
    ? `数据盘可用 ${bytes(storage.data.freeBytes)} · ${storage.data.legacy ? "沿用原位置" : "插件专属目录"}`
    : data.metrics?.freeDiskBytes != null
      ? `数据盘可用 ${bytes(data.metrics.freeDiskBytes)} · 本机工程与缓存`
      : "插件程序、验收树与证据目录";

  const okCount = data.history.filter(r => !r.canceled && r.state === "ready").length;
  const failCount = data.history.filter(r => !r.canceled && r.state === "failed").length;
  const cancelCount = data.history.filter(r => r.canceled).length;

  const inspectedRun = drawer?.kind === "run"
    ? [data.current, ...data.queue, ...data.history].find(r => r?.id === drawer.runId)
    : undefined;

  const bgProjectName = projectLabel(data.current?.project ?? data.instance?.project, names) ?? "后台 Unity";

  const kpis: Array<{
    id: UnityPanelTab;
    tabName: string;
    icon: ReactNode;
    tone: SettingIconTone;
    danger?: boolean;
    value: string | number;
    unit: string;
    label: string;
  }> = [
    {
      id: "instances",
      tabName: "活动实例",
      icon: <Activity size={19} />,
      tone: panel === "instances" ? "cyan-solid" : data.state === "error" ? "red" : "cyan",
      danger: data.state === "error",
      value: activeCount,
      unit: "个活动实例",
      label: hasBg
        ? ["后台 " + (memValue != null ? bytes(memValue) : statusLabel), foregroundRuns.length > 0 && "前台借用 " + foregroundRuns.length].filter(Boolean).join(" · ")
        : foregroundRuns.length > 0
          ? `暂无后台进程 · 前台借用 ${foregroundRuns.length}`
          : data.paused ? "已暂停接单 · 暂无运行中进程" : "暂无运行中的进程",
    },
    {
      id: "queue",
      tabName: "等待队列",
      icon: <Layers size={19} />,
      tone: panel === "queue" ? "cyan-solid" : "amber",
      value: bgQueue.length,
      unit: "项排队",
      label: pendingConfirm.length > 0
        ? `${pendingConfirm.length} 项待确认是否改用后台`
        : bgQueue.length > 0 ? "按序等待后台验收释放" : "当前排队为空",
    },
    {
      id: "storage",
      tabName: "工程与存储",
      icon: <HardDrive size={19} />,
      tone: panel === "storage" ? "cyan-solid" : "purple",
      value: storageValue,
      unit: storageUnit,
      label: data.relocations?.find(project => project.phase)?.phase ?? storageLabel,
    },
    {
      id: "history",
      tabName: "运行记录",
      icon: <HistoryIcon size={19} />,
      tone: panel === "history" ? "cyan-solid" : "green",
      value: data.history.length,
      unit: "条记录",
      label: data.history.length > 0
        ? `已完成 ${okCount} · 失败 ${failCount}${cancelCount > 0 ? " · 取消 " + cancelCount : ""}`
        : "还没有运行记录",
    },
  ];

  function cycleKpi(event: KeyboardEvent<HTMLDivElement>) {
    const index = kpis.findIndex(k => k.id === panel);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? kpis.length - 1
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % kpis.length
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index + kpis.length - 1) % kpis.length
      : -1;
    if (next < 0) return;
    event.preventDefault();
    setPanel(kpis[next]!.id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  return <UnityProjectNames.Provider value={names}>
    {/* 2×2 原生四宫格总控 KPI 卡（同时作为可键盘切换的 tablist） */}
    <div className="settings-kpi-grid" role="tablist" aria-label="Unity 验收总览" data-testid="unity-kpi-grid" onKeyDown={cycleKpi}>
      {kpis.map(item => {
        const selected = panel === item.id;
        return <button
          key={item.id}
          type="button"
          role="tab"
          id={"uv-tab-" + item.id}
          aria-selected={selected}
          aria-pressed={selected}
          aria-controls="uv-panel"
          aria-label={item.tabName}
          tabIndex={selected ? 0 : -1}
          className={`settings-kpi-card is-interactive${selected ? " is-selected" : ""}`}
          data-testid={"unity-kpi-" + item.id}
          onClick={() => { if (!submitting) setPanel(item.id); }}
        >
          <SettingIconBadge icon={item.icon} tone={item.tone} size="lg" />
          <span className="settings-kpi-body">
            <span className="settings-kpi-value-row">
              <span className={`settings-kpi-value${item.danger ? " is-danger" : ""}`}>{item.value}</span>
              {item.unit && <span className="settings-kpi-unit">{item.unit}</span>}
            </span>
            <span className="settings-kpi-label">{item.label}</span>
          </span>
        </button>;
      })}
    </div>

    {/* 聚焦内容区 */}
    <div className="uv-panel" id="uv-panel" role="tabpanel" aria-labelledby={"uv-tab-" + panel} data-testid={"unity-panel-" + panel}>
      {panel === "instances" && <>
        <PendingDecisionBanner
          runs={pendingConfirm}
          disabled={disabled}
          change={change}
          onInspectRun={run => setDrawer({ kind: "run", runId: run.id })}
        />
        <StandbySettings data={data} disabled={disabled || !!data.stoppingPlugin} change={change} />
        <BackgroundInstanceSection
          data={data}
          disabled={disabled}
          change={change}
          onOpenMetrics={() => setDrawer({ kind: "metrics" })}
          onInspectRun={run => setDrawer({ kind: "run", runId: run.id })}
        />
        {data.selfTest && <SelfTestResult key={data.selfTest.id} link={link} test={data.selfTest}
          disabled={disabled || !!selfTestOccupied(data)} change={change} />}
        <ForegroundBorrowsSection
          runs={foregroundRuns}
          now={data.sampledAt}
          onInspectRun={run => setDrawer({ kind: "run", runId: run.id })}
        />
        <AcceptanceModes settings={data.settings} disabled={disabled || !!data.stoppingPlugin} change={change} />
      </>}

      {panel === "queue" && <>
        {bgQueue.length > 0 ? (
          <SettingCard title="后台等待队列" ariaLabel="验收队列" extra={<span>共 {bgQueue.length} 项</span>}>
            {bgQueue.map(row => (
              <RunRow
                key={row.id}
                link={link}
                run={row}
                now={data.sampledAt}
                change={change}
                disabled={disabled}
                onInspect={run => setDrawer({ kind: "run", runId: run.id })}
              />
            ))}
          </SettingCard>
        ) : (
          <div className="uv-empty-card">
            <SettingIconBadge icon={<Layers size={17} />} tone="neutral" size="md" />
            <strong>等待队列为空</strong>
            <span>目前没有排队中的后台验收申请。</span>
          </div>
        )}
        {foregroundRuns.length > 0 && (
          <div className="uv-footnote">
            <span>另有 {foregroundRuns.length} 项前台原工程借用，不计入后台队列。</span>
            <button type="button" className="uv-text-btn" onClick={() => setPanel("instances")}>回到活动实例查看 ›</button>
          </div>
        )}
      </>}

      {panel === "storage" && <>
        <UnityStorageChoice link={link} refsEnabled={refsEnabled} reload={reload} settings={data.settings} baselines={data.baselines}
          monitor={data} storage={storage?.data} disabled={disabled || !!data.stoppingPlugin} change={change} />
        <UnityStoragePanel link={link} version={version} storage={storage} />
      </>}

      {panel === "history" && <History link={link} data={data} onInspect={run => setDrawer({ kind: "run", runId: run.id })} />}
    </div>

    {/* 右侧聚焦抽屉：资源曲线与进程树 / 单次运行详情 */}
    {drawer?.kind === "metrics" && (
      <UnityDrawer
        title={`${bgProjectName} · 资源与进程`}
        subtitle={[
          data.editorVersion && "Unity " + data.editorVersion,
          data.pid && "Editor PID " + data.pid,
          data.runnerPid && "运行器 PID " + data.runnerPid,
        ].filter(Boolean).join(" · ") || "后台进程实时采样"}
        onClose={() => setDrawer(null)}
      >
        <Metrics data={data} embedded />
      </UnityDrawer>
    )}

    {drawer?.kind === "run" && inspectedRun && (
      <UnityRunModal
        key={inspectedRun.id}
        run={inspectedRun}
        link={link}
        onClose={() => setDrawer(null)}
      />
    )}
  </UnityProjectNames.Provider>;
}

export default function UnityPage({ link, version, tasks, onOpenTask, refsEnabled }: {
  refsEnabled?: boolean;
  link: HostLink;
  version: string;
  tasks: readonly Task[];
  onOpenTask?(id: string): void;
}) {
  const { detail, busy, reload, control, error, controlError } = useUnityConsole(link, true);
  const relocating = detail?.relocations?.some(project => project.phase);
  const storage = useUnityStorage(link, !!detail, JSON.stringify([detail?.current?.project ?? detail?.instance?.project,
    detail?.relocations?.map(project => [project.key, project.backupKey])]));
  const navigation = useMemo(() => ({ ids: new Set(tasks.filter(task => !task.archivedAt && !task.remote).map(task => task.id)), open: onOpenTask }), [tasks, onOpenTask]);
  const issue = error || controlError;
  const warning = issue !== "Failed to fetch" ? issue : error
    ? detail ? "暂时无法读取后台状态。以下是上次记录，连接恢复后请重新确认操作。" : "暂时无法读取后台状态，请稍后刷新。"
    : "未收到操作回执，请核对最新状态后再操作。";

  return <div className="uv" data-testid="unity-console">
    <SettingsPageActions>
      {detail && <span className="uv-updated">{error ? "状态已过期" : time(detail.sampledAt) + " 更新"}</span>}
      {detail?.stoppingPlugin && <span className="settings-pill warn" role="status">正在停用 · 已保留排队申请</span>}
      {detail && !detail.stoppingPlugin && (
        <button
          type="button"
          className={detail.paused ? "btn-primary small uv-head-btn" : "btn-ghost small uv-head-btn"}
          disabled={busy || !!error || relocating}
          title={detail.paused ? "允许新的后台验收开始" : "等待本轮完成，保留进程"}
          onClick={() => control({ action: detail.paused ? "resume" : "pause" })}
        >
          {detail.paused ? <Play size={13} /> : <Pause size={13} />}
          {detail.paused ? "恢复接单" : "暂停接单"}
        </button>
      )}
      <button
        type="button"
        className="btn-ghost small uv-head-btn"
        disabled={busy}
        onClick={reload}
        title="刷新验收状态"
        aria-label="刷新验收状态"
      >
        <RefreshCw size={14} />刷新状态
      </button>
    </SettingsPageActions>
    {warning && <div className="uv-alert" role="alert"><CircleAlert size={16} />{warning}</div>}
    {detail ? (
      <UnityTasks.Provider value={navigation}>
      <UnityPanel link={link} refsEnabled={refsEnabled} reload={reload} data={detail} version={version} change={control} disabled={busy || !!error || !!relocating} submitting={busy} storage={storage}
        initialPanel={detail.state === "off" && detail.history.length && !detail.selfTest && !detail.standby?.enabled ? "history" : "instances"} />
      </UnityTasks.Provider>
    ) : !error && <span className="settings-hint" role="status">正在读取后台状态…</span>}
  </div>;
}
