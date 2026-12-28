import { useMemo, useState, type ComponentProps } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FolderGit2,
  Globe,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import {
  EXECUTION_HINTS,
  EXECUTION_LABELS,
  botCanSeeProject,
  executionRule,
  leadFileRule,
  managementRoot,
  projectWorkspaces,
  type ExecutionMode,
  type ExecutionPolicy,
  type ExecutionPolicyPreview,
  type StudioBot,
  type Workspace,
} from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useBots } from "../bots/roster.js";
import { call } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { ExecutionDialog } from "../task/ExecutionDialog.js";
import { LeadPermissionsPage } from "./LeadPermissionsPage.js";
import { openSettingsPage } from "./navigation.js";
import { SettingCard, SettingIconBadge, type SettingIconTone } from "./SettingField.js";
import "./execution-permissions.css";

type Props = ComponentProps<typeof LeadPermissionsPage> & { onOpenBots?: () => void };
type MainMode = "read-only" | "standard" | "full";
type Proposal = {
  expected: ExecutionPolicy;
  value: ExecutionPolicy;
  label: string;
  target: string;
  targetProjectId: string;
  clearing: boolean;
  full: boolean;
  lead: boolean;
  preview?: ExecutionPolicyPreview;
};

const MAIN_CHOICES: readonly {
  mode: MainMode;
  icon: typeof Eye;
  tone: SettingIconTone;
  badge?: { text: string; kind: "brand" | "warn" };
  traits: readonly string[];
}[] = [
  {
    mode: "read-only",
    icon: Eye,
    tone: "neutral",
    traits: ["禁止改文件", "阻止派出可写开发卡", "按渠道能力执行"],
  },
  {
    mode: "standard",
    icon: ShieldCheck,
    tone: "cyan",
    badge: { text: "推荐", kind: "brand" },
    traits: ["可写工作目录", "沙箱外命令按次批准", "Codex / DSH"],
  },
  {
    mode: "full",
    icon: ShieldAlert,
    tone: "amber",
    badge: { text: "高风险", kind: "warn" },
    traits: ["可联网与改项目外文件", "命令直接执行", "全部本地渠道支持"],
  },
];

function modePillTone(mode: ExecutionMode): string {
  if (mode === "full") return "warn";
  if (mode === "standard") return "brand";
  return "";
}

function botsFollowingProject(bots: readonly StudioBot[], project: Workspace, botsEnabled: boolean): StudioBot[] {
  if (!botsEnabled) return [];
  return bots.filter(
    (b) =>
      b.enabled &&
      b.assignmentPolicy?.mode === "project" &&
      b.assignmentPolicy.workspaceIds.includes(project.id) &&
      botCanSeeProject(b, project),
  );
}

export function ExecutionPermissionsPage(props: Props) {
  const { link, state, settings, onOpenBots } = props;
  const policy = settings?.executionPolicy;
  const bots = useBots(link);
  const botsEnabled = settings?.botsEnabled !== false;
  const [projectId, setProjectId] = useState("");
  const [proposal, setProposal] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [taskId, setTaskId] = useState("");

  const projects = useMemo(() => projectWorkspaces(state.workspaces), [state.workspaces]);
  const projectById = useMemo(() => new Map(projects.map((w) => [w.id, w])), [projects]);
  const project = projectId ? projectById.get(projectId) : undefined;

  const active = useMemo(
    () =>
      state.tasks.filter(
        (t) =>
          t.lead &&
          !t.managerTaskId &&
          !t.remote &&
          !t.archivedAt &&
          t.column !== "done" &&
          (!projectId || t.workspaceId === projectId),
      ),
    [state.tasks, projectId],
  );

  const childCounts = useMemo(() => {
    const byId = new Map(state.tasks.map((t) => [t.id, t]));
    const lookup = (id: string) => byId.get(id);
    const counts = new Map<string, number>();
    for (const t of state.tasks) {
      if (!t.managerTaskId || t.archivedAt || t.remote || t.column === "done" || t.lead) continue;
      const root = managementRoot(lookup, t.id);
      if (root && root.id !== t.id) counts.set(root.id, (counts.get(root.id) ?? 0) + 1);
    }
    return counts;
  }, [state.tasks]);

  const overriddenProjects = useMemo(() => {
    if (!policy) return [];
    return policy.projects.flatMap((row) => {
      const ws = projectById.get(row.workspaceId);
      return ws ? [{ row, workspace: ws, pathChanged: ws.path !== row.path }] : [];
    });
  }, [policy, projectById]);

  const followProjectBots = useMemo(() => {
    if (!botsEnabled) return [];
    return bots.filter((b) => b.enabled && b.assignmentPolicy?.mode === "project" && b.assignmentPolicy.workspaceIds.length > 0);
  }, [bots, botsEnabled]);

  const projectFollowBots = useMemo(
    () => (project ? botsFollowingProject(bots, project, botsEnabled) : []),
    [bots, project, botsEnabled],
  );

  const proposalFollowBots = useMemo(() => {
    if (!policy || !proposal?.full || !botsEnabled) return [];
    if (proposal.targetProjectId) {
      const ws = projectById.get(proposal.targetProjectId);
      return ws ? botsFollowingProject(bots, ws, botsEnabled) : [];
    }
    const inheritedProjects = projects.filter((w) => !policy.projects.some((p) => p.workspaceId === w.id));
    return bots.filter(
      (b) =>
        b.enabled &&
        b.assignmentPolicy?.mode === "project" &&
        inheritedProjects.some((w) => b.assignmentPolicy!.workspaceIds.includes(w.id) && botCanSeeProject(b, w)),
    );
  }, [proposal, bots, botsEnabled, projectById, projects, policy]);

  const selected = policy?.projects.find((p) => p.workspaceId === projectId);
  const selectedPathChanged = !!selected && !!project && selected.path !== project.path;
  const inherited = !!projectId && !selected;
  const mode = project ? executionRule(policy, project)?.mode : policy?.defaultMode;
  const lead = project && settings?.leadFilePolicy ? leadFileRule(settings.leadFilePolicy, project.id) : undefined;

  const openBots = () => {
    if (onOpenBots) onOpenBots();
    else openSettingsPage("bots");
  };

  async function setLead(nextMode: string) {
    const expected = settings?.leadFilePolicy;
    if (!expected || !project) return;
    const overrides = expected.overrides.filter((o) => o.projectId !== project.id);
    if (nextMode === "autowrite" || nextMode === "readonly") overrides.push({ projectId: project.id, enabled: true, mode: nextMode });
    setBusy(true);
    setError("");
    try {
      await call(link, "PUT /api/settings", {}, { leadFilePolicy: { expected, value: { ...expected, overrides } } });
      setMessage("已更新「" + project.name + "」的主控设置。");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function save(change: Proposal) {
    setBusy(true);
    setError("");
    try {
      await call(link, "PUT /api/execution-policy", {}, { expected: change.expected, value: change.value });
      setMessage(
        change.clearing
          ? change.targetProjectId
            ? "已恢复「" + change.target + "」跟随全局默认。已有卡不会自动放宽权限。"
            : "已取消统一默认权限。已有卡不会自动放宽权限。"
          : "已保存「" + change.target + "」的设置。已有卡不会自动放宽权限。",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProposal(undefined);
      setBusy(false);
    }
  }

  function chooseForScope(scopeProjectId: string, next: ExecutionMode | undefined, leadFollows = false) {
    if (!policy) return;
    const scopeProject = scopeProjectId ? projectById.get(scopeProjectId) : undefined;
    if (scopeProjectId && !scopeProject) return;
    const currentRow = policy.projects.find((p) => p.workspaceId === scopeProjectId);
    const currentMode = scopeProject ? executionRule(policy, scopeProject)?.mode : policy.defaultMode;
    // 2026-12-28 避免重复点击当前已生效档位误弹确认框或发起冗余保存；项目继承态或目录已变更时点击仍允许重新固定。
    if (!scopeProjectId && next === currentMode) return;
    if (scopeProjectId && next !== undefined && currentRow && scopeProject && currentRow.path === scopeProject.path && currentRow.mode === next && !!currentRow.leadFollows === leadFollows) return;
    if (scopeProjectId && next === undefined && !currentRow) return;

    const value: ExecutionPolicy = { ...policy, projects: policy.projects.filter((row) => row.workspaceId !== scopeProjectId) };
    if (!scopeProjectId) {
      if (next) value.defaultMode = next;
      else delete value.defaultMode;
    } else if (next && scopeProject) {
      value.projects.push({ workspaceId: scopeProjectId, path: scopeProject.path, mode: next, ...(leadFollows ? { leadFollows: true } : {}) });
    }
    const effective = next ?? (scopeProject ? policy.defaultMode : undefined);
    const scopeTarget = scopeProject ? scopeProject.name : "所有未单独设置的项目";
    const change: Proposal = {
      expected: policy,
      value,
      target: scopeTarget,
      targetProjectId: scopeProjectId,
      clearing: next === undefined,
      label: effective ? EXECUTION_LABELS[effective] : "沿用原设置",
      lead: leadFollows,
      full: effective === "full",
    };
    setMessage("");
    setError("");
    const onlyUncheckingLeadFollows = change.full && !!currentRow?.leadFollows && !leadFollows && next === "full";
    const wideningFromRestricted = (currentMode === "read-only" || currentMode === "limited") && next !== "read-only" && next !== "limited";
    const tighteningToReadOnly = effective === "read-only" && currentMode !== "read-only";
    if (onlyUncheckingLeadFollows) void save(change);
    else if (tighteningToReadOnly) {
      void (async () => {
        setBusy(true);
        try {
          const preview = await call(link, "POST /api/execution-policy/preview", {}, { value });
          if (preview.exceptions.length > 0 || preview.inFlight.length > 0) {
            setProposal({ ...change, preview });
          } else {
            await save(change);
          }
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      })();
    }
    else if (change.full || next === undefined || wideningFromRestricted) setProposal(change);
    else void save(change);
  }

  function choose(next: ExecutionMode | undefined, leadFollows = false) {
    chooseForScope(projectId, next, leadFollows);
  }

  if (!policy) {
    return (
      <>
        <p className="settings-hint">{settings ? "当前后台仅支持主控设置。新版执行权限需要在空闲时由你重启加载。" : "正在读取权限…"}</p>
        <LeadPermissionsPage link={link} state={state} settings={settings} />
      </>
    );
  }

  const effectiveLeadMode = project
    ? mode === "read-only"
      ? "readonly"
      : lead?.mode ?? "readonly"
    : settings?.leadFilePolicy?.defaultMode ?? "readonly";

  const scopeStatusText = selectedPathChanged
    ? "目录已变更 · 需重新确认"
    : !mode
      ? "未统一指定"
      : inherited
        ? `跟随默认 · ${EXECUTION_LABELS[mode]}`
        : project
          ? `单独设置 · ${EXECUTION_LABELS[mode]}`
          : `全局默认 · ${EXECUTION_LABELS[mode]}`;

  const footerNote = selectedPathChanged
    ? "该项目目录路径与上次授权时不同，原有单独设置已暂停生效。请重新选择权限档位或恢复跟随默认。"
    : !mode
      ? "未统一指定时，普通会话沿用渠道内置规则。主控派出的 Codex 开发卡仅限工作目录。"
      : mode === "standard"
        ? "普通会话使用 Codex 或 DSH 可以开发。Claude 和 DeepSeek 直连按只读运行。不支持限制的渠道无法启动。"
        : mode === "read-only"
          ? "项目为只读时，主控不能按此规则派出可写开发卡，主控自身也不会自动修改文件。"
          : "完全访问仅作用于新建任务与后续派工，已有执行卡不会自动放宽权限。";

  return (
    <div className="exec-page" data-testid="execution-settings">
      {/* 顶层作用域栏 */}
      <div className="exec-scope-bar">
        <div className="exec-scope-left">
          <span className="exec-scope-icon" aria-hidden="true">
            {project ? <FolderGit2 size={16} /> : <Globe size={16} />}
          </span>
          <label className="exec-scope-label" htmlFor="exec-scope-select">应用范围</label>
          <select
            id="exec-scope-select"
            className="field exec-scope-select"
            aria-label="执行权限范围"
            value={projectId}
            disabled={busy}
            onChange={(e) => {
              setProjectId(e.target.value);
              setMessage("");
              setError("");
            }}
          >
            <option value="">所有项目的默认设置</option>
            {projects.map((w) => {
              const row = policy.projects.find((p) => p.workspaceId === w.id && p.path === w.path);
              return (
                <option key={w.id} value={w.id}>
                  {w.name}{row ? ` · ${EXECUTION_LABELS[row.mode]}` : ""}
                </option>
              );
            })}
          </select>
        </div>
        <div className="exec-scope-right">
          <span className={`settings-pill ${selectedPathChanged ? "bad" : mode ? modePillTone(mode) : ""}`}>{scopeStatusText}</span>
          {(selected || (!projectId && mode)) && (
            <button
              className="btn-ghost small exec-reset-btn"
              type="button"
              disabled={busy}
              onClick={() => choose(undefined)}
              title={project ? "清除本项目的单独覆盖，改回跟随全局默认" : "取消统一默认，改回各渠道原有行为"}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {project ? "恢复跟随默认" : "取消统一默认"}
            </button>
          )}
        </div>
        {project && (
          <div className="exec-scope-path">
            <code title={project.path}>{project.path}</code>
            <span>{inherited ? "跟随全局默认，点选档位可单独覆盖" : "单独覆盖，不随全局默认变化"}</span>
          </div>
        )}
      </div>

      {/* 区块 1：执行权限档位选择 */}
      <SettingCard
        title={project ? `「${project.name}」执行权限` : "默认执行权限"}
        ariaLabel="选择执行权限"
        extra={
          message ? (
            <span className="exec-inline-saved" role="status">
              <Check size={13} aria-hidden="true" />
              {message}
            </span>
          ) : (
            <span className="settings-hint">新建开发任务和主控派出的开发卡共用</span>
          )
        }
      >
        <div className="exec-mode-list" role="group" aria-label="选择执行权限">
          {MAIN_CHOICES.map(({ mode: m, icon: Icon, tone, badge, traits }) => {
            const activeMode = mode === m;
            return (
              <button
                type="button"
                key={m}
                className={`exec-mode-row${m === "full" ? " is-risky" : ""}`}
                aria-pressed={activeMode}
                disabled={busy}
                onClick={() => choose(m, m === "full" && !!selected?.leadFollows)}
                data-testid={"execution-mode-" + m}
              >
                <SettingIconBadge icon={<Icon />} tone={activeMode && m === "read-only" ? "cyan" : tone} size="md" />
                <span className="exec-mode-body">
                  <span className="exec-mode-head">
                    <strong>{EXECUTION_LABELS[m]}</strong>
                    {badge && <span className={`settings-pill ${badge.kind}`}>{badge.text}</span>}
                  </span>
                  <span className="exec-mode-desc">{EXECUTION_HINTS[m]}</span>
                  <span className="exec-mode-traits">
                    {traits.map((t) => (
                      <span key={t} className="exec-trait">{t}</span>
                    ))}
                  </span>
                </span>
                <span className="exec-mode-radio" aria-hidden="true" />
              </button>
            );
          })}
        </div>
        {error && (
          <div className="exec-card-alert" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
        <div className="exec-card-foot">
          <span>{footerNote}</span>
        </div>
      </SettingCard>

      {/* 区块 2：全局视角下的各项目单独覆盖总览 */}
      {!projectId && projects.length > 0 && (
        <SettingCard
          title="各项目单独设置"
          ariaLabel="各项目单独设置"
          extra={
            <span className="settings-pill">
              {overriddenProjects.length} / {projects.length} 个项目单独覆盖
            </span>
          }
        >
          {overriddenProjects.length === 0 ? (
            <div className="exec-empty-row">
              <span>当前全部 {projects.length} 个项目均跟随全局默认。可在顶部「应用范围」选择具体项目单独配置。</span>
            </div>
          ) : (
            overriddenProjects.map(({ row, workspace, pathChanged }) => (
              <div key={workspace.id} className="exec-project-row">
                <div className="exec-project-info">
                  <strong>{workspace.name}</strong>
                  <code title={workspace.path}>{workspace.path}</code>
                </div>
                <div className="exec-project-controls">
                  {pathChanged ? (
                    <span className="settings-pill bad">目录已变更 · 需重新确认</span>
                  ) : (
                    <span className={`settings-pill ${modePillTone(row.mode)}`}>{EXECUTION_LABELS[row.mode]}</span>
                  )}
                  {!pathChanged && row.leadFollows && <span className="settings-pill warn">主控跟随完全访问</span>}
                  <button
                    type="button"
                    className="btn-ghost small"
                    disabled={busy}
                    onClick={() => {
                      setProjectId(workspace.id);
                      setMessage("");
                      setError("");
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => chooseForScope(workspace.id, undefined)}
                  >
                    恢复默认
                  </button>
                </div>
              </div>
            ))
          )}
        </SettingCard>
      )}

      {/* 区块 3：已有任务调整入口 */}
      <details className="exec-accordion" data-testid="execution-existing-details">
        <summary className="exec-accordion-summary">
          <span className="exec-accordion-lead">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>已有任务怎么改？</span>
          </span>
          <span className="exec-accordion-meta">
            <span className="settings-pill">{active.length > 0 ? `${active.length} 个进行中总主控` : "会话内或主控面板"}</span>
            <ChevronDown size={15} className="exec-accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="exec-accordion-body">
          <p className="settings-hint exec-accordion-copy">
            普通独立任务请直接打开会话，在输入框底部的「权限」按钮中切换。
            {active.length > 0
              ? " 下方列出当前未完成的本地总主控，点击后可预览并批量调整其下级 Codex 执行卡（运行中的卡会等待本轮结束）。"
              : " 当前范围暂无进行中的总主控任务。"}
          </p>
          {active.length > 0 && (
            <div className="exec-task-list">
              {active.map((t) => {
                const ws = projectById.get(t.workspaceId);
                const leadBot = t.botLead?.kind === "appointed" ? t.botLead.term : undefined;
                const count = childCounts.get(t.id) ?? 0;
                return (
                  <div key={t.id} className="exec-task-row">
                    <div className="exec-task-main">
                      {leadBot && <BotAvatar botId={leadBot.botId} name={leadBot.name} avatar={leadBot.avatar} size={22} />}
                      <button type="button" className="exec-task-btn" onClick={() => setTaskId(t.id)}>
                        {t.title || "未命名任务"}
                      </button>
                      {leadBot && <span className="exec-task-meta">{leadBot.name}</span>}
                    </div>
                    <div className="exec-task-right">
                      {!projectId && ws && <span className="exec-task-meta">{ws.name}</span>}
                      {count > 0 && <span className="settings-pill">{count} 张子卡</span>}
                      <span className="exec-task-action" aria-hidden="true">
                        调整执行卡
                        <ChevronRight size={13} />
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>

      {/* 区块 4：主控和机器人 */}
      <details className="exec-accordion" data-testid="execution-lead-details">
        <summary className="exec-accordion-summary">
          <span className="exec-accordion-lead">
            <Bot size={15} aria-hidden="true" />
            <span>主控和机器人</span>
          </span>
          <span className="exec-accordion-meta">
            <span className={`settings-pill ${effectiveLeadMode === "autowrite" ? "ok" : ""}`}>
              {project ? "本项目主控" : "主控默认"} · {effectiveLeadMode === "autowrite" ? "自动读写" : "只读"}
            </span>
            {project && projectFollowBots.length > 0 && (
              <span className="settings-pill">{projectFollowBots.length} 位跟随机器人</span>
            )}
            <ChevronDown size={15} className="exec-accordion-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className={`exec-accordion-body${!projectId ? " is-canvas" : ""}`}>
          {project ? (
            <div className="exec-sub-rows">
              {lead && (
                <div className="exec-sub-row">
                  <div className="exec-sub-info">
                    <label className="exec-sub-title" htmlFor="exec-project-lead-select">本项目主控自动读写</label>
                    <span className="settings-hint">
                      {mode === "read-only"
                        ? "当前项目执行权限为只读，主控不会自动修改文件。"
                        : "仅控制主控自己在无冲突工作回合中改文件（默认限工作目录）。机器人带队例外请切回全局调整。"}
                    </span>
                  </div>
                  <select
                    id="exec-project-lead-select"
                    className="field exec-sub-select"
                    aria-label="本项目主控"
                    disabled={busy}
                    value={lead.source === "project" ? lead.mode : ""}
                    onChange={(e) => void setLead(e.target.value)}
                  >
                    <option value="">跟随默认（{settings?.leadFilePolicy?.defaultMode === "autowrite" ? "自动读写" : "只读"}）</option>
                    <option value="readonly">只读协调</option>
                    <option value="autowrite">无冲突时自动读写</option>
                  </select>
                </div>
              )}

              {mode === "full" && (
                <div className="exec-sub-row">
                  {selected?.mode === "full" ? (
                    <label className="exec-check-row">
                      <input
                        type="checkbox"
                        disabled={busy || (lead?.mode !== "autowrite" && !selected.leadFollows)}
                        checked={!!selected.leadFollows}
                        onChange={(e) => choose("full", e.target.checked)}
                      />
                      <span>
                        <strong>本人创建的本地主控获准自动写入时，也使用本项目的完全访问</strong>
                        {lead?.mode !== "autowrite" && !selected.leadFollows && (
                          <small>需先将上方「本项目主控自动读写」设为「无冲突时自动读写」后才可勾选。</small>
                        )}
                      </span>
                    </label>
                  ) : (
                    <span className="settings-hint">
                      当前项目继承全局「完全访问」。如需允许本地主控在本项目自动写入时也跟随完全访问，请先点击上方「完全访问」固定为本项目单独设置。
                    </span>
                  )}
                </div>
              )}

              <div className="exec-sub-row">
                <div className="exec-sub-info">
                  <span className="exec-sub-title">本项目接单机器人</span>
                  <span className="settings-hint">
                    机器人独立接活或持有执行卡时，按机器人档案里的「接单执行权限」执行；选「跟随项目执行权限」并勾选可信项目才会沿用这里的设置。
                  </span>
                  {projectFollowBots.length > 0 ? (
                    <div className="exec-bot-chips">
                      {projectFollowBots.map((b) => (
                        <span key={b.id} className="exec-bot-chip">
                          <BotAvatar botId={b.id} name={b.name} avatar={b.avatar} size={18} />
                          <span>{b.name}</span>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="exec-muted-line">暂无机器人对本项目开启「跟随项目执行权限」。</span>
                  )}
                </div>
                <button type="button" className="btn-ghost small exec-jump-btn" onClick={openBots}>
                  管理机器人
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="exec-bot-intake-bar">
                <div className="exec-sub-info">
                  <span className="exec-sub-title">机器人接单执行权限</span>
                  <span className="settings-hint">
                    机器人持有执行卡时在「Bots」档案中单独授权（勾选「跟随项目执行权限」及可信项目即可沿用上方规则）。下方区域仅管理主控自己能否自动改文件。
                  </span>
                  {followProjectBots.length > 0 && (
                    <div className="exec-bot-chips">
                      {followProjectBots.map((b) => (
                        <span key={b.id} className="exec-bot-chip">
                          <BotAvatar botId={b.id} name={b.name} avatar={b.avatar} size={18} />
                          <span>{b.name}</span>
                          <small>{b.assignmentPolicy!.workspaceIds.length} 个项目</small>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <button type="button" className="btn-ghost small exec-jump-btn" onClick={openBots}>
                  前往 Bots 设置
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="exec-lead-section-head">
                <span className="settings-heading">主控自己读写文件</span>
              </div>
              <LeadPermissionsPage link={link} state={state} settings={settings} />
            </>
          )}
        </div>
      </details>

      {proposal && (
        <ConfirmDialog
          title={
            proposal.clearing
              ? proposal.targetProjectId
                ? "恢复跟随全局默认"
                : "取消统一默认权限"
              : "更改执行权限 · " + proposal.label
          }
          action="确认更改"
          danger={proposal.full}
          busy={busy}
          onCancel={() => setProposal(undefined)}
          onConfirm={() => void save(proposal)}
        >
          <p>
            {proposal.preview?.tighteningToReadOnly
              ? `${proposal.target}将收紧为「只读」。跟随项目的任务（含已打开的旧会话）从下一轮起立即只读；未经本人再次确认的例外将阻断新写入，排队调权批次将暂停复核，已有挂起写审批将直接失效。`
              : `${proposal.target}的新开发任务和执行卡将使用「${proposal.label}」。已有执行卡不会自动放宽，只读审核保持只读。`}
          </p>
          {proposal.preview?.exceptions && proposal.preview.exceptions.length > 0 && (
            <div className="execution-preview-lines" data-testid="tighten-exceptions-preview">
              <strong>受影响的既有可写例外与排队批次（{proposal.preview.exceptions.length} 项）：</strong>
              {proposal.preview.exceptions.map((entry, i) => (
                <div key={i}>· {entry.title}：{entry.detail}</div>
              ))}
            </div>
          )}
          {proposal.preview?.inFlight && proposal.preview.inFlight.length > 0 && (
            <div className="execution-preview-lines" data-testid="tighten-inflight-preview">
              <strong>仍在运行或挂起的在途操作（{proposal.preview.inFlight.length} 项）：</strong>
              {proposal.preview.inFlight.map((entry, i) => (
                <div key={i}>· {entry.title}：{entry.detail}</div>
              ))}
            </div>
          )}
          {proposal.full && (
            <p>
              {EXECUTION_HINTS.full} 选择跟随项目且获准在相应项目接单的机器人也可使用完全访问。
            </p>
          )}
          {proposal.full && proposalFollowBots.length > 0 && (
            <div className="exec-confirm-bots">
              <span>以下已开启跟随项目的机器人将同步获得完全访问：</span>
              <div className="exec-bot-chips">
                {proposalFollowBots.map((b) => (
                  <span key={b.id} className="exec-bot-chip">
                    <BotAvatar botId={b.id} name={b.name} avatar={b.avatar} size={18} />
                    <span>{b.name}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
          {proposal.lead && <p>本地主控在本人交办且无冲突的自动写入回合也将使用完全访问。</p>}
        </ConfirmDialog>
      )}
      {taskId && <ExecutionDialog link={link} taskId={taskId} onClose={() => setTaskId("")} />}
    </div>
  );
}
