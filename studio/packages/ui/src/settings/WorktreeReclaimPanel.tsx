import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_WORKTREE_CLEANUP_SETTINGS,
  DEFAULT_WORKTREE_SETTINGS,
  PLANE_WORKTREE_RETENTION_DAYS,
  isCommon,
  type Id,
  type PlaneWorktreeRetentionDays,
  type StudioWorktreeEntry,
  type WorktreeCleanupResult,
  type WorktreeDirtyPolicy,
  type WorktreeProjectCleanupMode,
  type WorktreeProjectOverride,
  type WorktreeSettings,
  type Workspace,
} from "@amo-studio/protocol";
import { Play, ShieldCheck, Sparkles } from "lucide-react";
import { call, type HostLink } from "../host/client.js";
import { SettingSwitch } from "./SettingField.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ReclaimPresetKey = "safe" | "balanced" | "aggressive" | "custom";

function cloneSettings(input?: WorktreeSettings): WorktreeSettings {
  const base = input ?? DEFAULT_WORKTREE_SETTINGS;
  const projects: Record<Id, WorktreeProjectOverride> = {};
  for (const [id, ov] of Object.entries(base.projects ?? {})) projects[id] = { ...ov };
  return {
    location: base.location ?? "",
    startFromRemote: base.startFromRemote ?? true,
    submodules: base.submodules ?? "none",
    branchNaming: base.branchNaming ?? "prefix",
    branchPrefix: base.branchPrefix ?? "amo",
    cleanup: { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS, ...(base.cleanup ?? {}) },
    projects,
  };
}

function detectPreset(settings: WorktreeSettings, retentionDays?: PlaneWorktreeRetentionDays | null): ReclaimPresetKey {
  const c = settings.cleanup;
  if (!c.deleteOnSessionDelete && c.deleteMerged && !c.deleteInactive && !c.deleteCompleted && c.deleteUnchanged && c.keepDirty === "any" && (retentionDays === 14 || retentionDays === undefined)) {
    return "safe";
  }
  if (c.deleteOnSessionDelete && c.deleteMerged && c.deleteInactive && c.inactiveDays === 14 && c.deleteCompleted && c.completedDays === 3 && c.deleteUnchanged && c.keepDirty === "uncommitted" && (retentionDays === 7 || retentionDays === undefined)) {
    return "balanced";
  }
  if (c.deleteOnSessionDelete && c.deleteMerged && c.deleteInactive && c.inactiveDays === 7 && c.deleteCompleted && c.completedDays === 1 && c.deleteUnchanged && c.keepDirty === "tracked" && (retentionDays === 3 || retentionDays === undefined)) {
    return "aggressive";
  }
  return "custom";
}

function DayStepper({ value, min, max = 365, disabled, label, onChange }: {
  value: number; min: number; max?: number; disabled?: boolean; label: string; onChange(next: number): void;
}) {
  return (
    <span className="worktree-stepper" role="group" aria-label={label}>
      <button type="button" className="worktree-stepper-btn" disabled={disabled || value <= min}
        aria-label={`减少${label}`} onClick={() => onChange(Math.max(min, value - 1))}>−</button>
      <span className="worktree-stepper-val">{value} 天</span>
      <button type="button" className="worktree-stepper-btn" disabled={disabled || value >= max}
        aria-label={`增加${label}`} onClick={() => onChange(Math.min(max, value + 1))}>+</button>
    </span>
  );
}

function evaluateDryRun(
  entry: StudioWorktreeEntry,
  settings: WorktreeSettings,
  retentionDays: PlaneWorktreeRetentionDays | null | undefined,
  nowMs: number,
): { hit: boolean; reason: string } {
  if (entry.kind === "unity") return { hit: false, reason: "共享 Unity 验收树永久保留" };
  const override = settings.projects[entry.workspaceId]?.autoCleanup ?? "inherit";
  if (override === "disabled") return { hit: false, reason: "该 Git 地址组已关闭自动回收" };
  if (entry.removal) return { hit: false, reason: "正在执行删除任务" };
  if (entry.state === "using") return { hit: false, reason: "正在使用中" };
  if (entry.state === "blocked") return { hit: false, reason: "当前状态暂不可删" };
  if (entry.state === "unmerged") return { hit: false, reason: "存在未合并提交" };
  if (entry.state === "dirty") {
    if (settings.cleanup.keepDirty === "any") return { hit: false, reason: "受「严格保护」本地文件护栏保护" };
    if (settings.cleanup.keepDirty === "uncommitted") return { hit: false, reason: "受「标准保护」未提交改动护栏保护" };
    return { hit: false, reason: "存在本地改动（宽松模式将在清理时校验）" };
  }

  const c = settings.cleanup;
  const releasedMs = entry.releasedAt ? Date.parse(entry.releasedAt) : NaN;
  const idleDays = Number.isFinite(releasedMs) ? Math.max(0, Math.floor((nowMs - releasedMs) / DAY_MS)) : 0;

  if (entry.kind === "plane" && retentionDays !== null && retentionDays !== undefined && entry.reclaimAt) {
    if (Date.parse(entry.reclaimAt) <= nowMs) return { hit: true, reason: `工单已达 ${retentionDays} 天自动回收期` };
    return { hit: false, reason: `预计 ${entry.reclaimAt.slice(0, 10)} 回收` };
  }
  if (c.deleteMerged && entry.state === "ready") return { hit: true, reason: "提交已合入默认分支且可安全清理" };
  if (c.deleteCompleted && entry.releasedAt && idleDays >= c.completedDays) return { hit: true, reason: `已释放 ${idleDays} 天（≥${c.completedDays} 天）` };
  if (c.deleteInactive && entry.releasedAt && idleDays >= c.inactiveDays) return { hit: true, reason: `不活跃 ${idleDays} 天（≥${c.inactiveDays} 天）` };
  if (c.deleteUnchanged && entry.state === "ready") return { hit: true, reason: "无新增改动且已释放" };
  return { hit: false, reason: "未达到自动回收阈值" };
}

export function WorktreeReclaimPanel({
  link,
  value,
  workspaces,
  entries,
  retentionDays,
  frameDays,
  onCleaned,
}: {
  link: HostLink;
  value?: WorktreeSettings;
  workspaces: Workspace[];
  entries: StudioWorktreeEntry[];
  retentionDays?: PlaneWorktreeRetentionDays | null;
  frameDays?: PlaneWorktreeRetentionDays | null;
  onCleaned?: () => void;
}) {
  const [draft, setDraft] = useState<WorktreeSettings>(() => cloneSettings(value));
  const [planeDays, setPlaneDays] = useState<PlaneWorktreeRetentionDays | null | undefined>(retentionDays);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    setDraft(cloneSettings(value));
  }, [value]);

  useEffect(() => {
    setPlaneDays(retentionDays);
  }, [retentionDays]);

  const gitGroups = useMemo(() => {
    const byWs = new Map<Id, { id: Id; name: string; localPath: string; remoteUrl: string | null; count: number }>();
    for (const w of workspaces) {
      if (isCommon(w) || w.archivedAt) continue;
      byWs.set(w.id, { id: w.id, name: w.name, localPath: w.path, remoteUrl: null, count: 0 });
    }
    for (const entry of entries) {
      const existing = byWs.get(entry.workspaceId);
      if (existing) {
        existing.count++;
        if (entry.repoPath) existing.localPath = entry.repoPath;
        if (entry.remoteUrl && !existing.remoteUrl) existing.remoteUrl = entry.remoteUrl;
      } else {
        byWs.set(entry.workspaceId, {
          id: entry.workspaceId,
          name: entry.workspace,
          localPath: entry.repoPath ?? "",
          remoteUrl: entry.remoteUrl ?? null,
          count: 1,
        });
      }
    }
    return [...byWs.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [workspaces, entries]);

  const activePreset = detectPreset(draft, planeDays);
  const nowMs = Date.now();
  const preview = useMemo(() => {
    const evaluated = entries.map((entry) => ({ entry, result: evaluateDryRun(entry, draft, planeDays, nowMs) }));
    return {
      willRemove: evaluated.filter((item) => item.result.hit),
      willKeep: evaluated.filter((item) => !item.result.hit),
    };
  }, [entries, draft, planeDays, nowMs]);

  async function saveFrameDays(days: PlaneWorktreeRetentionDays | null) {
    setSaving(true);
    try {
      await call(link, "PUT /api/settings", {}, { unityFrameRetentionDays: days });
      setStatus({ text: days === null ? "成功验收的逐帧截图将永久保留" : `成功验收的逐帧截图保留 ${days} 天` });
    } catch (error) { setStatus({ text: errorText(error), error: true }); }
    finally { setSaving(false); }
  }

  async function saveSettings(next: WorktreeSettings, nextPlaneDays?: PlaneWorktreeRetentionDays | null, okText?: string) {
    setDraft(next);
    if (nextPlaneDays !== undefined) setPlaneDays(nextPlaneDays);
    setSaving(true);
    setStatus(undefined);
    try {
      const patch: { worktrees: WorktreeSettings; planeWorktreeRetentionDays?: PlaneWorktreeRetentionDays | null } = { worktrees: next };
      if (nextPlaneDays !== undefined && retentionDays !== undefined) patch.planeWorktreeRetentionDays = nextPlaneDays;
      const updated = await call(link, "PUT /api/settings", {}, patch);
      if (updated.worktrees) setDraft(cloneSettings(updated.worktrees));
      if (okText) setStatus({ text: okText });
      onCleaned?.();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
      setDraft(cloneSettings(value));
      setPlaneDays(retentionDays);
    } finally {
      setSaving(false);
    }
  }

  function applyPreset(key: Exclude<ReclaimPresetKey, "custom">) {
    const next = cloneSettings(draft);
    let nextPlane: PlaneWorktreeRetentionDays | null | undefined = planeDays;
    if (key === "safe") {
      next.cleanup = { deleteOnSessionDelete: false, deleteMerged: true, deleteInactive: false, inactiveDays: 30, deleteCompleted: false, completedDays: 7, deleteUnchanged: true, keepDirty: "any" };
      if (retentionDays !== undefined) nextPlane = 14;
    } else if (key === "balanced") {
      next.cleanup = { deleteOnSessionDelete: true, deleteMerged: true, deleteInactive: true, inactiveDays: 14, deleteCompleted: true, completedDays: 3, deleteUnchanged: true, keepDirty: "uncommitted" };
      if (retentionDays !== undefined) nextPlane = 7;
    } else {
      next.cleanup = { deleteOnSessionDelete: true, deleteMerged: true, deleteInactive: true, inactiveDays: 7, deleteCompleted: true, completedDays: 1, deleteUnchanged: true, keepDirty: "tracked" };
      if (retentionDays !== undefined) nextPlane = 3;
    }
    const label = key === "safe" ? "保守模式" : key === "balanced" ? "平衡模式" : "激进省空间";
    void saveSettings(next, nextPlane, `已切换为「${label}」回收策略`);
  }

  function updateProjectCleanup(workspaceId: Id, mode: WorktreeProjectCleanupMode) {
    const next = cloneSettings(draft);
    const current = { ...(next.projects[workspaceId] ?? {}) };
    if (mode === "inherit") delete current.autoCleanup;
    else current.autoCleanup = mode;
    if (Object.keys(current).length) next.projects[workspaceId] = current;
    else delete next.projects[workspaceId];
    void saveSettings(next, undefined, "已更新 Git 地址组回收策略");
  }

  async function runCleanupNow() {
    setCleaning(true);
    setStatus(undefined);
    try {
      const result: WorktreeCleanupResult = await call(link, "POST /api/worktrees/cleanup");
      const parts = [`已检查 ${result.checked} 棵`, `回收 ${result.removed.length} 棵`];
      if (result.skipped) parts.push(`保留 ${result.skipped} 棵`);
      if (result.errors.length) parts.push(`失败 ${result.errors.length} 棵`);
      setStatus({ text: `回收完成：${parts.join("，")}。`, error: result.errors.length > 0 });
      onCleaned?.();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    } finally {
      setCleaning(false);
    }
  }

  const c = draft.cleanup;

  return (
    <div className="worktree-reclaim-panel" data-testid="worktree-reclaim-panel">
      <div className="worktree-preset-grid" role="group" aria-label="回收策略预设">
        <button type="button" className="worktree-preset-card" aria-pressed={activePreset === "safe"} disabled={saving} onClick={() => applyPreset("safe")}>
          <div className="worktree-preset-head">
            <strong>保守模式</strong>
            <span className="worktree-preset-tag">零误删</span>
          </div>
          <p className="worktree-preset-desc">仅清理已合并或无改动树，严格保留任何本地文件（含 .env）。</p>
        </button>
        <button type="button" className="worktree-preset-card" aria-pressed={activePreset === "balanced"} disabled={saving} onClick={() => applyPreset("balanced")}>
          <div className="worktree-preset-head">
            <strong>平衡模式</strong>
            <span className="worktree-status" data-state="ready">推荐</span>
          </div>
          <p className="worktree-preset-desc">已搞定 3 天 / 不活跃 14 天{retentionDays !== undefined && " / 工单归档 7 天"}后回收，保护未提交改动。</p>
        </button>
        <button type="button" className="worktree-preset-card" aria-pressed={activePreset === "aggressive"} disabled={saving} onClick={() => applyPreset("aggressive")}>
          <div className="worktree-preset-head">
            <strong>激进省空间</strong>
            {frameDays !== undefined && <span className="worktree-preset-tag">适合 Unity</span>}
          </div>
          <p className="worktree-preset-desc">已搞定 1 天 / 不活跃 7 天{retentionDays !== undefined && " / 工单 3 天"}回收，仅保护已跟踪文件的修改。</p>
        </button>
      </div>

      {status && <p className={status.error ? "form-error" : "settings-hint"} role={status.error ? "alert" : "status"}>{status.text}</p>}

      <div className="worktree-reclaim-layout">
        <div className="worktree-reclaim-main">
          <div className="worktree-reclaim-card">
            <div className="worktree-reclaim-card-head">
              <strong>1. 自动回收触发条件</strong>
              <span className="worktree-muted">满足任意一条且通过安全护栏即自动回收</span>
            </div>

            <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">删除会话时同步回收</div>
                <div className="worktree-muted">删除活跃或已归档会话时，移除不再占用的工作树目录。</div>
              </div>
              <div className="worktree-rule-ctrl">
                <SettingSwitch id="reclaim-session-delete" checked={c.deleteOnSessionDelete} disabled={saving}
                  onChange={(checked) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, deleteOnSessionDelete: checked } })} />
              </div>
            </div>

            <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">已合入默认分支的工作树</div>
                <div className="worktree-muted">提交已被默认分支或其它本地/远端分支包含时自动清理。</div>
              </div>
              <div className="worktree-rule-ctrl">
                <SettingSwitch id="reclaim-merged" checked={c.deleteMerged} disabled={saving}
                  onChange={(checked) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, deleteMerged: checked } })} />
              </div>
            </div>

            <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">任务已搞定 / 归档后回收</div>
                <div className="worktree-muted">保留分支和会话历史，设为 0 天则在下次清理时立即移除。</div>
              </div>
              <div className="worktree-rule-ctrl">
                {c.deleteCompleted ? (
                  <DayStepper label="已搞定保留天数" value={c.completedDays} min={0} disabled={saving}
                    onChange={(days) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, completedDays: days } })} />
                ) : <span className="worktree-muted">关闭</span>}
                <SettingSwitch id="reclaim-completed" checked={c.deleteCompleted} disabled={saving}
                  onChange={(checked) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, deleteCompleted: checked } })} />
              </div>
            </div>

            <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">长期不活跃工作树回收</div>
                <div className="worktree-muted">会话闲置达到设定天数后自动释放目录空间。</div>
              </div>
              <div className="worktree-rule-ctrl">
                {c.deleteInactive ? (
                  <DayStepper label="不活跃天数" value={c.inactiveDays} min={1} disabled={saving}
                    onChange={(days) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, inactiveDays: days } })} />
                ) : <span className="worktree-muted">关闭</span>}
                <SettingSwitch id="reclaim-inactive" checked={c.deleteInactive} disabled={saving}
                  onChange={(checked) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, deleteInactive: checked } })} />
              </div>
            </div>

            {frameDays !== undefined && <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">Unity 验收通过后的逐帧截图</div>
                <div className="worktree-muted">保留验收图片和报告。失败验收文件保留 7 天{retentionDays !== undefined && "，在办工单暂不清理"}。</div>
              </div>
              <div className="worktree-rule-ctrl">
                <select className="field" aria-label="成功验收截图保留时间" value={frameDays ?? ""} disabled={saving}
                  onChange={e => void saveFrameDays(PLANE_WORKTREE_RETENTION_DAYS.find(d => String(d) === e.target.value) ?? null)}>
                  <option value="">永久保留</option>
                  {PLANE_WORKTREE_RETENTION_DAYS.map(d => <option key={d} value={d}>保留 {d} 天</option>)}
                </select>
              </div>
            </div>}

            {retentionDays !== undefined && (
              <div className="worktree-rule-row">
                <div>
                  <div className="worktree-rule-label">猩球工单执行树归档后回收</div>
                  <div className="worktree-muted">适用于已接入本地分支、专题已归档的工单共享执行树。</div>
                </div>
                <div className="worktree-rule-ctrl">
                  <select className="field" aria-label="工单归档后多久回收" value={planeDays ?? ""} disabled={saving}
                    onChange={(event) => {
                      const nextDays = PLANE_WORKTREE_RETENTION_DAYS.find((d) => String(d) === event.target.value) ?? null;
                      void saveSettings(cloneSettings(draft), nextDays, nextDays === null ? "已关闭工单自动回收" : `工单归档后 ${nextDays} 天自动回收`);
                    }}>
                    <option value="">关闭自动回收</option>
                    {PLANE_WORKTREE_RETENTION_DAYS.map((days) => <option key={days} value={days}>归档后 {days} 天</option>)}
                  </select>
                </div>
              </div>
            )}

            <div className="worktree-rule-row">
              <div>
                <div className="worktree-rule-label">无新增改动的工作树</div>
                <div className="worktree-muted">相对默认分支没有任何新增提交的工作树可直接回收。</div>
              </div>
              <div className="worktree-rule-ctrl">
                <SettingSwitch id="reclaim-unchanged" checked={c.deleteUnchanged} disabled={saving}
                  onChange={(checked) => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, deleteUnchanged: checked } })} />
              </div>
            </div>
          </div>

          <div className="worktree-reclaim-card">
            <div className="worktree-reclaim-card-head">
              <strong>2. 本地改动安全护栏</strong>
              <span className="worktree-muted">决定哪些本地改动会阻止自动回收</span>
            </div>
            <div className="worktree-guard-grid" role="radiogroup" aria-label="本地改动保护级别">
              {([
                ["any", "严格保护（任何本地文件）", "保留未提交改动、未跟踪文件及被 .gitignore 忽略的本地文件（如 .env）。"],
                ["uncommitted", "标准保护（未提交的改动）", "保留改动和未跟踪文件；允许清理构建缓存与被忽略文件。"],
                ["tracked", "宽松保护（仅已跟踪文件）", "仅保护已跟踪文件的本地修改；未跟踪与忽略文件可随树清理。"],
              ] as const).map(([policy, title, desc]) => (
                <button
                  key={policy}
                  type="button"
                  role="radio"
                  aria-checked={c.keepDirty === policy}
                  className="worktree-guard-opt"
                  disabled={saving}
                  onClick={() => void saveSettings({ ...cloneSettings(draft), cleanup: { ...c, keepDirty: policy as WorktreeDirtyPolicy } })}
                >
                  <div className="worktree-guard-title">{title}</div>
                  <div className="worktree-guard-desc">{desc}</div>
                </button>
              ))}
            </div>
          </div>

          {gitGroups.length > 0 && (
            <div className="worktree-reclaim-card">
              <div className="worktree-reclaim-card-head">
                <strong>3. 按 Git 地址组单独覆盖回收策略</strong>
                <span className="worktree-muted">可为特定大仓{frameDays !== undefined && "（如 Unity）"}单独开启或关闭自动回收</span>
              </div>
              {gitGroups.map((group) => {
                const mode: WorktreeProjectCleanupMode = draft.projects[group.id]?.autoCleanup ?? "inherit";
                return (
                  <div key={group.id} className="worktree-rule-row">
                    <div className="worktree-rule-group-info">
                      <div className="worktree-rule-label">
                        {group.name}
                        <span className="worktree-count-badge">{group.count} 棵</span>
                      </div>
                      <div className="worktree-muted worktree-mono-truncate" title={group.localPath}>
                        {group.localPath}{group.remoteUrl ? ` · ${group.remoteUrl}` : ""}
                      </div>
                    </div>
                    <div className="worktree-rule-ctrl">
                      <select
                        className="field"
                        aria-label={`${group.name} 自动回收策略`}
                        value={mode}
                        disabled={saving}
                        onChange={(event) => updateProjectCleanup(group.id, event.target.value as WorktreeProjectCleanupMode)}
                      >
                        <option value="inherit">继承全局规则</option>
                        <option value="enabled">强制开启回收</option>
                        <option value="disabled">关闭自动回收</option>
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <aside className="worktree-preview-panel" aria-label="实时回收预演">
          <div className="worktree-preview-head">
            <span className="worktree-preview-title">
              <Sparkles size={14} aria-hidden="true" />
              <strong>实时回收预演</strong>
            </span>
            <span className="worktree-status" data-state="ready">所见即所得</span>
          </div>
          <p className="worktree-muted" style={{ margin: 0 }}>
            根据当前规则与已扫描的 {entries.length} 棵工作树实时估算本次回收范围：
          </p>
          <div className="worktree-preview-stats">
            <div className="worktree-preview-stat">
              <span className="worktree-muted">预计可回收</span>
              <strong className="worktree-preview-num" data-tone="ok">{preview.willRemove.length} 棵</strong>
            </div>
            <div className="worktree-preview-stat">
              <span className="worktree-muted">受保护保留</span>
              <strong className="worktree-preview-num" data-tone="warn">{preview.willKeep.length} 棵</strong>
            </div>
          </div>
          <div className="worktree-preview-list">
            {preview.willRemove.length > 0 ? preview.willRemove.map(({ entry, result }) => (
              <div key={entry.id} className="worktree-preview-item">
                <div className="worktree-preview-item-name" title={entry.name}>{entry.name}</div>
                <div className="worktree-muted">{entry.workspace} · {result.reason}</div>
              </div>
            )) : (
              <div className="worktree-preview-empty">
                <ShieldCheck size={18} aria-hidden="true" />
                <span>当前规则下没有可立即自动回收的工作树</span>
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn-primary worktree-reclaim-run-btn"
            disabled={saving || cleaning}
            onClick={() => void runCleanupNow()}
          >
            <Play size={13} aria-hidden="true" />
            {cleaning ? "正在执行回收…" : `立即按当前规则回收（预计 ${preview.willRemove.length} 棵）`}
          </button>
          <p className="worktree-muted" style={{ margin: 0, textAlign: "center", fontSize: 11 }}>
            自动回收始终跳过正在使用的工作树，并保留 Git 分支与会话历史。
          </p>
        </aside>
      </div>
    </div>
  );
}
