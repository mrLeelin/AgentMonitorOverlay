import { useCallback, useEffect, useId, useRef, useState } from "react";
import { GORILLA_GUIDE_URL, normalizeTeamBoardBadge, TEAM_BOARD_BADGE_ROLES, type GorillaBoardProjectColumns, type GorillaCardSelection, type GorillaRobotStatus, type TeamBoardBadgeRole, type TeamBoardBadgeSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { BotAvatar } from "../../bots/BotAvatar.js";
import { SettingCard, SettingField, SettingSwitch } from "../../settings/SettingField.js";
import { teamBoardMessage } from "../../teamtasks/SharedTeamBoard.js";
import { notifyTeamBoardBadgeRefresh } from "./useTeamBoardBadge.js";
import "./board.css";

const BADGE_ROLE_LABEL: Record<TeamBoardBadgeRole, string> = {
  todo: "待办",
  doing: "进行中",
  review: "待验收",
  done: "已完成",
};

function IconRobot() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3v2.2" />
      <circle cx="10" cy="2.4" r="0.9" fill="currentColor" stroke="none" />
      <rect x="3.5" y="5.5" width="13" height="10" rx="2.5" />
      <circle cx="7.6" cy="10.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.4" cy="10.2" r="1" fill="currentColor" stroke="none" />
      <path d="M7.5 13h5" />
      <path d="M2 9.5v2M18 9.5v2" />
    </svg>
  );
}

function IconEye({ visible }: { visible: boolean }) {
  return visible ? (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5Z" />
      <circle cx="10" cy="10" r="2.2" />
    </svg>
  ) : (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3l14 14" />
      <path d="M8.5 5.2A7.7 7.7 0 0 1 10 5c4.7 0 7.5 5 7.5 5a13.4 13.4 0 0 1-2.5 3.1" />
      <path d="M11.6 14.8A7.7 7.7 0 0 1 10 15c-4.7 0-7.5-5-7.5-5a13.4 13.4 0 0 1 2.7-3.3" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 8.4 6.5 11.7 12.8 4.8" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 5v3.5M8 11.2h.01" />
    </svg>
  );
}

function IconTip() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 2.5 11.8 7.5 8.1 8.8 6.8 12.5 3 2.5Z" />
      <path d="M8.8 9.5 12.5 13.2" />
    </svg>
  );
}

export function BoardSettings({ link, enabled, orders, badgeSettings, pendingCard, session: controlledSession, onConnected, onStatus }: {
  link: HostLink;
  enabled: boolean | undefined;
  orders: boolean;
  badgeSettings?: TeamBoardBadgeSettings;
  pendingCard?: GorillaCardSelection;
  session?: "ready" | "login" | "unavailable";
  onConnected?(status: GorillaRobotStatus): void;
  onStatus(status: GorillaRobotStatus): void;
}) {
  const id = useId();
  const [status, setStatus] = useState<GorillaRobotStatus | null>(null);
  const [changingKey, setChangingKey] = useState(false);
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState("");
  const [shownEnabled, setShownEnabled] = useState(enabled);
  const [badge, setBadge] = useState<TeamBoardBadgeSettings>(() => normalizeTeamBoardBadge(badgeSettings));
  const [badgeBusy, setBadgeBusy] = useState(false);
  const [badgeError, setBadgeError] = useState("");
  const [boardColumns, setBoardColumns] = useState<GorillaBoardProjectColumns[] | null>(null);
  const [columnsLoading, setColumnsLoading] = useState(false);
  const [columnsError, setColumnsError] = useState("");
  const [expandedBoards, setExpandedBoards] = useState<Record<string, boolean>>({});
  const [localSession, setLocalSession] = useState<"ready" | "login" | "unavailable">();
  const session = controlledSession ?? localSession;
  const pending = useRef(false);
  useEffect(() => setShownEnabled(enabled), [enabled]);
  useEffect(() => setBadge(normalizeTeamBoardBadge(badgeSettings)), [badgeSettings]);

  const loadBoardColumns = useCallback(async () => {
    const api = window.amo?.teamGorilla;
    if (!api?.badgeSummary) return;
    setColumnsLoading(true);
    setColumnsError("");
    try {
      const summary = await api.badgeSummary({ settings: badge, robotId: status?.robot?.id ?? null });
      if (summary.status === "ready") {
        setBoardColumns(summary.projects);
      } else if (summary.status === "login") {
        setBoardColumns([]);
        setColumnsError("请先登录猩球办公后再读取看板列。");
      } else {
        setColumnsError("暂时无法读取猩球看板列，请稍后重试。");
      }
    } catch (cause) {
      setColumnsError(teamBoardMessage(cause));
    } finally {
      setColumnsLoading(false);
    }
  }, [badge, status?.robot?.id]);

  useEffect(() => {
    if (!orders || session !== "ready" || !window.amo?.teamGorilla?.badgeSummary) return;
    void loadBoardColumns();
  }, [orders, session]);

  async function saveBadge(next: TeamBoardBadgeSettings) {
    const prev = badge;
    setBadge(next);
    setBadgeBusy(true);
    setBadgeError("");
    try {
      const updated = await call(link, "PUT /api/settings", {}, { teamBoardBadge: next });
      if (updated.teamBoardBadge) setBadge(normalizeTeamBoardBadge(updated.teamBoardBadge));
      notifyTeamBoardBadgeRefresh();
    } catch (cause) {
      setBadge(prev);
      setBadgeError(teamBoardMessage(cause));
    } finally {
      setBadgeBusy(false);
    }
  }

  function toggleBadgeRole(role: TeamBoardBadgeRole) {
    const has = badge.roles.includes(role);
    const nextRoles = has
      ? badge.roles.filter((r) => r !== role)
      : TEAM_BOARD_BADGE_ROLES.filter((r) => r === role || badge.roles.includes(r));
    void saveBadge({ ...badge, roles: nextRoles });
  }

  function toggleProjectColumn(project: GorillaBoardProjectColumns, columnId: string) {
    const hasCustom = Object.prototype.hasOwnProperty.call(badge.projectColumns, project.id);
    const base = hasCustom
      ? (badge.projectColumns[project.id] ?? [])
      : project.columns.filter((c) => c.role && badge.roles.includes(c.role as TeamBoardBadgeRole)).map((c) => c.id);
    const nextCols = base.includes(columnId) ? base.filter((c) => c !== columnId) : [...base, columnId];
    void saveBadge({ ...badge, projectColumns: { ...badge.projectColumns, [project.id]: nextCols } });
  }

  function resetProjectColumns(projectId: string) {
    if (!Object.prototype.hasOwnProperty.call(badge.projectColumns, projectId)) return;
    const nextMap = { ...badge.projectColumns };
    delete nextMap[projectId];
    void saveBadge({ ...badge, projectColumns: nextMap });
  }

  useEffect(() => {
    let live = true;
    setStatus(null);
    void call(link, "GET /api/team-board/gorilla/status").then(
      (result) => { if (live) { setStatus(result); onStatus(result); } },
      (cause) => { if (live) { setStatus({ robot: null, projects: [], error: teamBoardMessage(cause) }); setError(teamBoardMessage(cause)); } },
    );
    return () => { live = false; };
  }, [link, onStatus]);

  useEffect(() => {
    if (controlledSession !== undefined) return;
    const api = window.amo?.teamGorilla;
    if (!api) return;
    let live = true;
    const refresh = () => void api.checkSession().then((value) => { if (live) setLocalSession(value); }, () => { if (live) setLocalSession("unavailable"); });
    refresh();
    const off = api.onSignInClosed(refresh);
    return () => { live = false; off(); };
  }, [controlledSession]);

  async function toggle(next: boolean) {
    setShownEnabled(next);
    setToggleBusy(true);
    setToggleError("");
    try { await call(link, "PUT /api/settings", {}, { teamTasksEnabled: next }); }
    catch (cause) { setShownEnabled(enabled); setToggleError(teamBoardMessage(cause)); }
    finally { setToggleBusy(false); }
  }

  async function submitKey() {
    const trimmed = key.trim();
    if (!trimmed || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await call(link, "POST /api/team-board/gorilla/connect", {}, { key: trimmed });
      setStatus(next);
      onStatus(next);
      setKey("");
      setShowKey(false);
      setChangingKey(false);
      setNotice(next.robot ? `已连接并自动保存 · ${next.robot.name}` : "已自动保存钥匙。");
      notifyTeamBoardBadgeRefresh();
      onConnected?.(next);
    } catch (cause) {
      setError(teamBoardMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const connected = !!status?.robot;
  const enteringKey = status !== null && (!connected || changingKey);
  const keyInputId = `${id}-key`;
  const openGuide = window.amo?.openExternal
    ? () => { void window.amo?.openExternal?.(GORILLA_GUIDE_URL).catch(() => undefined); }
    : undefined;

  return (
    <div className="gorilla-settings gorilla-platform-fields">
        {orders && <SettingCard title="团队任务">
          <SettingField label="在左栏显示团队任务" htmlFor={`${id}-enabled`} hint="关闭后暂停自动接单，保留连接、分配规则和原单关联。">
            <SettingSwitch id={`${id}-enabled`} testId="feature-teamtasks" checked={shownEnabled === true} disabled={enabled === undefined || toggleBusy} onChange={(next) => void toggle(next)} />
          </SettingField>
          {toggleError && <p className="form-error" role="alert">{toggleError}</p>}
        </SettingCard>}
        {orders && <SettingCard title="左栏数字红点">
          <SettingField label="显示未处理任务数" htmlFor={`${id}-badge-enabled`} hint="在左栏「团队任务」图标上显示合并后的红色数字角标，悬停可看各自数量。">
            <SettingSwitch id={`${id}-badge-enabled`} testId="team-badge-enabled" checked={badge.enabled} disabled={badgeBusy} onChange={(next) => void saveBadge({ ...badge, enabled: next })} />
          </SettingField>
          <SettingField label="统计对象" hint={status?.robot ? `「我的机器人」统计当前连接的 ${status.robot.name}。` : "「我的机器人」需要先在下方连接猩球机器人钥匙。"}>
            <div className="gorilla-badge-checks">
              <label className="gorilla-badge-check">
                <input type="checkbox" checked={badge.includeMine} disabled={badgeBusy} onChange={(e) => void saveBadge({ ...badge, includeMine: e.target.checked })} />
                <span>我的</span>
              </label>
              <label className="gorilla-badge-check">
                <input type="checkbox" checked={badge.includeRobot} disabled={badgeBusy} onChange={(e) => void saveBadge({ ...badge, includeRobot: e.target.checked })} />
                <span>我的机器人{status?.robot ? `（${status.robot.name}）` : ""}</span>
              </label>
            </div>
          </SettingField>
          <SettingField label="默认统计列" hint="未单独配置自定义列的看板，按这里勾选的列类型统计。">
            <div className="gorilla-badge-chips">
              {TEAM_BOARD_BADGE_ROLES.map((role) => {
                const active = badge.roles.includes(role);
                return (
                  <button key={role} type="button" className={`gorilla-badge-chip${active ? " is-active" : ""}`} aria-pressed={active} disabled={badgeBusy}
                    data-testid={`team-badge-role-${role}`} onClick={() => toggleBadgeRole(role)}>
                    {BADGE_ROLE_LABEL[role]}
                  </button>
                );
              })}
            </div>
          </SettingField>
          <div className="gorilla-badge-boards">
            <div className="gorilla-badge-boards-head">
              <div>
                <strong>按看板自定义列</strong>
                <span>看板列为自定义名称、没有标准「待办 / 进行中」时，可在这里逐个勾选要计入红点的列。</span>
              </div>
              {window.amo?.teamGorilla?.badgeSummary && (
                <button type="button" className="btn-ghost small" disabled={columnsLoading} onClick={() => void loadBoardColumns()}>
                  {columnsLoading ? "读取中…" : "刷新列列表"}
                </button>
              )}
            </div>
            {columnsError && <p className="form-error" role="alert">{columnsError}</p>}
            {!window.amo?.teamGorilla?.badgeSummary && (
              <p className="gorilla-badge-empty">请在 AMO Studio 桌面客户端中读取猩球看板列。</p>
            )}
            {window.amo?.teamGorilla?.badgeSummary && !columnsLoading && boardColumns && boardColumns.length === 0 && !columnsError && (
              <p className="gorilla-badge-empty">当前账号下没有可见的猩球看板。</p>
            )}
            {boardColumns && boardColumns.length > 0 && (
              <ul className="gorilla-badge-board-list" aria-label="猩球看板自定义列配置">
                {boardColumns.map((project) => {
                  const hasCustom = Object.prototype.hasOwnProperty.call(badge.projectColumns, project.id);
                  const selectedIds = hasCustom
                    ? (badge.projectColumns[project.id] ?? [])
                    : project.columns.filter((c) => c.role && badge.roles.includes(c.role as TeamBoardBadgeRole)).map((c) => c.id);
                  const expanded = !!expandedBoards[project.id];
                  const summaryText = hasCustom
                    ? (selectedIds.length === 0 ? "已忽略此看板" : `自定义 · 已选 ${selectedIds.length} 列`)
                    : "跟随默认规则";
                  return (
                    <li key={project.id} className="gorilla-badge-board-item" data-testid={`team-badge-board-${project.id}`}>
                      <div className="gorilla-badge-board-row">
                        <div className="gorilla-badge-board-meta">
                          <strong>{project.name}</strong>
                          <span className={hasCustom ? "is-custom" : undefined}>{summaryText}</span>
                        </div>
                        <div className="gorilla-badge-board-actions">
                          {hasCustom && (
                            <button type="button" className="gorilla-link-btn" disabled={badgeBusy} onClick={() => resetProjectColumns(project.id)}>
                              恢复默认
                            </button>
                          )}
                          <button type="button" className="btn-ghost small" aria-expanded={expanded}
                            onClick={() => setExpandedBoards((prev) => ({ ...prev, [project.id]: !prev[project.id] }))}>
                            {expanded ? "收起" : "选列"}
                          </button>
                        </div>
                      </div>
                      {expanded && (
                        <div className="gorilla-badge-col-list">
                          {project.columns.length === 0 ? (
                            <span className="gorilla-badge-empty">该看板暂无列信息</span>
                          ) : project.columns.map((col) => {
                            const checked = selectedIds.includes(col.id);
                            const roleTag = col.role && col.role in BADGE_ROLE_LABEL ? BADGE_ROLE_LABEL[col.role as TeamBoardBadgeRole] : null;
                            return (
                              <label key={col.id} className={`gorilla-badge-col${checked ? " is-checked" : ""}`}>
                                <input type="checkbox" checked={checked} disabled={badgeBusy} onChange={() => toggleProjectColumn(project, col.id)} />
                                <span>{col.name}</span>
                                {roleTag && roleTag !== col.name && <small>{roleTag}</small>}
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {badgeError && <p className="form-error" role="alert">{badgeError}</p>}
        </SettingCard>}
        {pendingCard && (
          <div className="gorilla-pending-banner" role="status">
            <strong>连接后继续派工</strong>
            <span>{pendingCard.key} {pendingCard.title}</span>
          </div>
        )}

        <section className="gorilla-robot-card" aria-labelledby={`${id}-connection`}>
          <div className="gorilla-robot-card-head">
            <h3 id={`${id}-connection`}>猩球机器人</h3>
            <span className="gorilla-status-pill" data-state={!status && !error ? "loading" : connected ? "connected" : "disconnected"}>
              {!status && !error ? "正在读取" : connected ? "已连接" : "未连接"}
            </span>
          </div>

          {!status && !error && (
            <div className="gorilla-skeleton" role="status" aria-label="正在读取连接状态">
              <span className="gorilla-skeleton-avatar" />
              <span className="gorilla-skeleton-lines">
                <span className="gorilla-skeleton-line" />
                <span className="gorilla-skeleton-line short" />
              </span>
            </div>
          )}

          {status?.robot && (
            <div className="gorilla-robot-identity">
              <div className="gorilla-robot-meta">
                <BotAvatar botId={null} name={status.robot.name} size={34} />
                <div className="gorilla-robot-copy">
                  <strong>{status.robot.name}</strong>
                  <span>本机凭据已加密保存 · 单钥匙连接</span>
                </div>
              </div>
              {!changingKey && (
                <button
                  type="button"
                  className="btn-ghost small gorilla-replace-btn"
                  disabled={busy}
                  onClick={() => { setError(""); setNotice(""); setChangingKey(true); }}
                >
                  更换钥匙
                </button>
              )}
            </div>
          )}

          {status?.robot && !changingKey && status.projects.length > 0 && (
            <div className="gorilla-projects-shelf">
              <div className="gorilla-projects-label">
                <span>已授权看板</span>
                <span className="gorilla-projects-count">{status.projects.length}</span>
              </div>
              <ul className="gorilla-project-tags" aria-label="已授权的猩球看板">
                {status.projects.map((project) => (
                  <li key={project.id} className="gorilla-project-tag">{project.name}</li>
                ))}
              </ul>
            </div>
          )}

          {enteringKey && (
            <form
              className="gorilla-key-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submitKey();
              }}
            >
              <div className="gorilla-field-head">
                <label className="gorilla-field-label" htmlFor={keyInputId}>机器人钥匙</label>
                {openGuide && (
                  <button type="button" className="gorilla-link-btn" onClick={openGuide}>
                    获取钥匙说明
                  </button>
                )}
              </div>
              <div className="gorilla-key-input-wrap">
                <input
                  id={keyInputId}
                  className="field gorilla-key-input"
                  type={showKey ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  placeholder="gbk_…"
                  disabled={busy}
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                />
                <button
                  type="button"
                  className="gorilla-key-toggle"
                  aria-label={showKey ? "隐藏钥匙" : "显示钥匙"}
                  aria-pressed={showKey}
                  disabled={busy}
                  onClick={() => setShowKey((visible) => !visible)}
                >
                  <IconEye visible={showKey} />
                </button>
              </div>
              <p className="gorilla-key-hint">在猩球看板左下角「连接机器人」获取钥匙，验证通过后自动保存。</p>
              <div className="gorilla-key-actions">
                {changingKey && (
                  <button
                    type="button"
                    className="btn-ghost small"
                    disabled={busy}
                    onClick={() => { setKey(""); setShowKey(false); setError(""); setChangingKey(false); }}
                  >
                    取消
                  </button>
                )}
                <button type="submit" className="btn-primary small" disabled={busy || !key.trim()}>
                  {busy ? "正在验证…" : connected ? "更新钥匙" : "连接机器人"}
                </button>
              </div>
            </form>
          )}
        </section>

        {(error || status?.error) && (
          <div className="gorilla-feedback gorilla-feedback-error" role="alert">
            <IconAlert />
            <span>{error || status?.error}</span>
          </div>
        )}

        {notice && (
          <div className="gorilla-feedback gorilla-feedback-success" role="status">
            <IconCheck />
            <span>{notice}</span>
          </div>
        )}

        {window.amo?.teamGorilla && <SettingCard title="看板网页登录">
          <SettingField label={session === "ready" ? "已登录" : session === "login" ? "未登录" : session === "unavailable" ? "暂时无法检查登录" : "检查登录中…"} hint={orders ? "打开原单、指派和编辑看板时使用你的猩球账号。" : "使用你的猩球账号管理看板连接。"}>
            {session === "ready"
              ? <span className="gorilla-status-pill" data-state="connected">登录态有效</span>
              : session !== undefined && <button type="button" className="btn-ghost small" onClick={() => { void window.amo?.teamGorilla?.signIn().catch((cause) => setError(teamBoardMessage(cause))); }}>登录猩球办公</button>}
          </SettingField>
        </SettingCard>}

        {orders && <p className="gorilla-dispatch-tip">
          <IconTip />
          <span>在看板卡片右键选择「交给 AMO Bot」，即可按单选择接单机器人、本地项目与独立工作树。</span>
        </p>}
    </div>
  );
}
