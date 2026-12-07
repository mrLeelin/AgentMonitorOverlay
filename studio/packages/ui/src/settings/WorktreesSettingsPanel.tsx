import { useEffect, useState } from "react";
import {
  DEFAULT_WORKTREE_CLEANUP_SETTINGS,
  DEFAULT_WORKTREE_SETTINGS,
  PLANE_WORKTREE_RETENTION_DAYS,
  isCommon,
  type Id,
  type PlaneWorktreeRetentionDays,
  type WorktreeBranchNaming,
  type WorktreeCleanupResult,
  type WorktreeDirtyPolicy,
  type WorktreeProjectCleanupMode,
  type WorktreeProjectOverride,
  type WorktreeSettings,
  type WorktreeSubmoduleMode,
  type Workspace,
} from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { pickDirectory } from "../folders/FolderPicker.js";
import { SettingCard, SettingField, SettingSwitch } from "./SettingField.js";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const SUBMODULE_LABELS: Record<WorktreeSubmoduleMode, string> = {
  none: "不初始化",
  shallow: "仅顶层",
  recursive: "递归",
};

const BRANCH_NAMING_LABELS: Record<WorktreeBranchNaming, string> = {
  prefix: "固定前缀",
  bare: "无前缀（按首句命名）",
  detached: "分离 HEAD（不建分支）",
};

const DIRTY_LABELS: Record<WorktreeDirtyPolicy, string> = {
  any: "任何本地文件",
  uncommitted: "未提交的改动",
  tracked: "已编辑的跟踪文件",
};

const DIRTY_HINTS: Record<WorktreeDirtyPolicy, string> = {
  any: "保留所有本地文件，包括未提交改动、未跟踪文件和被 .gitignore 忽略的文件（如 .env）。",
  uncommitted: "保留改动和未跟踪的文件。删除已忽略的文件，包括 .env。",
  tracked: "仅保留已跟踪文件的本地修改。未跟踪和已忽略的文件可随工作树一起清理。",
};

const PROJECT_CLEANUP_LABELS: Record<WorktreeProjectCleanupMode, string> = {
  inherit: "继承",
  enabled: "开启",
  disabled: "关闭",
};

const PROJECT_CLEANUP_HINTS: Record<WorktreeProjectCleanupMode, string> = {
  inherit: "使用全局的工作树清理设置。",
  enabled: "为此项目启用全局工作树清理规则。",
  disabled: "此项目不自动清理工作树。",
};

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

export function WorktreesSettingsPanel({ link, value, workspaces, retentionDays, onCleaned }: {
  link: HostLink;
  value?: WorktreeSettings;
  workspaces: Workspace[];
  retentionDays?: PlaneWorktreeRetentionDays | null;
  onCleaned?: () => void;
}) {
  const [draft, setDraft] = useState<WorktreeSettings>(() => cloneSettings(value));
  const [scope, setScope] = useState<"" | Id>("");
  const [createAdvanced, setCreateAdvanced] = useState(false);
  const [cleanupAdvanced, setCleanupAdvanced] = useState(false);
  const [locationInput, setLocationInput] = useState(draft.location);
  const [prefixInput, setPrefixInput] = useState(draft.branchPrefix);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    const next = cloneSettings(value);
    setDraft(next);
    setLocationInput(next.location);
    setPrefixInput(scope ? (next.projects[scope]?.branchPrefix ?? next.branchPrefix) : next.branchPrefix);
  }, [value, scope]);

  const gitProjects = workspaces.filter((w) => !isCommon(w) && !w.archivedAt);
  const projectOverride = scope ? draft.projects[scope] : undefined;
  const effectiveStartFromRemote = scope ? (projectOverride?.startFromRemote ?? draft.startFromRemote) : draft.startFromRemote;
  const effectiveSubmodules = scope ? (projectOverride?.submodules ?? draft.submodules) : draft.submodules;
  const effectiveBranchNaming = scope ? (projectOverride?.branchNaming ?? draft.branchNaming) : draft.branchNaming;
  const effectiveBranchPrefix = scope ? (projectOverride?.branchPrefix ?? draft.branchPrefix) : draft.branchPrefix;
  const effectiveProjectCleanup = projectOverride?.autoCleanup ?? "inherit";
  const hasProjectOverrides = !!(projectOverride && Object.keys(projectOverride).length > 0);

  async function save(next: WorktreeSettings, okText?: string) {
    setDraft(next);
    setSaving(true);
    setStatus(undefined);
    try {
      const updated = await call(link, "PUT /api/settings", {}, { worktrees: next });
      if (updated.worktrees) setDraft(cloneSettings(updated.worktrees));
      if (okText) setStatus({ text: okText });
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
      setDraft(cloneSettings(value));
    } finally {
      setSaving(false);
    }
  }

  function patchProject(patch: Partial<WorktreeProjectOverride>) {
    if (!scope) return;
    const next = cloneSettings(draft);
    const current = { ...(next.projects[scope] ?? {}), ...patch };
    for (const [k, v] of Object.entries(current)) {
      if (v === undefined) delete current[k as keyof WorktreeProjectOverride];
    }
    if (Object.keys(current).length) next.projects[scope] = current;
    else delete next.projects[scope];
    void save(next);
  }

  function clearProjectOverrides() {
    if (!scope) return;
    const next = cloneSettings(draft);
    delete next.projects[scope];
    void save(next, "已恢复为继承全局设置");
  }

  async function pickLocation() {
    const picked = await pickDirectory(locationInput.trim() || null);
    if (!picked) return;
    setLocationInput(picked);
    const next = cloneSettings(draft);
    next.location = picked;
    await save(next, "工作树位置已保存");
  }

  function commitLocation() {
    const trimmed = locationInput.trim();
    if (trimmed === draft.location) return;
    const next = cloneSettings(draft);
    next.location = trimmed;
    void save(next, trimmed ? "工作树位置已保存" : "已恢复默认工作树位置");
  }

  function commitPrefix() {
    const trimmed = prefixInput.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (scope) {
      if (trimmed === effectiveBranchPrefix && projectOverride?.branchPrefix !== undefined) return;
      if (trimmed === draft.branchPrefix && projectOverride?.branchPrefix === undefined) return;
      patchProject({ branchPrefix: trimmed });
      return;
    }
    if (trimmed === draft.branchPrefix) return;
    const next = cloneSettings(draft);
    next.branchPrefix = trimmed;
    void save(next, "分支前缀已保存");
  }

  async function savePlaneRetention(days: PlaneWorktreeRetentionDays | null) {
    setSaving(true);
    setStatus(undefined);
    try {
      await call(link, "PUT /api/settings", {}, { planeWorktreeRetentionDays: days });
      setStatus({ text: days === null ? "已关闭 Plane 工单自动回收" : `Plane 工单归档后 ${days} 天自动回收` });
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    } finally {
      setSaving(false);
    }
  }

  async function runCleanupNow() {
    setCleaning(true);
    setStatus(undefined);
    try {
      const result: WorktreeCleanupResult = await call(link, "POST /api/worktrees/cleanup");
      const parts = [`已检查 ${result.checked} 棵`, `移除 ${result.removed.length} 棵`];
      if (result.skipped) parts.push(`保留 ${result.skipped} 棵`);
      if (result.errors.length) parts.push(`失败 ${result.errors.length} 棵`);
      setStatus({ text: `自动清理完成：${parts.join("，")}。`, error: result.errors.length > 0 });
      onCleaned?.();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    } finally {
      setCleaning(false);
    }
  }

  const overrideBadge = (active: boolean) => active ? <span className="worktree-override-badge">已覆盖</span> : undefined;
  const previewPrefix = prefixInput.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const previewBranch = previewPrefix ? `${previewPrefix}/add-search` : "add-search";

  return (
    <div className="worktree-settings" data-testid="worktree-settings-panel">
      <div className="worktree-scope-bar">
        <label className="worktree-scope-label" htmlFor="worktree-scope-select">设置应用于</label>
        <select id="worktree-scope-select" className="field worktree-scope-select" value={scope}
          onChange={(e) => { setScope(e.target.value); setStatus(undefined); }}>
          <option value="">所有项目</option>
          {gitProjects.map((w) => (
            <option key={w.id} value={w.id}>{w.name}{draft.projects[w.id] ? "（已覆盖）" : ""}</option>
          ))}
        </select>
        {scope && hasProjectOverrides && (
          <button type="button" className="btn-ghost small" disabled={saving} onClick={clearProjectOverrides}>恢复继承</button>
        )}
      </div>

      {status && <p className={status.error ? "form-error" : "settings-hint"} role={status.error ? "alert" : "status"}>{status.text}</p>}

      <SettingCard title="创建" testId="worktree-card-create">
        {!scope && (
          <SettingField label="工作树位置" htmlFor="worktree-location"
            hint="新工作树的创建位置，可选择任意磁盘，例如 D:\worktrees 或 ~/worktrees。现有工作树的位置不变。留空时使用项目同级默认目录。">
            <div className="worktree-location-row">
              <input id="worktree-location" type="text" className="field" placeholder="默认" value={locationInput}
                disabled={saving} onChange={(e) => setLocationInput(e.target.value)}
                onBlur={commitLocation} onKeyDown={(e) => { if (e.key === "Enter") commitLocation(); }} />
              <button type="button" className="btn-ghost small" disabled={saving} onClick={() => void pickLocation()}>浏览…</button>
            </div>
          </SettingField>
        )}

        <SettingField label="从远程分支开始" htmlFor="worktree-start-remote"
          badge={overrideBadge(!!scope && projectOverride?.startFromRemote !== undefined)}
          hint="使用基准分支所跟踪的远程分支的最新提交，即使名称不同。未跟踪远程分支时，使用 origin 上的同名分支。远程分支不存在时，使用本地分支。">
          <SettingSwitch id="worktree-start-remote" checked={effectiveStartFromRemote} disabled={saving}
            onChange={(checked) => {
              if (scope) patchProject({ startFromRemote: checked });
              else void save({ ...cloneSettings(draft), startFromRemote: checked });
            }} />
        </SettingField>

        <div className="worktree-advanced-toggle-row">
          <button type="button" className="worktree-advanced-toggle" aria-expanded={createAdvanced}
            onClick={() => setCreateAdvanced((v) => !v)}>
            <span className="worktree-caret" data-open={createAdvanced ? "1" : "0"}>▸</span> 高级
          </button>
        </div>

        {createAdvanced && (
          <SettingField label="子模块" htmlFor="worktree-submodules"
            badge={overrideBadge(!!scope && projectOverride?.submodules !== undefined)}
            hint={scope ? "此项目的新工作树如何初始化 Git 子模块。" : "新工作树如何初始化 Git 子模块。单个项目可以覆盖此设置。"}>
            <select id="worktree-submodules" className="field" value={effectiveSubmodules} disabled={saving}
              onChange={(e) => {
                const mode = e.target.value as WorktreeSubmoduleMode;
                if (scope) patchProject({ submodules: mode });
                else void save({ ...cloneSettings(draft), submodules: mode });
              }}>
              {(Object.keys(SUBMODULE_LABELS) as WorktreeSubmoduleMode[]).map((mode) => (
                <option key={mode} value={mode}>{SUBMODULE_LABELS[mode]}</option>
              ))}
            </select>
          </SettingField>
        )}
      </SettingCard>

      <SettingCard title="分支" testId="worktree-card-branch">
        <SettingField label="工作树分支命名" htmlFor="worktree-branch-naming"
          badge={overrideBadge(!!scope && projectOverride?.branchNaming !== undefined)}
          hint="选择如何根据你的第一条消息为新工作树分支命名，或保持分离 HEAD 不建分支。">
          <select id="worktree-branch-naming" className="field" value={effectiveBranchNaming} disabled={saving}
            onChange={(e) => {
              const naming = e.target.value as WorktreeBranchNaming;
              if (scope) patchProject({ branchNaming: naming });
              else void save({ ...cloneSettings(draft), branchNaming: naming });
            }}>
            {(Object.keys(BRANCH_NAMING_LABELS) as WorktreeBranchNaming[]).map((naming) => (
              <option key={naming} value={naming}>{BRANCH_NAMING_LABELS[naming]}</option>
            ))}
          </select>
        </SettingField>

        {effectiveBranchNaming === "prefix" && (
          <SettingField label="分支前缀" htmlFor="worktree-branch-prefix"
            badge={overrideBadge(!!scope && projectOverride?.branchPrefix !== undefined)}
            hint={<>例如，<code>amo</code> 或 <code>amo/</code> 会生成 <code>{previewBranch}</code>。留空则不添加前缀。</>}>
            <input id="worktree-branch-prefix" type="text" className="field worktree-prefix-input" placeholder="amo"
              value={prefixInput} disabled={saving} onChange={(e) => setPrefixInput(e.target.value)}
              onBlur={commitPrefix} onKeyDown={(e) => { if (e.key === "Enter") commitPrefix(); }} />
          </SettingField>
        )}
      </SettingCard>

      <SettingCard title="清理" testId="worktree-card-cleanup">
        {scope ? (
          <SettingField label="自动清理工作树" htmlFor="worktree-project-cleanup"
            badge={overrideBadge(projectOverride?.autoCleanup !== undefined && projectOverride.autoCleanup !== "inherit")}
            hint={PROJECT_CLEANUP_HINTS[effectiveProjectCleanup]}>
            <select id="worktree-project-cleanup" className="field" value={effectiveProjectCleanup} disabled={saving}
              onChange={(e) => {
                const mode = e.target.value as WorktreeProjectCleanupMode;
                patchProject({ autoCleanup: mode === "inherit" ? undefined : mode });
              }}>
              {(Object.keys(PROJECT_CLEANUP_LABELS) as WorktreeProjectCleanupMode[]).map((mode) => (
                <option key={mode} value={mode}>{PROJECT_CLEANUP_LABELS[mode]}</option>
              ))}
            </select>
          </SettingField>
        ) : (
          <>
            <SettingField label="删除会话时删除工作树" htmlFor="worktree-clean-session-delete"
              hint="删除活跃或已归档会话时，移除不再使用的工作树。保留有本地改动的工作树。">
              <SettingSwitch id="worktree-clean-session-delete" checked={draft.cleanup.deleteOnSessionDelete} disabled={saving}
                onChange={(checked) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, deleteOnSessionDelete: checked } })} />
            </SettingField>

            <SettingField label="删除已合并的工作树" htmlFor="worktree-clean-merged"
              hint="移除提交已包含在默认分支或其他本地/远端分支中的工作树。">
              <SettingSwitch id="worktree-clean-merged" checked={draft.cleanup.deleteMerged} disabled={saving}
                onChange={(checked) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, deleteMerged: checked } })} />
            </SettingField>

            <SettingField label="删除不活跃的工作树" htmlFor="worktree-clean-inactive"
              hint="会话闲置达到设定天数后移除其工作树。保留分支和会话历史。">
              <div className="worktree-switch-with-stepper">
                {draft.cleanup.deleteInactive ? (
                  <DayStepper label="不活跃天数" value={draft.cleanup.inactiveDays} min={1} disabled={saving}
                    onChange={(days) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, inactiveDays: days } })} />
                ) : <span className="worktree-muted">关闭</span>}
                <SettingSwitch id="worktree-clean-inactive" checked={draft.cleanup.deleteInactive} disabled={saving}
                  onChange={(checked) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, deleteInactive: checked } })} />
              </div>
            </SettingField>

            <div className="worktree-advanced-toggle-row">
              <button type="button" className="worktree-advanced-toggle" aria-expanded={cleanupAdvanced}
                onClick={() => setCleanupAdvanced((v) => !v)}>
                <span className="worktree-caret" data-open={cleanupAdvanced ? "1" : "0"}>▸</span> 高级
              </button>
            </div>

            {cleanupAdvanced && (
              <>
                <SettingField label="删除已搞定会话的工作树" htmlFor="worktree-clean-completed"
                  hint="会话或任务标为已完成/已归档后，经过设定天数再移除其工作树。设为 0 天时，在下次清理时立即移除。保留分支和会话历史。">
                  <div className="worktree-switch-with-stepper">
                    {draft.cleanup.deleteCompleted ? (
                      <DayStepper label="已搞定保留天数" value={draft.cleanup.completedDays} min={0} disabled={saving}
                        onChange={(days) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, completedDays: days } })} />
                    ) : <span className="worktree-muted">关闭</span>}
                    <SettingSwitch id="worktree-clean-completed" checked={draft.cleanup.deleteCompleted} disabled={saving}
                      onChange={(checked) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, deleteCompleted: checked } })} />
                  </div>
                </SettingField>

                <SettingField label="删除无改动的工作树" htmlFor="worktree-clean-unchanged"
                  hint="移除相较于默认分支没有新增提交的工作树。">
                  <SettingSwitch id="worktree-clean-unchanged" checked={draft.cleanup.deleteUnchanged} disabled={saving}
                    onChange={(checked) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, deleteUnchanged: checked } })} />
                </SettingField>

                <SettingField label="保留有本地改动的工作树" htmlFor="worktree-keep-dirty"
                  hint={DIRTY_HINTS[draft.cleanup.keepDirty]}>
                  <select id="worktree-keep-dirty" className="field" value={draft.cleanup.keepDirty} disabled={saving}
                    onChange={(e) => void save({ ...cloneSettings(draft), cleanup: { ...draft.cleanup, keepDirty: e.target.value as WorktreeDirtyPolicy } })}>
                    {(Object.keys(DIRTY_LABELS) as WorktreeDirtyPolicy[]).map((policy) => (
                      <option key={policy} value={policy}>{DIRTY_LABELS[policy]}</option>
                    ))}
                  </select>
                </SettingField>

                {retentionDays !== undefined && (
                  <SettingField label="Plane 工单执行树回收" htmlFor="worktree-plane-retention"
                    hint="仅适用于已接入本地分支、专题已归档的 Plane 工单执行树。工作树被占用或有本地改动时保留目录。">
                    <select id="worktree-plane-retention" className="field" value={retentionDays ?? ""} disabled={saving}
                      onChange={(e) => void savePlaneRetention(PLANE_WORKTREE_RETENTION_DAYS.find((d) => String(d) === e.target.value) ?? null)}>
                      <option value="">关闭自动回收</option>
                      {PLANE_WORKTREE_RETENTION_DAYS.map((days) => <option key={days} value={days}>{days} 天后</option>)}
                    </select>
                  </SettingField>
                )}
              </>
            )}

            <div className="worktree-cleanup-footer">
              <button type="button" className="btn-ghost small" disabled={saving || cleaning} onClick={() => void runCleanupNow()}>
                {cleaning ? "正在清理…" : "立即清理一次"}
              </button>
              <span className="worktree-muted">自动清理会跳过正在使用的工作树，并保留 Git 分支与会话历史。</span>
            </div>
          </>
        )}
      </SettingCard>
    </div>
  );
}
