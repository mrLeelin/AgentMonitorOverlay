import { movableDialog } from "../../lib/dialogMove.js";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isCommon, manualAssignment, type BotAutoIntake, type GorillaRobotStatus, type IntakeAssignment, type IntakeCenter, type IntakeCenterView, type IntakeScope, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { DEFAULT_BOARD_REPLIES, type BoardReplySettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { onHostEvent, onHostReconnect } from "../../host/events.js";
import { BotAvatar } from "../../bots/BotAvatar.js";
import { IconPlus } from "../../chat/icons.js";
import { SettingSwitch } from "../../settings/SettingField.js";
import { useSettings } from "../../settings/useSettings.js";
import { workbenchEntries } from "../../shell/entries.js";
import { teamBoardMessage } from "../../teamtasks/SharedTeamBoard.js";
import { revealAttention } from "./navigation.js";
import "./intake.css";

type BoardPage = "connection" | "rules" | "dispatch" | "replies";

function ReplySettings({ link }: { link: HostLink }) {
  const [settings, setSettings] = useState<BoardReplySettings>();
  const [editing, setEditing] = useState<{ key: string; value: string }>();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const pending = useRef<BoardReplySettings | null>(null);
  const saving = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  async function flush() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (saving.current || !pending.current) return;
    saving.current = true;
    try {
      while (pending.current) {
        if (!workbenchEntries(useSettings.peek(link)).orders) {
          pending.current = null;
          break;
        }
        const next = pending.current;
        pending.current = null;
        try {
          await call(link, "PUT /api/team-board/reply-settings", {}, next);
          setError("");
          if (!pending.current) setMessage("已自动保存");
        } catch (cause) {
          if (!pending.current) {
            pending.current = next;
            setMessage("");
            setError(teamBoardMessage(cause));
            return;
          }
        }
        if (timer.current !== undefined) break;
      }
    } finally { saving.current = false; }
  }

  useEffect(() => {
    let live = true;
    void call(link, "GET /api/team-board/reply-settings").then((value) => {
      if (live) setSettings(value);
    }, (cause) => { if (live) setError(teamBoardMessage(cause)); });
    return () => { live = false; if (timer.current !== undefined) void flush(); };
  }, [link]);

  function update(next: BoardReplySettings, delay = false) {
    setSettings(next);
    setMessage("正在保存…");
    setError("");
    pending.current = next;
    window.clearTimeout(timer.current);
    if (delay) timer.current = window.setTimeout(() => void flush(), 350);
    else void flush();
  }

  if (!settings) return <p role="status">{error || "正在读取评论设置…"}</p>;
  return <section className="gc-section" aria-label="自动读取评论">
    <div className="gc-section-head"><h2>自动读取评论</h2><span>回复范围仅影响新提问。</span></div>
    <div className="gc-card">
      <label className="gc-row">
        <span className="gc-row-label"><strong>提问和回复人</strong><span>{settings.recipient === "all"
          ? "在原单公开提问，所有人都能回复。忽略机器人评论。"
          : settings.recipient === "creator" ? "只 @ 工单创建人并读取其回复。" : "只 @ 验收人并读取其回复。"}</span></span>
        <select className="field" style={{ width: "auto" }} aria-label="提问和回复人" value={settings.recipient}
          onChange={(event) => update({ ...settings, recipient: event.target.value as BoardReplySettings["recipient"] })}>
          <option value="reviewer">验收人</option><option value="all">所有人</option><option value="creator">仅工单创建人</option>
        </select>
      </label>
      {(["pollSeconds", "mergeSeconds"] as const).map((key) => {
        const poll = key === "pollSeconds";
        const title = poll ? "检查间隔" : "合并回复等待时间";
        return <label className="gc-row" key={key}>
          <span className="gc-row-label"><strong>{title}</strong><span>{poll ? "与自动接单共用，可设 5 至 600 秒。" : "从第一条回复起算，可设 0 至 600 秒。填 0 表示不等待。"}</span></span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><input className="field" style={{ width: 86 }} aria-label={title} type="number" required min={poll ? 5 : 0} max={600}
            value={editing?.key === key ? editing.value : settings[key]} onChange={(event) => {
              const input = event.currentTarget;
              setEditing({ key, value: input.value });
              if (input.validity.valid) update({ ...settings, [key]: input.valueAsNumber }, true);
            }} onBlur={() => {
              setEditing(undefined);
              void flush();
            }} />秒</span>
        </label>;
      })}
      <div className="gc-sub-band gc-sub-inline">
        <button type="button" className="btn-ghost small" onClick={() => update(DEFAULT_BOARD_REPLIES)}>恢复默认值</button>
        <span role="status">{message}</span>
      </div>
    </div>
    {error && <p className="form-error" role="alert">{error} <button className="btn-ghost small" onClick={() => void flush()}>重试</button></p>}
  </section>;
}
type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "warn"; text: string } | { kind: "error"; text: string };

const toggleId = (ids: string[], id: string) => ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
const splitWords = (raw: string) => [...new Set(raw.split(/[,，、;；\n]+/u).map((item) => item.trim()).filter(Boolean))];
const newScope = (id: string, defaultWorkspaceId = ""): IntakeScope => ({
  id, workspaceId: defaultWorkspaceId, conditions: { enabled: true, projectIds: [], requesters: [], keywords: [] },
});

function validateIntake(settings: IntakeCenter, workspaces: readonly Workspace[]): string | null {
  if (settings.enabled && !settings.scopes.length) return "请先添加至少 1 条接单范围";
  for (const scope of settings.scopes) {
    if (!scope.workspaceId || !workspaces.some((w) => w.id === scope.workspaceId && !w.archivedAt && !isCommon(w))) {
      return "请为接单范围选择可用的本地项目";
    }
    const assignment = settings.assignments.find((a) => a.scopeId === scope.id);
    for (const [index, route] of (assignment?.routes ?? []).entries()) {
      if (!route.keywords.length) return `请填写分流规则 ${index + 1} 的标题关键词`;
      if (!route.botId) return `请为分流规则 ${index + 1} 选择主控`;
    }
    if (assignment?.fallback === "fixed" && !assignment.botId) return "请为固定主控分配选择一个主控 Bot";
    if (assignment?.fallback === "smart") {
      if (!assignment.dispatcherBotId) return "请为智能分配选择调度机器人";
      if (!assignment.candidateBotIds.length) return "请为智能分配选择至少 1 个候选主控";
    }
  }
  return null;
}

function Branches({ link, workspaceId, rule, update, conflict }: {
  conflict: boolean;
  link: HostLink; workspaceId: string; rule: BotAutoIntake; update(fields: Partial<BotAutoIntake>, immediate?: boolean): void;
}) {
  const [branches, setBranches] = useState<string[] | null>();
  useEffect(() => {
    let live = true;
    void call(link, "GET /api/workspaces/:id/git-options", { id: workspaceId }).then(({ git }) => {
      if (live) setBranches(git?.branches.filter((name) => !name.startsWith("amo/review/")) ?? null);
    }, () => { if (live) setBranches(null); });
    return () => { live = false; };
  }, [link, workspaceId]);
  const delivery = rule.delivery;
  const branch = delivery?.branch ?? rule.startBranch;
  const label = delivery ? "验收分支" : "起始分支";
  const issue = rule.projectIds.length !== 1 ? "请先在上方选择一个猩球项目。"
    : conflict ? "这个猩球项目已有验收分支，请在原规则中修改。"
    : !branch ? "先选择固定的起始分支，再开启推送。"
    : !branches?.includes(branch) ? "请确认本地分支可用。"
    : rule.allowCardBranch ? "先关闭工单说明指定分支，避免工单改变推送目标。" : null;
  return <>
    <div className="gc-row">
      <div className="gc-row-label">
        <strong>{label}</strong>
        {delivery && <p>同时用作起始分支</p>}
        {branches === null && <p className="gc-warn">无法读取本地分支，请检查默认项目</p>}
      </div>
      <div className="intake-select-wrap">
        <select className="field" aria-label={label} value={branch ?? ""} disabled={!branches}
          onChange={(event) => {
            const name = event.currentTarget.value;
            update({ startBranch: name || undefined, delivery: delivery && { ...delivery, branch: name } }, true);
          }}>
          {!delivery && <option value="">跟随项目当前分支（HEAD）</option>}
          {branch && !branches?.includes(branch) && <option disabled value={branch}>{branch}{branches ? "（已不存在）" : ""}</option>}
          {branches?.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
        </select>
      </div>
    </div>
    {!delivery && <div className="gc-row">
      <div className="gc-row-label">
        <strong>允许工单说明指定分支</strong>
        <p>说明中单独一行「起始分支：release/1.0」优先；分支无效、重复或不存在时不接单</p>
      </div>
      <SettingSwitch ariaLabel="允许工单说明指定分支" checked={!!rule.allowCardBranch} onChange={(allowCardBranch) => update({ allowCardBranch }, true)} />
    </div>}
    <div className="gc-row">
      <div className="gc-row-label">
        <strong>推送到验收分支</strong>
        <p>{issue ?? <>有代码改动时，验证通过后推送到 <code className="intake-target">origin/{branch}</code>，再提交猩球审核。请确保远端分支已存在。</>}</p>
      </div>
      <SettingSwitch ariaLabel="推送到验收分支" checked={!!delivery} disabled={!delivery && !!issue}
        onChange={(enabled) => update({ delivery: enabled && branch ? { branch, mode: "manual" } : undefined }, true)} />
    </div>
    {delivery && <div className="gc-sub-band intake-delivery">
      <fieldset>
        <legend>推送前的 Studio 验收</legend>
        {(["manual", "auto"] as const).map((mode) => <label key={mode}>
          <input type="radio" name="delivery-mode" checked={delivery.mode === mode}
            onChange={() => update({ delivery: { ...delivery, mode } }, true)} />
          <span>{mode === "manual" ? "人工验收" : "自动核验"}</span>
        </label>)}
      </fieldset>
      <span>{delivery.mode === "auto" ? "全部验收项通过且验证证据齐全时自动交付，否则转人工验收。" : "由你在 Studio 确认后，才会合入并推送。"}</span>
      <span>启用本规则后，该猩球项目的手动接单也使用此分支和独立工作树。暂停自动接单不影响绑定。</span>
    </div>}
  </>;
}

function BotSelect({ ariaLabel, placeholder, value, options, missingLabel, avatarOf, disabled, required, name, className, onChange }: {
  ariaLabel: string;
  placeholder: string;
  value?: string;
  options: readonly { id: string; name: string }[];
  missingLabel?: string;
  avatarOf: (id: string) => string | null | undefined;
  disabled?: boolean;
  required?: boolean;
  name?: string;
  className?: string;
  onChange?: (id: string) => void;
}) {
  const [uncontrolled, setUncontrolled] = useState(value ?? "");
  const currentId = value !== undefined ? value : uncontrolled;
  const selected = options.find((b) => b.id === currentId);
  const label = selected?.name ?? (currentId && missingLabel ? missingLabel : placeholder);
  return <select
    name={name}
    required={required}
    aria-label={ariaLabel}
    className={`field gorilla-bot-select${className ? ` ${className}` : ""}`}
    value={currentId}
    disabled={disabled}
    onChange={(event) => {
      const next = event.target.value;
      if (value === undefined) setUncontrolled(next);
      onChange?.(next);
    }}
    onKeyDown={(event) => { if (event.key === "Escape" && event.currentTarget.matches(":open")) event.stopPropagation(); }}
  >
    <button type="button" title={label}>
      {selected && <BotAvatar botId={selected.id} name={selected.name} avatar={avatarOf(selected.id)} size={20} />}
      <span className="gorilla-bot-name">{label}</span>
    </button>
    <option value="" disabled={required}>{placeholder}</option>
    {currentId && !selected && missingLabel && <option value={currentId} disabled>{missingLabel}</option>}
    {options.map((bot) => <option key={bot.id} value={bot.id} title={bot.name}>
      <BotAvatar botId={bot.id} name={bot.name} avatar={avatarOf(bot.id)} size={20} />
      <span className="gorilla-bot-name">{bot.name}</span>
    </option>)}
  </select>;
}

export function IntakeSettings({ link, active, page, onPage, board, teamTasksEnabled, workspaces, connectionPanel, attentionId }: {
  attentionId?: string;
  link: HostLink;
  active: boolean;
  page: BoardPage;
  onPage(page: BoardPage): void;
  board?: GorillaRobotStatus;
  teamTasksEnabled?: boolean;
  workspaces: readonly Workspace[];
  connectionPanel: ReactNode;
}) {
  const [view, setView] = useState<IntakeCenterView>();
  const [studioBots, setStudioBots] = useState<StudioBot[]>([]);
  const [draft, setDraft] = useState<IntakeCenter>();
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });

  const revisionRef = useRef("");
  const refreshRef = useRef<() => void>(undefined);
  const savingRef = useRef<IntakeCenter | null>(null);
  const unconfirmed = useRef<IntakeCenter | null>(null);
  const queuedRef = useRef<IntakeCenter | null>(null);
  // Only the latest draft can replace the form. An unfinished route is kept locally during a previous save.
  const unsaved = useRef<IntakeCenter | null>(null);
  const debounceRef = useRef<number | undefined>(undefined);
  const fadeRef = useRef<number | undefined>(undefined);
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      unsaved.current = null;
      unconfirmed.current = null;
      queuedRef.current = null;
      window.clearTimeout(debounceRef.current);
      window.clearTimeout(fadeRef.current);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    let live = true, reading = false, refreshAgain = false;
    async function refresh() {
      if (!live) return;
      if (reading) { refreshAgain = true; return; }
      if (savingRef.current || debounceRef.current !== undefined) return;
      reading = true;
      try {
        const revision = revisionRef.current, sent = unconfirmed.current;
        const next = await call(link, "GET /api/team-board/intake-center");
        if (!live || refreshAgain || revision !== revisionRef.current || sent !== unconfirmed.current || savingRef.current || debounceRef.current !== undefined) return;
        // An arriving ticket must not replace a rule the person is still correcting.
        setView(next);
        if (sent) {
          unconfirmed.current = null;
          if (JSON.stringify(next.settings) === JSON.stringify(sent)) confirmSave(sent, next);
          else if (next.revision !== revisionRef.current) {
            queuedRef.current = null;
            const text = "接单设置或机器人已变化，请重新加载后再保存。";
            setSaveState({ kind: "error", text });
            setError(text);
            return;
          }
          return flushQueued();
        }
        if (unsaved.current) return;
        revisionRef.current = next.revision;
        setDraft(next.settings);
      } catch (cause) { if (live && !refreshAgain) setError(teamBoardMessage(cause)); }
      finally {
        reading = false;
        if (refreshAgain) { refreshAgain = false; void refresh(); }
      }
    }
    refreshRef.current = refresh;
    const offEvent = onHostEvent(event => { if (event.type === "gorilla.intake.changed") void refresh(); });
    const offReconnect = onHostReconnect(() => void refresh());
    void refresh();
    void call(link, "GET /api/bots").then((list) => { if (live) setStudioBots(list); }, () => undefined);
    // Poll as a fallback only. A slow response should not be discarded on every timer tick.
    const timer = window.setInterval(() => { if (!reading) void refresh(); }, 5000);
    return () => {
      live = false;
      refreshRef.current = undefined;
      offEvent();
      offReconnect();
      window.clearInterval(timer);
    };
  }, [link, active]);

  useEffect(() => {
    if (!drawerId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setDrawerId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [drawerId]);

  function confirmSave(sent: IntakeCenter, next: IntakeCenterView) {
    // The last edit may have returned to the value already acknowledged by the Host.
    if (queuedRef.current && JSON.stringify(queuedRef.current) === JSON.stringify(sent)) {
      sent = queuedRef.current;
      queuedRef.current = null;
    }
    revisionRef.current = next.revision;
    setView(next);
    setError("");
    if (unsaved.current !== sent) {
      const issue = unsaved.current && validateIntake(unsaved.current, workspacesRef.current);
      if (issue) setSaveState({ kind: "warn", text: issue });
      return;
    }
    unsaved.current = null;
    setDraft(next.settings);
    setSaveState({ kind: "saved" });
    window.clearTimeout(fadeRef.current);
    fadeRef.current = window.setTimeout(() => setSaveState((prev) => prev.kind === "saved" ? { kind: "idle" } : prev), 2000);
  }

  function flushQueued() {
    const queued = queuedRef.current;
    queuedRef.current = null;
    if (queued) void flushSave(queued);
  }

  async function flushSave(nextSettings: IntakeCenter) {
    if (!mounted.current) return;
    const issue = validateIntake(nextSettings, workspacesRef.current);
    if (issue) {
      setSaveState({ kind: "warn", text: issue });
      return;
    }
    if (savingRef.current || unconfirmed.current) {
      queuedRef.current = nextSettings;
      return;
    }
    savingRef.current = nextSettings;
    if (unsaved.current === nextSettings) setSaveState({ kind: "saving" });
    setError("");
    try {
      const next = await call(link, "PUT /api/team-board/intake-center", {}, { revision: revisionRef.current, settings: nextSettings }).catch(async cause => {
        // A dropped response does not mean the write failed. Only adopt the revision of our exact write.
        const live = await call(link, "GET /api/team-board/intake-center").catch(() => null);
        if (!mounted.current) throw cause;
        if (!live) {
          // Reconcile on reconnect before sending a subsequent pause or reassignment with a stale revision.
          unconfirmed.current = nextSettings;
          throw cause;
        }
        if (JSON.stringify(live.settings) === JSON.stringify(nextSettings)) return live;
        setView(live);
        throw cause;
      });
      if (mounted.current) confirmSave(nextSettings, next);
    } catch (cause) {
      if (!mounted.current || queuedRef.current && !unconfirmed.current) return;
      const message = teamBoardMessage(cause);
      setSaveState({ kind: "error", text: message });
      setError(message);
    } finally {
      savingRef.current = null;
      // A later unfinished edit must not cancel an already queued valid choice or an undo.
      if (!unconfirmed.current) flushQueued();
    }
  }

  function mutate(updater: (prev: IntakeCenter) => IntakeCenter, immediate = true) {
    const base = unsaved.current ?? draft ?? view?.settings;
    if (!base) return;
    const next = updater(base);
    unsaved.current = next;
    setDraft(next);
    window.clearTimeout(debounceRef.current);
    debounceRef.current = undefined;
    setError("");
    const issue = validateIntake(next, workspacesRef.current);
    if (issue) return setSaveState({ kind: "warn", text: issue });
    setSaveState({ kind: "saving" });
    if (immediate) void flushSave(next);
    else debounceRef.current = window.setTimeout(() => {
      debounceRef.current = undefined;
      void flushSave(next);
    }, 420);
  }

  async function assignPending(id: string, botId: string) {
    if (!view || !botId) return;
    setBusy(true);
    setError("");
    try {
      // Assignment does not save the form. Its response can reflect a different window's configuration.
      await call(link, "POST /api/team-board/intake-center/assign", {}, { id, revision: revisionRef.current, botId });
      setView(current => current && { ...current, pending: current.pending.filter(entry => entry.id !== id) });
      // Invalidate an earlier read even if the change event was missed during a reconnect.
      refreshRef.current?.();
    } catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  }

  const projects = workspaces.filter((w) => !w.archivedAt && !isCommon(w));
  const settings = draft ?? view?.settings;
  const scopes = settings?.scopes ?? [];
  const assignments = settings?.assignments ?? [];
  const bots = view?.bots ?? [];
  const avatarOf = (id: string) => studioBots.find((b) => b.id === id)?.avatar;
  const pending = view?.pending ?? [];
  const lastCheck = view?.lastCheck;

  const fromName = (ids: string[]) => ids.map((id) => board?.projects.find((p) => p.id === id)?.name ?? id).join("、") || "全部看板";
  const toName = (workspaceId: string) => projects.find((p) => p.id === workspaceId)?.name ?? "未选本地项目";
  const scopeSummary = (s: IntakeScope) => `${fromName(s.conditions.projectIds)} → ${toName(s.workspaceId)}`;
  const assignBadge = (scopeId: string) => {
    const a = assignments.find((item) => item.scopeId === scopeId) ?? manualAssignment(scopeId);
    if (a.fallback === "fixed") {
      const bot = bots.find((b) => b.id === a.botId);
      return bot
        ? <span className="intake-pill accent"><BotAvatar botId={bot.id} name={bot.name} avatar={avatarOf(bot.id)} size={16} /><span>固定：{bot.name}</span></span>
        : <span className="intake-pill accent">固定主控（未选）</span>;
    }
    if (a.fallback === "smart") return <span className="intake-pill accent">智能分配（{a.candidateBotIds.length} 候选）</span>;
    return <span className="intake-pill accent">人工分配</span>;
  };

  const enabled = !!view?.settings.enabled && !!board?.robot && !!teamTasksEnabled;
  const latestSettings = () => queuedRef.current ?? savingRef.current ?? unconfirmed.current ?? view?.settings;
  const canPause = !!latestSettings()?.enabled;
  const inFlight = savingRef.current ?? unconfirmed.current;
  const changing = !!board?.robot && !!teamTasksEnabled && (canPause !== enabled || !!inFlight && inFlight.enabled !== canPause);
  const toggleText = changing ? canPause ? "开启待确认，点击暂停" : "暂停待确认" : enabled ? "自动接单中" : "自动接单已暂停";
  const invalid = settings && validateIntake(settings, workspaces);
  function toggleIntake() {
    const pending = latestSettings();
    if (!pending || !settings) return;
    const next = !pending.enabled;
    if (!invalid) return mutate(prev => ({ ...prev, enabled: next }));
    // Pausing must always be possible. Only send the last complete rules, leaving unfinished rows in the form.
    if (next) return;
    const paused = { ...settings, enabled: false };
    unsaved.current = paused;
    setDraft(paused);
    void flushSave({ ...pending, enabled: false });
  }
  const statusText = !teamTasksEnabled ? "团队任务入口已关闭"
    : !board?.robot ? board?.error || "尚未连接接单机器人"
    : changing ? "正在确认自动接单状态"
    : !enabled ? "自动接单已暂停 · 手动接单不受影响"
    : !scopes.some((s) => s.conditions.enabled) ? "没有启用的接单范围"
    : lastCheck ? `最近检查 ${new Date(lastCheck.checkedAt).toLocaleTimeString()}${lastCheck.message ? " · " + lastCheck.message : ""}` : "等待首次检查";

  const activeScope = scopes.find((s) => s.id === drawerId) ?? null;
  const activeIndex = activeScope ? scopes.findIndex((s) => s.id === activeScope.id) : -1;
  const activeAssignment = activeScope ? (assignments.find((a) => a.scopeId === activeScope.id) ?? manualAssignment(activeScope.id)) : null;

  function updateScope(scopeId: string, changes: Partial<IntakeScope>, immediate = true) {
    mutate((prev) => ({
      ...prev,
      scopes: prev.scopes.map((s) => s.id === scopeId ? { ...s, ...changes } : s),
    }), immediate);
  }

  function updateConditions(scope: IntakeScope, changes: Partial<BotAutoIntake>, immediate = true) {
    mutate((prev) => ({
      ...prev,
      scopes: prev.scopes.map((s) => s.id === scope.id ? { ...s, conditions: { ...s.conditions, ...changes } } : s),
    }), immediate);
  }

  function updateAssignment(scopeId: string, changes: Partial<IntakeAssignment>, immediate = true) {
    mutate((prev) => {
      const current = prev.assignments.find((a) => a.scopeId === scopeId) ?? manualAssignment(scopeId);
      return {
        ...prev,
        assignments: [...prev.assignments.filter((a) => a.scopeId !== scopeId), { ...current, ...changes }],
      };
    }, immediate);
  }

  function addScope() {
    const id = crypto.randomUUID();
    const entry = newScope(id, projects[0]?.id ?? "");
    mutate((prev) => ({ ...prev, scopes: [...prev.scopes, entry] }), true);
    setDrawerId(id);
  }

  function removeScope(scopeId: string) {
    if (drawerId === scopeId) setDrawerId(null);
    mutate((prev) => ({
      ...prev,
      scopes: prev.scopes.filter((s) => s.id !== scopeId),
      assignments: prev.assignments.filter((a) => a.scopeId !== scopeId),
    }), true);
  }

  function prioritizeScope(scope: IntakeScope) {
    mutate((prev) => ({ ...prev, scopes: [scope, ...prev.scopes.filter((s) => s.id !== scope.id)] }), true);
  }

  return <div className="gc-root" aria-label="团队任务配置">
    <header className="gc-header">
      <div className="gc-identity">
        <BotAvatar botId={null} name={board?.robot?.name ?? "猩球接单机器人"} size={34} />
        <div className="gc-identity-text">
          <strong>{board?.robot?.name ?? "猩球接单机器人"}</strong>
          <span>{statusText}{scopes.length ? ` · ${scopes.length} 条接单规则` : ""}</span>
        </div>
      </div>
      <div className="gc-header-actions">
        <span className={`gc-save-pill${saveState.kind !== "idle" ? ` is-${saveState.kind}` : ""}`} role={saveState.kind === "warn" || saveState.kind === "error" ? "alert" : "status"}>
          {saveState.kind === "saving" ? "保存中…" : saveState.kind === "saved" ? "已自动保存" : saveState.kind === "warn" || saveState.kind === "error" ? saveState.text : ""}
        </span>
        {settings && <button type="button" className="gc-status-btn" disabled={busy || !board?.robot || !teamTasksEnabled || !canPause && !!invalid}
          title={!board?.robot ? "请先在「看板与连接」连接接单机器人" : !canPause && invalid || "点击开启或暂停自动接单"} onClick={toggleIntake}>
          <span className={`gc-dot${enabled ? " online" : ""}`} />
          <span>{toggleText}</span>
        </button>}
      </div>
    </header>

    <nav className="gc-tabs" aria-label="团队任务功能">
      <button type="button" aria-pressed={page === "connection"} onClick={() => onPage("connection")}>看板与连接</button>
      <button type="button" aria-pressed={page === "rules"} onClick={() => onPage("rules")}>自动接单</button>
      <button type="button" aria-pressed={page === "replies"} onClick={() => onPage("replies")}>读取评论</button>
      <button type="button" aria-pressed={page === "dispatch"} onClick={() => onPage("dispatch")}>
        待分配工单{!!pending.length && <span className="gc-tab-badge">{pending.length}</span>}
      </button>
    </nav>

    {view?.warning && <p className="intake-warning" role="alert">{view.warning}</p>}
    {page === "rules" && view?.persistentError && <p className="intake-warning" role="alert">{view.persistentError}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}

    <div className="gc-body">
      <div hidden={page !== "connection"}>{connectionPanel}</div>
      {page === "replies" && <ReplySettings link={link} />}

      {page === "rules" && (
        !settings ? <div className="gc-empty">正在读取接单设置…</div> : <section className="gc-section" aria-label="自动接单设置">
          <div className="gc-section-head">
            <h2>接单与分配规则</h2>
            <span>已绑定验收分支的项目只用对应规则。其余项目按顺序匹配第一条启用的规则。</span>
          </div>

          <div className="gc-card">
            {!scopes.length ? <div className="gc-empty">还没有接单范围，点击下方「添加接单范围」开始配置。</div> : scopes.map((scope) => {
              const cond = scope.conditions;
              const assignment = assignments.find((a) => a.scopeId === scope.id);
              const routeCount = assignment?.routes.length ?? 0;
              return <div key={scope.id} className="gc-project-row">
                <div className="gc-project-left">
                  <SettingSwitch ariaLabel={`启用 ${scopeSummary(scope)}`} checked={cond.enabled} disabled={busy}
                    onChange={(enabled) => updateConditions(scope, { enabled }, true)} />
                  <div className="gc-project-meta">
                    <strong>{scopeSummary(scope)}{!cond.enabled && <span className="intake-pill">已停用</span>}</strong>
                    <span>
                      {cond.delivery ? <>验收 <code className="intake-target">origin/{cond.delivery.branch}</code> · {cond.delivery.mode === "auto" ? "自动核验" : "人工验收"}</> : <>分支：{cond.startBranch || "当前分支"}</>}
                      {" · "}关键词：{cond.keywords.join("、") || "不限"}
                      {cond.requesters.length ? ` · 提单人：${cond.requesters.join("、")}` : ""}
                      {routeCount ? ` · ${routeCount} 条分流` : ""}
                    </span>
                  </div>
                </div>
                <div className="gc-project-right">
                  {assignBadge(scope.id)}
                  <button type="button" className="btn-ghost small gc-tune-btn" onClick={() => setDrawerId(scope.id)} aria-label={`配置 ${scopeSummary(scope)}`}>
                    配置
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 18l6-6-6-6" /></svg>
                  </button>
                </div>
              </div>;
            })}

            <div className="gc-add-bar">
              <button type="button" className="btn-ghost small" disabled={busy} onClick={addScope}>
                <IconPlus />添加接单范围
              </button>
            </div>
          </div>

          <p className="gc-footnote">
            只接派给「{board?.robot?.name ?? "猩球机器人"}」的待办单；所有设置改动均自动保存，暂停自动接单不影响右键手动派工与已接工单。
          </p>
        </section>
      )}

      {page === "dispatch" && (
        <section className="gc-section" aria-label="待分配工单">
          <div className="gc-section-head">
            <h2>待分配工单</h2>
            <span>命中接单范围但等待人工指定主控的工单；选定主控并开工后，看板才会转为进行中</span>
          </div>
          <div className="gc-card">
            {!pending.length ? <div className="gc-empty">当前没有待分配工单</div> : pending.map((item) => (
              <div key={item.id} className="gc-row" data-attention-target={item.id === attentionId || undefined} ref={item.id === attentionId ? revealAttention : undefined}>
                <div className="gc-row-label">
                  <strong>{item.key} {item.title}</strong>
                  <p>{item.reason} · {scopes.filter((s) => s.id === item.scopeId).map(scopeSummary).join("、")}</p>
                </div>
                <form className="gorilla-chat-inline" onSubmit={(event) => {
                  event.preventDefault();
                  void assignPending(item.id, String(new FormData(event.currentTarget).get("bot") ?? ""));
                }}>
                  <BotSelect name="bot" required ariaLabel={`为 ${item.key} 选择主控`} placeholder="选择主控" options={bots.filter((b) => !b.blocked)} avatarOf={avatarOf} disabled={busy} className="intake-pending-select" />
                  <button className="btn-primary small" type="submit" disabled={busy}>分配并开工</button>
                </form>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>

    {activeScope && activeAssignment && <>
      <div className="gc-drawer-backdrop" onClick={() => setDrawerId(null)} />
      <aside ref={movableDialog} className="gc-drawer intake-drawer" role="dialog" aria-label={`配置 ${scopeSummary(activeScope)}`}>
        <header className="gc-drawer-head">
          <div>
            <h3>{scopeSummary(activeScope)}</h3>
            {saveState.kind === "warn" || saveState.kind === "error" ? <span role="alert" className="gc-warn">{saveState.text}</span>
              : <span role="status">{saveState.kind === "saving" ? "正在保存…" : saveState.kind === "saved" ? "已自动保存" : "所有规则与分配改动均会自动保存"}</span>}
          </div>
          <button type="button" className="btn-ghost small" onClick={() => setDrawerId(null)} aria-label="关闭配置">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </header>

        <div className="gc-drawer-body">
          <div className="gc-drawer-group">
            <div className="intake-step-title"><span className="intake-step-num">1</span>接哪些工单</div>
            <div className="gc-card">
              <div className="gc-row gc-row-stack">
                <div className="gc-row-label">
                  <strong>猩球项目</strong>
                  <p>{activeScope.conditions.delivery ? "如需更换猩球项目或本地项目，请先关闭推送到验收分支。" : "都不选表示接收全部已授权看板"}</p>
                </div>
                <div className="gc-chips">
                  {(board?.projects ?? []).map((project) => {
                    const selected = activeScope.conditions.projectIds.includes(project.id);
                    return <button key={project.id} type="button" className={`gc-chip${selected ? " selected" : ""}`} aria-pressed={selected} disabled={!!activeScope.conditions.delivery}
                      onClick={() => updateConditions(activeScope, { projectIds: toggleId(activeScope.conditions.projectIds, project.id) }, true)}>{project.name}</button>;
                  })}
                  {activeScope.conditions.projectIds.filter((id) => !(board?.projects ?? []).some((p) => p.id === id)).map((missingId) => (
                    <button key={missingId} type="button" className="gc-chip selected" aria-pressed="true" disabled={!board?.robot || !!board.error || !!activeScope.conditions.delivery}
                      onClick={() => updateConditions(activeScope, { projectIds: toggleId(activeScope.conditions.projectIds, missingId) }, true)}>{missingId}（不可见）</button>
                  ))}
                  {!(board?.projects.length) && !activeScope.conditions.projectIds.length && (
                    <span className="settings-hint">{!board ? "正在读取项目…" : board.robot ? "没有可用项目" : "连接团队看板后可选项目"}</span>
                  )}
                </div>
              </div>

              <div className="gc-row gc-row-stack">
                <label className="gc-row-label" htmlFor="intake-keywords"><strong>标题关键词</strong></label>
                <input id="intake-keywords" className="field" defaultValue={activeScope.conditions.keywords.join("，")} key={activeScope.id + "-kw"}
                  placeholder="包含任一关键词，逗号分隔，留空不限"
                  onChange={(event) => updateConditions(activeScope, { keywords: splitWords(event.target.value) }, false)} />
              </div>

              <div className="gc-row gc-row-stack">
                <label className="gc-row-label" htmlFor="intake-requesters"><strong>提单人</strong></label>
                <input id="intake-requesters" className="field" defaultValue={activeScope.conditions.requesters.join("，")} key={activeScope.id + "-req"}
                  placeholder="验收人的显示名，逗号分隔，留空不限"
                  onChange={(event) => updateConditions(activeScope, { requesters: splitWords(event.target.value) }, false)} />
              </div>

              {!activeScope.conditions.projectIds.length && !activeScope.conditions.keywords.length && !activeScope.conditions.requesters.length && (
                <div className="gc-sub-band">三项都没填时，会接收所有看板中派给机器人的待办单。</div>
              )}
            </div>
          </div>

          <div className="gc-drawer-group">
            <div className="intake-step-title"><span className="intake-step-num">2</span>开发与交付</div>
            <div className="gc-card">
              <div className="gc-row">
                <div className="gc-row-label"><strong>本地项目</strong></div>
                <div className="intake-select-wrap">
                  <select aria-label="本地项目" className="field" value={activeScope.workspaceId} disabled={!!activeScope.conditions.delivery}
                    onChange={(event) => updateScope(activeScope.id, { workspaceId: event.target.value, conditions: { ...activeScope.conditions, startBranch: undefined } }, true)}>
                    <option value="">选择本地 Git 项目</option>
                    {activeScope.workspaceId && !projects.some((w) => w.id === activeScope.workspaceId) && <option value={activeScope.workspaceId} disabled>项目不可用，请重新选择</option>}
                    {projects.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </div>
              </div>
              {activeScope.workspaceId && <Branches key={activeScope.workspaceId} link={link} workspaceId={activeScope.workspaceId} rule={activeScope.conditions}
                conflict={scopes.some((s) => s.id !== activeScope.id && s.conditions.enabled && s.conditions.delivery && s.conditions.projectIds.some((id) => activeScope.conditions.projectIds.includes(id)))}
                update={(fields, immediate = true) => updateConditions(activeScope, fields, immediate)} />}
            </div>
          </div>

          <div className="gc-drawer-group">
            <div className="intake-step-title"><span className="intake-step-num">3</span>接单后交给谁</div>
            <div className="gc-card">
              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>{activeAssignment.routes.length ? "未命中分流时" : "默认分配方式"}</strong>
                  <p>决定工单进入后交给哪位主控 Bot</p>
                </div>
                <div className="gc-seg" role="group" aria-label="默认分配方式">
                  <button type="button" aria-pressed={activeAssignment.fallback === "manual"} onClick={() => updateAssignment(activeScope.id, { fallback: "manual" }, true)}>人工分配</button>
                  <button type="button" aria-pressed={activeAssignment.fallback === "fixed"} onClick={() => updateAssignment(activeScope.id, { fallback: "fixed" }, true)}>固定主控</button>
                  <button type="button" aria-pressed={activeAssignment.fallback === "smart"} onClick={() => updateAssignment(activeScope.id, { fallback: "smart" }, true)}>智能分配</button>
                </div>
              </div>

              {activeAssignment.fallback === "fixed" && <div className="gc-row">
                <div className="gc-row-label"><strong>固定主控</strong></div>
                <div className="intake-select-wrap">
                  <BotSelect ariaLabel="固定主控" placeholder="选择主控" value={activeAssignment.botId} options={bots.filter((b) => !b.blocked)}
                    missingLabel={`${bots.find((b) => b.id === activeAssignment.botId)?.name ?? "原主控"}（不可用）`}
                    avatarOf={avatarOf} onChange={(botId) => updateAssignment(activeScope.id, { botId }, true)} />
                </div>
              </div>}

              {activeAssignment.fallback === "smart" && <>
                <div className="gc-row">
                  <div className="gc-row-label"><strong>调度机器人</strong></div>
                  <div className="intake-select-wrap">
                    <BotSelect ariaLabel="调度机器人" placeholder="选择调度机器人" value={activeAssignment.dispatcherBotId} options={bots.filter((b) => b.canDispatch)}
                      missingLabel={`${bots.find((b) => b.id === activeAssignment.dispatcherBotId)?.name ?? "原调度"}（不可用）`}
                      avatarOf={avatarOf} onChange={(dispatcherBotId) => updateAssignment(activeScope.id, { dispatcherBotId }, true)} />
                  </div>
                </div>
                <div className="gc-row gc-row-stack gc-row-tinted">
                  <div className="gc-row-label"><strong>候选主控（至少选 1 个）</strong></div>
                  <div className="gc-chips">
                    {bots.map(({ id, name, blocked }) => {
                      const selected = activeAssignment.candidateBotIds.includes(id);
                      return <button key={id} type="button" className={`gc-chip${selected ? " selected" : ""}`} disabled={!!blocked && !selected} aria-pressed={selected}
                        onClick={() => updateAssignment(activeScope.id, { candidateBotIds: toggleId(activeAssignment.candidateBotIds, id) }, true)}>
                        <BotAvatar botId={id} name={name} avatar={avatarOf(id)} size={18} />
                        <span>{name}{blocked ? `（${blocked}）` : ""}</span>
                      </button>;
                    })}
                  </div>
                </div>
              </>}

              <div className="gc-row gc-row-tinted">
                <div className="gc-row-label">
                  <strong>按标题关键词分流</strong>
                  <p>可选，从上到下匹配第一条命中规则</p>
                </div>
                <button type="button" className="btn-ghost small" onClick={() => updateAssignment(activeScope.id, { routes: [...activeAssignment.routes, { keywords: [], botId: "" }] }, true)}>
                  <IconPlus />添加分流
                </button>
              </div>

              {activeAssignment.routes.map((route, index) => (
                <div key={`${activeScope.id}-r-${activeAssignment.routes.length}-${index}`} className="intake-route-row">
                  <input className="field" aria-label={`标题包含 · ${index + 1}`} defaultValue={route.keywords.join("，")} placeholder="关键词，如 UI，界面"
                    onChange={(event) => updateAssignment(activeScope.id, { routes: activeAssignment.routes.map((r, i) => i === index ? { ...r, keywords: splitWords(event.target.value) } : r) }, false)} />
                  <BotSelect ariaLabel={`规则 ${index + 1} 的主控`} placeholder="选择主控" value={route.botId} options={bots.filter((b) => !b.blocked)}
                    avatarOf={avatarOf} onChange={(botId) => updateAssignment(activeScope.id, { routes: activeAssignment.routes.map((r, i) => i === index ? { ...r, botId } : r) }, true)} />
                  <button type="button" className="btn-ghost small" onClick={() => updateAssignment(activeScope.id, { routes: activeAssignment.routes.filter((_, i) => i !== index) }, true)}>删除</button>
                </div>
              ))}
            </div>
          </div>
        </div>

        <footer className="gc-drawer-foot">
          <div className="gorilla-chat-inline">
            {scopes.length > 1 && <button type="button" className="btn-ghost small gc-danger-ghost" onClick={() => removeScope(activeScope.id)}>删除此范围</button>}
            {activeIndex > 0 && <button type="button" className="btn-ghost small" onClick={() => prioritizeScope(activeScope)}>优先匹配</button>}
          </div>
          <button type="button" className="btn-ghost small" onClick={() => setDrawerId(null)}>完成</button>
        </footer>
      </aside>
    </>}
  </div>;
}
