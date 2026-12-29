import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Copy, FolderOpen, HardDrive, Layers, RefreshCw } from "lucide-react";
import type { UnityAcceptanceSettings, UnityBaselineStatus, UnityConsole, UnityControl, UnityStorage, UnityStorageEntry } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../../host/client.js";
import { revealInExplorer } from "../../lib/openin.js";
import { showToast } from "../../lib/toast.js";
import { RefsStorageCard } from "../RefsStorageCard.js";
import { SettingCard, SettingField, SettingSwitch } from "../SettingField.js";
import { bytes, dateTime, splitPath } from "./format.js";
import { message } from "./useUnityConsole.js";
import { UnityRelocations } from "./UnityRelocations.js";

const labels: Record<UnityStorageEntry["kind"], string> = {
  plugin: "验收插件", runner: "后台运行器", root: "插件数据", framework: "公共框架", editor: "Unity Editor",
  checkout: "验收工作树", project: "Unity 工程", library: "Library 缓存", evidence: "验收证据", assemblies: "程序集镜像", recovery: "中断缓存备份", baseline: "自动基准快照",
};

const countedKinds = new Set<UnityStorageEntry["kind"]>(["project", "library", "evidence", "assemblies", "recovery", "baseline"]);

export interface UnityStorageProjectSummary {
  key: string;
  name: string;
  rows: UnityStorageEntry[];
  bytes?: number;
  partial: boolean;
  sizeText: string;
}

export interface UnityStorageSummary {
  globalRows: UnityStorageEntry[];
  projects: UnityStorageProjectSummary[];
  totalBytes?: number;
  anyPartial: boolean;
}

export interface UnityStorageState {
  data?: UnityStorage;
  error?: string;
  loading: boolean;
  refresh(): void;
}

function projectTotals(rows: UnityStorageEntry[], scanning?: boolean): { bytes?: number; partial: boolean; sizeText: string } {
  const scoped = rows.filter(row => countedKinds.has(row.kind));
  const total = scoped.reduce((sum, row) => sum + (row.bytes ?? 0), 0);
  const partial = scoped.some(row => row.partial || row.bytes == null);
  if (!scoped.length || partial && total === 0) return { partial: true, sizeText: scanning ? "统计中" : "用量未知" };
  return { bytes: total, partial, sizeText: (partial ? "至少 " : "合计 ") + bytes(total) };
}

export function summarizeStorage(data: UnityStorage): UnityStorageSummary {
  const groups = new Map<string, UnityStorageEntry[]>([["", []]]);
  for (const row of data.entries) {
    const key = row.projectKey ?? "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const globalRows = groups.get("") ?? [];
  const projects: UnityStorageProjectSummary[] = [];
  for (const [key, rows] of groups) {
    if (!key || !rows.length) continue;
    const totals = projectTotals(rows, data.scanning);
    projects.push({
      key,
      name: rows.find(row => row.projectName)?.projectName ?? key,
      rows,
      ...totals,
    });
  }
  const known = projects.filter(p => p.bytes != null);
  const anyPartial = projects.some(p => p.partial || p.bytes == null);
  const total = known.reduce((sum, p) => sum + (p.bytes ?? 0), 0);
  const totalBytes = !known.length || anyPartial && total === 0 ? undefined : total;
  return { globalRows, projects, totalBytes, anyPartial };
}

export function useUnityStorage(link: HostLink, enabled = true, activeProject?: string): UnityStorageState {
  const [data, setData] = useState<UnityStorage>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    async function scan(force = false) {
      setLoading(true);
      try {
        const next = await call(link, "GET /api/unity/storage", {}, undefined, force ? { refresh: "1" } : undefined);
        if (!active) return;
        setData(next);
        setError(undefined);
        if (next.scanning) timer = setTimeout(() => void scan(false), 5000);
      } catch (err) {
        if (active) setError(message(err));
      } finally {
        if (active) setLoading(false);
      }
    }
    void scan(nonce > 0);
    return () => { active = false; clearTimeout(timer); };
  }, [link.url, link.token, enabled, activeProject, nonce]);

  const refresh = useCallback(() => setNonce(v => v + 1), []);
  return { data, error, loading, refresh };
}

function StorageRow({ link, item }: { link: HostLink; item: UnityStorageEntry }) {
  const { path, bytes: size, partial, directory, kind } = item;
  const title = labels[kind];
  const { prefix, tail } = splitPath(path);
  const error = (e: unknown) => showToast({ text: message(e), error: true });
  return <div className="uv-file">
    <div className="uv-file-info">
      <span className="uv-file-head"><strong>{title}</strong>{size != null && <span className="uv-file-size">{partial && !size ? "用量待核实" : (partial ? "至少 " : "") + bytes(size)}</span>}</span>
      <code className="uv-path" title={path}>{prefix && <span className="uv-path-prefix">{prefix}</span>}<span className="uv-path-tail">{tail}</span></code>
      {item.message && <div className="uv-hint">{item.message}</div>}
    </div>
    <div className="uv-controls">
      <button type="button" className="btn-ghost small" aria-label={"复制" + title + "路径"} title="复制路径"
        onClick={() => void copyText(path).then(() => showToast({ text: "已复制" + title + "路径" }), error)}><Copy size={14} /></button>
      <button type="button" className="btn-ghost small" aria-label={"打开" + title + "所在目录"} disabled={!directory} title={directory ? "打开所在目录" : "目录暂不可用"}
        onClick={() => { if (directory) void revealInExplorer(link, { path: directory }).catch(error); }}><FolderOpen size={14} /></button>
    </div>
  </div>;
}

export function StorageList({ link, version, data }: { link: HostLink; version: string; data: UnityStorage }) {
  const { globalRows, projects } = summarizeStorage(data);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const activeProject = projects.find(p => p.key === selectedKey) ?? projects[0];

  return <>
    <div className="uv-storage-summary">
      <span><HardDrive size={15} />数据盘可用 {bytes(data.freeBytes)}</span>
      <span>{data.legacy ? "沿用原位置" : "插件专属目录"}</span>
      <span>{data.scanning ? "正在统计占用…" : dateTime(data.checkedAt) + " 统计"}</span>
    </div>

    {projects.length > 1 && (
      <div className="uv-proj-grid" role="tablist" aria-label="切换验收工程">
        {projects.map(project => {
          const selected = activeProject?.key === project.key;
          return <button
            key={project.key}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-pressed={selected}
            className={`uv-proj-card${selected ? " is-selected" : ""}`}
            onClick={() => setSelectedKey(project.key)}
          >
            <strong title={project.key}>{project.name}</strong>
            <span>{project.sizeText}</span>
          </button>;
        })}
      </div>
    )}

    {activeProject ? (
      <SettingCard
        title={<span title={activeProject.key}>{activeProject.name} 本机目录</span>}
        ariaLabel={activeProject.key}
        extra={<span>{activeProject.sizeText} · 不含 Unity Editor 安装</span>}
      >
        {activeProject.rows.map(row => <StorageRow key={row.kind + row.path} link={link} item={row} />)}
      </SettingCard>
    ) : (
      <div className="uv-empty-card">
        <strong>暂未登记验收工程</strong>
        <span>首次后台验收后，可在这里查看工程位置、工作树与缓存占用。</span>
      </div>
    )}

    {globalRows.length > 0 && (
      <SettingCard title="程序与数据（全局共用）" ariaLabel="程序与数据" extra={<span>插件版本 {version}</span>}>
        {globalRows.map(row => <StorageRow key={row.kind + row.path} link={link} item={row} />)}
      </SettingCard>
    )}

    <div className="uv-hint">合计包含工程、缓存、程序集镜像及证据，不含 Unity 安装。{data.entries.some(row => row.kind === "baseline") && "快照按文件大小计入，共享存储块时实际占用会更小。"}停用插件会保留验收数据。</div>
  </>;
}

const baselineLabels = { waiting: "等待生成", building: "生成中", ready: "已就绪", failed: "更新失败", invalid: "已失效" };

export function BaselineRows({ rows, disabled, rebuild }: {
  rows: UnityBaselineStatus[]; disabled: boolean; rebuild: (key: string) => void;
}) {
  if (!rows.length) return <div className="settings-card-footer uv-hint" role="status">等待首次符合条件的后台验收。个人临时快照和失败记录不会用于生成基准。</div>;
  return <div className="settings-card-footer uv-baselines" aria-live="polite">{rows.map(row => (
    <div className="uv-file" key={row.key} data-testid="unity-baseline-row">
      <div className="uv-file-info">
        <div className="uv-file-head">
          <strong title={row.key}>{row.name}</strong>
          <span className={"settings-pill " + (row.phase === "ready" ? "ok" : row.phase === "failed" || row.phase === "invalid" ? "warn" : "brand")}>
            {baselineLabels[row.phase]}
          </span>
        </div>
        {row.commit && <div className="uv-hint" title={row.commit}>{row.phase !== "ready" && "上次登记 · "}Unity {row.version} · {row.commit.slice(0, 8)} · {dateTime(row.createdAt)}</div>}
        <div className="uv-hint">{row.message}</div>
      </div>
      {row.canRebuild && <button type="button" className="btn-ghost small" disabled={disabled || rows.some(other => other.phase === "building")}
        onClick={() => rebuild(row.key)}><RefreshCw size={13} />重新生成</button>}
    </div>
  ))}</div>;
}

export function UnityStorageChoice({ link, settings, baselines, disabled, change, refsEnabled, reload, monitor, storage }: {
  refsEnabled?: boolean; reload?: () => void;
  baselines?: UnityBaselineStatus[];
  monitor: UnityConsole; storage?: UnityStorage;
  link: HostLink; settings: UnityAcceptanceSettings; disabled: boolean; change: (input: UnityControl) => void;
}) {
  const { refs, revision, autoBaseline } = settings;
  // The selector and console refresh independently. Never offer an action for the previous destination.
  function content(field: ReactNode, synced: boolean, available: boolean) {
    return <>
      <SettingCard ariaLabel="后台验收存储" testId="unity-storage-choice">
        {field}
        {refs && synced && <>
          <SettingField label="自动维护基准快照" htmlFor="uv-baseline" icon={<Layers size={16} />} iconTone={autoBaseline ? "green" : "neutral"}
            hint="队列空闲、Editor 退出后，用通过验收的干净提交更新快照。重建工程或缺少 Library 时优先复用。">
            <SettingSwitch id="uv-baseline" checked={!!autoBaseline} disabled={disabled || !available && !autoBaseline}
              onChange={enabled => change({ action: "auto-baseline", enabled, revision, volume: refs.id })} />
          </SettingField>
          {autoBaseline && available && <BaselineRows rows={baselines ?? []} disabled={disabled}
            rebuild={key => change({ action: "rebuild-baseline", key, revision, volume: refs.id })} />}
        </>}
        {settings.storageError && <div className="settings-card-footer uv-drive-warning" role="alert">{settings.storageError}</div>}
      </SettingCard>
      {!!monitor.relocations?.length && <UnityRelocations projects={monitor.relocations} monitor={monitor} storage={storage} synced={synced} disabled={disabled} change={change} />}
    </>;
  }
  if (!refsEnabled) return content(<SettingField label="新建后台验收工程" icon={<HardDrive size={16} />}
    hint="启用「ReFS 虚拟磁盘」插件后，可在这里选择其他保存位置。">
    <strong>{settings.storageError ? "待核对" : "AMO 数据目录"}</strong>
  </SettingField>, !settings.storageError && !refs, false);
  return <RefsStorageCard link={link} usage="acceptance" disabled={disabled} onSaved={reload}>
    {(field, selection) => content(field, selection.settled && selection.savedId === refs?.id && !settings.storageError, selection.available)}
  </RefsStorageCard>;
}

export function UnityStoragePanel({ link, version, storage }: { link: HostLink; version: string; storage?: UnityStorageState }) {
  const local = useUnityStorage(link, !storage);
  const { data, error, loading, refresh } = storage ?? local;
  return <>
    <div className="uv-section-title">
      <h3>本机目录</h3>
      <button type="button" className="btn-ghost small" disabled={loading || (!!data?.scanning && !error)} onClick={refresh}>
        <RefreshCw size={13} />刷新占用</button>
    </div>
    {error && <div className="uv-alert" role="alert">{error}</div>}
    {data ? <StorageList data={data} link={link} version={version} />
      : !error && <div className="uv-hint" role="status">正在读取插件和工程目录…</div>}
  </>;
}
