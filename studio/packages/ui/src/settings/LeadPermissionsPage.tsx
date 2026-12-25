import { isCommon, type LeadFileMode, type LeadFilePolicy, type StateSnapshot, type StudioSettings } from "@amo-studio/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useBots } from "../bots/roster.js";
import { IconChevronDown, IconSearch, IconShield, IconX } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { SettingCard } from "./SettingField.js";
import "./lead-permissions.css";

interface PermissionProject {
  id: string;
  name: string;
  path: string;
}

interface PermissionBot {
  id: string;
  name: string;
  avatar: string | null;
  enabled: boolean;
  supported: boolean;
  channelNote: string;
}

const MODE_LABEL: Record<LeadFileMode, string> = {
  readonly: "只读",
  autowrite: "自动读写",
};

function cloneConfig(config: LeadFilePolicy): LeadFilePolicy {
  return {
    ...config,
    botOverrides: { ...config.botOverrides },
    overrides: config.overrides.map((o) => ({ ...o })),
  };
}

function serializeConfig(config: LeadFilePolicy): string {
  const sorted = [...config.overrides].sort((a, b) => a.projectId.localeCompare(b.projectId));
  const botOverrides = Object.entries(config.botOverrides).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ ...config, overrides: sorted, botOverrides });
}

function activeProjectOverride(config: LeadFilePolicy, projectId: string): LeadFileMode | null {
  const ov = config.overrides.find((o) => o.projectId === projectId);
  return ov?.enabled ? ov.mode : null;
}

export function LeadPermissionsPage({ link, state, settings }: { link: HostLink; state: StateSnapshot; settings: StudioSettings | null }) {
  const roster = useBots(link);
  const projects: PermissionProject[] = state.workspaces
    .filter((w) => !w.archivedAt && !isCommon(w))
    .map((w) => ({ id: w.id, name: w.name, path: w.path }));

  const bots: PermissionBot[] = roster.map((b) => {
    const profile = state.profiles.find((p) => p.id === b.profileId);
    const supported = !!profile && profile.runtime === "codex" && !profile.unavailable;
    const enabled = b.enabled && settings?.botsEnabled !== false;
    let channelNote = "Codex 渠道";
    if (!enabled) {
      channelNote = "已停用";
    } else if (!profile) {
      channelNote = "未绑定渠道 · 固定只读";
    } else if (profile.unavailable) {
      channelNote = `${profile.label}（不可用）· 固定只读`;
    } else if (profile.runtime !== "codex") {
      channelNote = `${profile.label} · 仅 Codex 渠道支持自动读写`;
    }
    return {
      id: b.id,
      name: b.name,
      avatar: b.avatar ?? null,
      enabled,
      supported,
      channelNote,
    };
  });

  if (!settings?.leadFilePolicy) {
    return <p className="settings-hint">{settings ? "当前 Host 尚不支持主控权限设置。" : "正在读取主控权限…"}</p>;
  }

  return (
    <LeadPermissionsForm
      projects={projects}
      bots={bots}
      initialConfig={settings.leadFilePolicy}
      save={async (expected, value) => {
        await call(link, "PUT /api/settings", {}, { leadFilePolicy: { expected, value } });
      }}
    />
  );
}

function LeadPermissionsForm({
  projects,
  bots,
  initialConfig,
  save,
}: {
  projects: PermissionProject[];
  bots: PermissionBot[];
  initialConfig: LeadFilePolicy;
  save(expected: LeadFilePolicy, value: LeadFilePolicy): Promise<void>;
}) {
  const [config, setConfig] = useState<LeadFilePolicy>(() => cloneConfig(initialConfig));
  const [saveError, setSaveError] = useState("");
  const [savedHint, setSavedHint] = useState(false);

  const [projFilterCustom, setProjFilterCustom] = useState(false);
  const [botFilterCustom, setBotFilterCustom] = useState(false);
  const [botSearch, setBotSearch] = useState("");
  const botSearchId = useId();

  // 2026-12-22 用户决定主控读写权限改为自动保存；用串行队列携带最新已保存基线，避免连续点击触发并发冲突。
  const configRef = useRef<LeadFilePolicy>(cloneConfig(initialConfig));
  const savedRef = useRef<LeadFilePolicy>(cloneConfig(initialConfig));
  const pendingRef = useRef<LeadFilePolicy | null>(null);
  const inFlightRef = useRef(false);
  const saveRef = useRef(save);
  saveRef.current = save;
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    if (inFlightRef.current || pendingRef.current) return;
    if (serializeConfig(initialConfig) === serializeConfig(savedRef.current)) return;
    const synced = cloneConfig(initialConfig);
    savedRef.current = synced;
    configRef.current = synced;
    setConfig(synced);
  }, [initialConfig]);

  function flashSaved() {
    setSavedHint(true);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setSavedHint(false);
      toastTimerRef.current = null;
    }, 1500);
  }

  async function flushSave() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      while (pendingRef.current) {
        const target = pendingRef.current;
        pendingRef.current = null;
        if (serializeConfig(target) === serializeConfig(savedRef.current)) continue;
        setSaveError("");
        try {
          await saveRef.current(savedRef.current, target);
          savedRef.current = target;
          flashSaved();
        } catch (error) {
          pendingRef.current = null;
          const rollback = cloneConfig(savedRef.current);
          configRef.current = rollback;
          setConfig(rollback);
          setSaveError(error instanceof Error ? error.message : String(error));
          break;
        }
      }
    } finally {
      inFlightRef.current = false;
    }
  }

  function commitConfig(updater: (prev: LeadFilePolicy) => LeadFilePolicy) {
    const next = updater(configRef.current);
    if (serializeConfig(next) === serializeConfig(configRef.current)) return;
    configRef.current = next;
    setConfig(next);
    pendingRef.current = next;
    void flushSave();
  }

  function setProjectPermission(projectId: string, value: string) {
    commitConfig((prev) => {
      const rest = prev.overrides.filter((o) => o.projectId !== projectId);
      if (value === "readonly" || value === "autowrite") {
        return { ...prev, overrides: [...rest, { projectId, enabled: true, mode: value }] };
      }
      return { ...prev, overrides: rest };
    });
  }

  function setBotPermission(botId: string, value: string) {
    commitConfig((prev) => {
      const botOverrides = { ...prev.botOverrides };
      if (value === "readonly" || value === "autowrite") botOverrides[botId] = value;
      else delete botOverrides[botId];
      return { ...prev, botOverrides };
    });
  }

  const projectOverrideCount = useMemo(
    () => projects.filter((p) => activeProjectOverride(config, p.id) !== null).length,
    [projects, config],
  );

  const botOverrideCount = useMemo(
    () => bots.filter((b) => !!config.botOverrides[b.id]).length,
    [bots, config.botOverrides],
  );

  const visibleProjects = useMemo(
    () => projects.filter((p) => !projFilterCustom || activeProjectOverride(config, p.id) !== null),
    [projects, config, projFilterCustom],
  );

  const visibleBots = useMemo(() => {
    const q = botSearch.trim().toLowerCase();
    return bots.filter((b) => {
      if (q && !b.name.toLowerCase().includes(q)) return false;
      if (botFilterCustom && !config.botOverrides[b.id]) return false;
      return true;
    });
  }, [bots, botSearch, botFilterCustom, config.botOverrides]);

  return (
    <div className="lp-root" data-testid="lead-permissions-page">
      <div className="lp-intro-bar">
        <p className="lp-intro-copy">仅对 Codex 主控的工作回合生效，修改自动保存。单次手动授权始终优先。</p>
        <div className="lp-intro-meta">
          {savedHint && <span className="lp-badge is-write" role="status" data-testid="lp-saved-toast">已自动保存</span>}
          <span className="lp-intro-summary" aria-live="polite" data-testid="lp-summary-counts">
            单独配置 · {projectOverrideCount} 个项目 · {botOverrideCount} 位机器人
          </span>
        </div>
      </div>

      {saveError && <p className="lp-error" role="alert">{saveError}</p>}

      {/* 区块 1：默认规则 */}
      <SettingCard title="默认规则" ariaLabel="默认规则" testId="lp-defaults-card">
        <div className="lp-default-row">
          <div className="lp-row-copy">
            <strong>我创建的总主控（项目默认）</strong>
            <small>未单独配置的项目均使用此权限。选「只读」时，改文件交由执行卡完成。</small>
          </div>
          <div className="settings-seg" role="group" aria-label="项目默认" data-testid="lp-global-default-seg">
            <button
              type="button"
              className="chip"
              aria-pressed={config.defaultMode === "readonly"}
              onClick={() => commitConfig((prev) => ({ ...prev, defaultMode: "readonly" }))}
              data-testid="lp-global-readonly"
            >
              只读
            </button>
            <button
              type="button"
              className="chip"
              aria-pressed={config.defaultMode === "autowrite"}
              onClick={() => commitConfig((prev) => ({ ...prev, defaultMode: "autowrite" }))}
              data-testid="lp-global-autowrite"
            >
              自动读写
            </button>
          </div>
        </div>

        <div className="lp-default-row">
          <div className="lp-row-copy">
            <strong>我亲自委托的机器人（机器人默认）</strong>
            <small>仅对你亲自指派带队的机器人生效；选「自动读写」可覆盖项目只读。</small>
          </div>
          <div className="settings-seg" role="group" aria-label="机器人默认">
            {(["project", "readonly", "autowrite"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className="chip"
                aria-pressed={config.botDefault === mode}
                onClick={() => commitConfig((prev) => ({ ...prev, botDefault: mode }))}
                data-testid={`lp-bot-default-${mode}`}
              >
                {mode === "project" ? "跟随项目" : MODE_LABEL[mode]}
              </button>
            ))}
          </div>
        </div>
      </SettingCard>

      {/* 折叠说明：系统写死的保护规则 */}
      <details className="lp-protect" data-testid="lp-protect-details">
        <summary>
          <span className="lp-protect-lead">
            <IconShield />
            <span>哪些情况固定只读？（自动接单、下级主控、执行卡修改期间等）</span>
          </span>
          <span className="lp-protect-chevron" aria-hidden="true">
            <IconChevronDown />
          </span>
        </summary>
        <ul className="lp-protect-list">
          <li><strong>机器人自动接单</strong>、<strong>下级主控</strong>以及<strong>非 Codex 渠道</strong>始终只读，需要改文件时由主控派执行卡。</li>
          <li>同一工作树有执行卡正在修改、或后台命令仍在运行时，主控自动切回只读，防止冲突。</li>
          <li>「只问本条」、系统通知/自动唤醒、验收与等待你确认交付期间保持只读。</li>
          <li>这里只管理工作区文件读写；联网、Git 提交与验收另有独立规则。</li>
        </ul>
      </details>

      {/* 区块 2：按项目单独设置 */}
      <SettingCard
        title="按项目单独设置"
        ariaLabel="按项目单独设置"
        testId="lp-projects-card"
        extra={
          projects.length > 0 ? (
            <div className="settings-seg" role="group" aria-label="筛选项目">
              <button
                type="button"
                className="chip"
                aria-pressed={!projFilterCustom}
                onClick={() => setProjFilterCustom(false)}
                data-testid="lp-proj-filter-all"
              >
                全部 ({projects.length})
              </button>
              <button
                type="button"
                className="chip"
                aria-pressed={projFilterCustom}
                onClick={() => setProjFilterCustom(true)}
                data-testid="lp-proj-filter-custom"
              >
                仅看单独配置 ({projectOverrideCount})
              </button>
            </div>
          ) : undefined
        }
      >
        {!projects.length ? (
          <div className="lp-empty-box">暂无本地项目。</div>
        ) : !visibleProjects.length ? (
          <div className="lp-empty-box">
            <span>暂无单独配置的项目，当前全部跟随项目默认（{MODE_LABEL[config.defaultMode]}）。</span>
            <button type="button" className="link-btn primary" onClick={() => setProjFilterCustom(false)}>
              查看全部项目
            </button>
          </div>
        ) : (
          visibleProjects.map((proj) => {
            const override = activeProjectOverride(config, proj.id);
            const effective = override ?? config.defaultMode;
            const badgeTone = override ? (effective === "autowrite" ? "is-write" : "is-pinned-read") : "is-default";
            const badgeText = override ? `单独 · ${MODE_LABEL[effective]}` : `跟随默认 · ${MODE_LABEL[effective]}`;
            return (
              <div key={proj.id} className="lp-item-row" data-testid={`lp-proj-row-${proj.id}`}>
                <div className="lp-item-info">
                  <strong>{proj.name}</strong>
                  <code className="lp-item-path" title={proj.path}>{proj.path}</code>
                </div>
                <div className="lp-item-controls">
                  <span className={`lp-badge ${badgeTone}`} data-testid={`lp-proj-badge-${proj.id}`}>{badgeText}</span>
                  <select
                    className="field lp-select"
                    aria-label={`${proj.name} 读写权限`}
                    data-testid={`lp-proj-setting-${proj.id}`}
                    value={override ?? "default"}
                    onChange={(e) => setProjectPermission(proj.id, e.currentTarget.value)}
                  >
                    <option value="default">跟随默认</option>
                    <option value="readonly">只读</option>
                    <option value="autowrite">自动读写</option>
                  </select>
                </div>
              </div>
            );
          })
        )}
      </SettingCard>

      {/* 区块 3：按机器人单独设置 */}
      <SettingCard
        title="按机器人单独设置"
        ariaLabel="按机器人单独设置"
        testId="lp-bots-card"
        extra={
          bots.length > 0 ? (
            <div className="lp-bots-tools">
              <div className="lp-search-box">
                <IconSearch />
                <input
                  id={botSearchId}
                  type="search"
                  value={botSearch}
                  onChange={(e) => setBotSearch(e.target.value)}
                  placeholder="搜索机器人…"
                  aria-label="搜索机器人"
                  autoComplete="off"
                  data-testid="lp-bot-search"
                />
                {botSearch && (
                  <button type="button" className="lp-search-clear" aria-label="清空机器人搜索" onClick={() => setBotSearch("")}>
                    <IconX />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`lp-filter-toggle${botFilterCustom ? " is-active" : ""}`}
                aria-pressed={botFilterCustom}
                onClick={() => setBotFilterCustom((v) => !v)}
                data-testid="lp-bot-filter-custom"
              >
                仅看单独配置 ({botOverrideCount})
              </button>
            </div>
          ) : undefined
        }
      >
        {!bots.length ? (
          <div className="lp-empty-box">暂无本机机器人。</div>
        ) : !visibleBots.length ? (
          <div className="lp-empty-box">
            <span>没有符合筛选条件的机器人。</span>
            <button
              type="button"
              className="link-btn primary"
              onClick={() => {
                setBotSearch("");
                setBotFilterCustom(false);
              }}
            >
              清空筛选
            </button>
          </div>
        ) : (
          visibleBots.map((bot) => {
            const override = config.botOverrides[bot.id] ?? null;
            let badgeTone = "is-default";
            let badgeText = "";
            if (!bot.enabled) {
              badgeText = "已停用";
            } else if (!bot.supported) {
              badgeText = "不支持 · 固定只读";
            } else if (override) {
              badgeTone = override === "autowrite" ? "is-write" : "is-pinned-read";
              badgeText = `单独 · ${MODE_LABEL[override]}`;
            } else if (config.botDefault === "project") {
              badgeText = "跟随项目";
            } else {
              badgeText = `跟随默认 · ${MODE_LABEL[config.botDefault]}`;
            }
            // 不支持自动读写且未保留旧覆盖时禁用；保留旧覆盖时仍允许用户切回「跟随默认」。
            const disabled = (!bot.enabled || !bot.supported) && !override;

            return (
              <div
                key={bot.id}
                className={`lp-item-row${!bot.enabled ? " is-disabled" : ""}`}
                data-testid={`lp-bot-row-${bot.id}`}
              >
                <div className="lp-bot-identity">
                  <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={28} />
                  <div className="lp-item-info">
                    <strong>{bot.name}</strong>
                    <small>{bot.channelNote}</small>
                  </div>
                </div>
                <div className="lp-item-controls">
                  <span className={`lp-badge ${badgeTone}`} data-testid={`lp-bot-badge-${bot.id}`}>{badgeText}</span>
                  <select
                    className="field lp-select"
                    aria-label={`${bot.name} 亲自委托权限`}
                    data-testid={`lp-bot-setting-${bot.id}`}
                    value={override ?? "default"}
                    disabled={disabled}
                    onChange={(e) => setBotPermission(bot.id, e.currentTarget.value)}
                  >
                    <option value="default">跟随默认</option>
                    <option value="readonly">只读</option>
                    <option value="autowrite">自动读写</option>
                  </select>
                </div>
              </div>
            );
          })
        )}
      </SettingCard>
    </div>
  );
}
