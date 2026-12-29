import { ArrowRightLeft, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { UnityConsole, UnityControl, UnityRelocation, UnityStorage } from "@amo-studio/protocol";
import { ConfirmDialog } from "../../lib/ConfirmDialog.js";
import { SettingCard } from "../SettingField.js";
import { bytes, duration, percent as usage, rate, time } from "./format.js";
import { useRunConfirmation } from "./UnityRuns.js";

type Choice = { project: UnityRelocation; action: "relocate" | "remove-backup" };

// A running migration may belong to a Host started before the UI was reloaded.
const previousStages = new Map([
  ["正在释放后台 Editor", 0], ["正在核对工作树并准备 Library", 5], ["正在用 Unity 验证目标工程", 70],
  ["正在复核原工程和目标工程", 95], ["正在核对并清理备份工作树", 50],
]);

type Monitor = Pick<UnityConsole, "pid" | "editorStartedAt" | "sampledAt" | "metrics">;
const since = (now: number, then: number) => duration(Math.max(0, now - then));

function MoveProgress({ project, monitor }: { project: UnityRelocation; monitor: Monitor }) {
  const { phase, progress } = project;
  const [tick, setTick] = useState(Date.now);
  useEffect(() => {
    if (!phase) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [!!phase]);
  const now = progress?.finishedAt ?? Math.max(tick, monitor.sampledAt);
  const percent = phase ? progress?.percent ?? previousStages.get(phase) : progress?.percent;
  const steps = progress?.steps ?? [];
  const editor = progress?.editor;
  const validating = !!phase && percent != null && percent >= 70 && percent < 95;
  const pid = validating && monitor.pid && (!editor || editor.pid === monitor.pid) ? monitor.pid : undefined;
  const elapsedFrom = progress?.phaseStartedAt ?? (pid ? monitor.editorStartedAt : undefined);
  const late = now - monitor.sampledAt > 10_000;
  const sample = monitor.metrics;
  const live = pid && !late && sample && !sample.stale && now - sample.sampledAt < 10_000 &&
    sample.processes.some(p => p.role === "editor" && p.pid === pid) ? sample : undefined;
  const packages = live?.processes.find(p => p.role === "packages");
  const waiting = validating && editor && percent! < 92;
  const quiet = editor?.logUpdatedAt && now - editor.logUpdatedAt >= 30_000;
  const copying = progress?.copiedBytes != null && progress.totalBytes != null;
  const caption = phase ?? (project.failed ? "操作未完成" : "操作完成");
  return <div className="uv-move-progress">
    {!project.failed && <><div className="uv-move-caption">
      <span role="status">{caption}</span>
      {percent != null && <strong>{percent}%</strong>}
    </div>
    <div className="uv-move-track" role="progressbar" aria-label={project.name + " · 工程操作进度"}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={percent == null ? caption : caption + "，" + percent + "%"}>
      <span style={{ width: percent == null ? "100%" : percent + "%" }} />
    </div></>}
    {phase && <div className="uv-move-caption uv-hint">
      <span>{copying ? "已复制 " + bytes(progress.copiedBytes) + " / " + bytes(progress.totalBytes) : "总进度按阶段估算"}</span>
      {elapsedFrom != null && <span>{progress?.phaseStartedAt ? "本阶段已用 " : "Editor 已运行 "}{since(now, elapsedFrom)}</span>}
    </div>}
    {phase && <div className="uv-move-live">
      <div className="uv-move-caption">
        <span className={late ? "uv-drive-warning" : "uv-move-heartbeat"}>{late ? "后台状态未更新 · " + since(now, monitor.sampledAt) : "后台响应 " + time(monitor.sampledAt)}</span>
        {waiting && <span>{now < editor.deadlineAt ? "就绪检查剩余 " + since(editor.deadlineAt, now) : "已到就绪检查时限，等待结果"}</span>}
      </div>
      {pid && <div className="uv-move-counters">
        <span>Unity PID {pid}</span>
        {live ? <>
          <span>CPU {usage(live.cpuPercent)}</span>
          <span>内存 {bytes(live.privateWorkingSetBytes)}</span>
          <span>读 {rate(live.readBytesPerSecond)}</span>
          <span>写 {rate(live.writeBytesPerSecond)}</span>
        </> : <span>暂无最新资源采样</span>}
      </div>}
      {packages && <div className="uv-move-counters">
        <span>包管理器 PID {packages.pid}</span><span>读 {rate(packages.readBytesPerSecond)}</span><span>写 {rate(packages.writeBytesPerSecond)}</span>
      </div>}
      {validating && editor?.activity && <div className="uv-move-caption">
        <span>最近事件 · {editor.activityAt && time(editor.activityAt)} {editor.activity}</span>
        {!!editor.imports && <span>已发起 {editor.imports} 次导入</span>}
      </div>}
      {waiting && quiet && <div className="uv-move-quiet">Unity 日志已有 {since(now, editor.logUpdatedAt!)} 未更新。{packages?.writeBytesPerSecond ? "包管理器仍有写入。" : "正在等待下一条验证记录。"}</div>}
    </div>}
    {!!steps.length && <details className="uv-move-steps">
      <summary>步骤耗时 · {phase ? "已用" : "共用"} {since(now, steps[0]!.startedAt)}</summary>
      {steps.map((step, i) => <div className="uv-move-caption" key={step.label}>
        <span>{time(step.startedAt)}　{step.label}</span>
        <span>{since(steps[i + 1]?.startedAt ?? now, step.startedAt)}</span>
      </div>)}
    </details>}
  </div>;
}

function directory(path: string) {
  const split = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1;
  return <dd>{path.slice(0, split)}<wbr />{path.slice(split)}</dd>;
}

function Paths({ project, showTarget = true }: { project: UnityRelocation; showTarget?: boolean }) {
  return <dl className="uv-move-paths">
    <dt>当前目录</dt>{directory(project.current)}
    {showTarget && project.target && <><dt>{project.target === project.backup ? "目标（备份）" : "目标目录"}</dt>{directory(project.target)}</>}
    {project.backup && (!showTarget || project.backup !== project.target) && <><dt>原工程备份</dt>{directory(project.backup)}</>}
  </dl>;
}

export function UnityRelocations({ projects, monitor, storage, synced, disabled, change }: {
  projects: UnityRelocation[];
  monitor: Monitor;
  storage?: UnityStorage;
  synced: boolean;
  disabled: boolean;
  change(command: UnityControl): void;
}) {
  // The confirmation describes a specific pair of directories. Never retarget an open dialog after polling.
  const confirm = useRunConfirmation<Choice>(({ project, action }) => synced && !disabled && projects.some(row =>
    row.key === project.key && row.revision === project.revision && !row.blocked && !row.phase &&
    row.source === project.source && row.current === project.current && row.target === project.target && row.volume === project.volume &&
    row.backup === project.backup && row.backupKey === project.backupKey &&
    (action === "relocate" ? !!row.target : !!row.backup && !!row.backupKey)));
  const selected = confirm.choice?.project;
  const cleanup = confirm.choice?.action === "remove-backup";
  return <SettingCard title="已有验收工程" testId="unity-relocations">
    {projects.map(project => {
      const { key, name, current, target, volume, phase, blocked, backup, backupKey } = project;
      const sizes = storage?.entries.filter(entry => entry.projectKey === key && (entry.kind === "project" || entry.kind === "library") && entry.bytes != null);
      const unavailable = disabled || !!blocked || !!phase;
      const hasActions = synced && !!(target || backup && backupKey);
      return <div className="uv-move" key={key} data-testid="unity-relocation">
        <div className="uv-file-head">
          <strong title={project.source}>{name}</strong>
          {/^[A-Z]:/i.test(current) && <span className="settings-pill brand">{current[0]} 盘</span>}
          {sizes?.map(entry => <span className="uv-file-size" key={entry.kind}>
            {entry.kind === "project" ? "工程" : "Library"} {entry.partial && "至少 "}{bytes(entry.bytes)}
          </span>)}
        </div>
        <Paths project={project} showTarget={synced} />
        {(phase || synced && project.progress?.finishedAt || synced && project.progress?.percent === 100) && <MoveProgress project={project} monitor={monitor} />}
        {synced && project.message && (hasActions || project.failed) && <div role={project.failed ? "alert" : "status"} className={"uv-hint" + (project.failed ? " uv-drive-warning" : "")}>{project.message}</div>}
        {hasActions && blocked && !phase && <div className="uv-hint uv-drive-warning">{blocked}</div>}
        {hasActions && !phase && <div className="uv-controls">
          {target && <button type="button" className="btn-primary small" disabled={unavailable}
            onClick={() => confirm.request({ project, action: "relocate" })}><ArrowRightLeft size={13} />
            {volume ? "迁移到 ReFS" : "迁回 AMO 数据目录"}
          </button>}
          {backup && backupKey && <button type="button" className="btn-ghost small uv-cancel" disabled={unavailable}
            onClick={() => confirm.request({ project, action: "remove-backup" })}><Trash2 size={13} />清理原工程备份</button>}
        </div>}
      </div>;
    })}
    {selected && <ConfirmDialog danger={cleanup} title={cleanup ? "永久删除原工程备份？" : "迁移后台验收工程？"}
      action={cleanup ? "删除备份" : "开始迁移"} onCancel={confirm.clear}
      onConfirm={() => confirm.submit(({ project, action }) => {
        const { key, revision, volume, backupKey } = project;
        if (action === "relocate") change({ action, key, revision, ...(volume && { volume }) });
        else if (backupKey) change({ action, key, revision, backupKey });
      })}>
      <strong className="uv-path">{selected.source}</strong>
      <Paths project={selected} showTarget={!cleanup} />
      <div>操作期间会暂停接单并退出后台 Unity，不会关闭你的主工程。</div>
      {cleanup ? <div>将删除原工程备份目录下的 worktree 工作树和其中的 Library，无法撤销。保留当前工程、历史验收记录和证据。</div>
        : <div>{selected.target === selected.backup && "将核对并更新目标位置的原工程备份。"}验证通过后才切换位置，保留原工作树和验收证据。失败时继续使用原位置，保留现场供核对。</div>}
    </ConfirmDialog>}
  </SettingCard>;
}
