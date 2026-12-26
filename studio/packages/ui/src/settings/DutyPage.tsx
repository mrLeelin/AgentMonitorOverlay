import { useMemo, useState } from "react";
import { DUTY_DONE_MARK, projectWorkspaces, type DutyAction, type DutyCheckOne, type DutyItem, type DutyItemInput, type DutyRun, type DutySchedule, type DutyState, type ModelProfile, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useBots } from "../bots/roster.js";
import { useAutomationAccess } from "../bots/automationAccess.js";
import { IconPlus, IconSearch, IconTerminal, IconX } from "../chat/icons.js";
import { dutyTree, setDuty, useDuty } from "../duty/duty.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { defaultModel, effortLabel, useProfileChoices } from "../lib/choices.js";
import { SettingsPageActions } from "./PageActions.js";
import { SettingKpiCard, SettingKpiGrid } from "./SettingField.js";

// 设置 → 值守: items that run at set times — start a session with a set prompt, run a
// command, or one of Studio's own jobs. The list says when each runs next and how its last run went; 立即运行 runs one
// now. Built-in items can be turned on and timed, not removed.

const UNITS = [
  ["秒", 1],
  ["分钟", 60],
  ["小时", 3600],
] as const;

type DutyStatusFilter = "all" | "on" | "attention";
type DutyTypeFilter = "all" | "active" | "memory";

export function scheduleText(s: DutySchedule): string {
  if ("daily" in s) return `每天 ${s.daily}`;
  const unit = [...UNITS].reverse().find(([, n]) => s.every % n === 0) ?? UNITS[0];
  return `每 ${s.every / unit[1]} ${unit[0]}`;
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const t = d.toTimeString().slice(0, 5);
  return d.toDateString() === new Date().toDateString() ? t : `${d.getMonth() + 1}-${d.getDate()} ${t}`;
}

export function runMark(run: DutyRun | undefined, running: boolean): string {
  if (running) return "◐ 运行中";
  if (!run) return "○ 还没运行过";
  if (run.ok === null) return "◐ 运行中";
  if (run.skipped) return "○ 跳过";
  return run.ok ? "✓ 完成" : "! 失败";
}

export interface DutyCtx {
  profiles: ModelProfile[];
  snapshot: StateSnapshot | null;
  builtins: DutyState["builtins"];
  checks: DutyState["checks"];
}

function checkLabel(c: DutyCheckOne, ctx: DutyCtx): string {
  return c.kind === "builtin" ? `「${ctx.checks.find((x) => x.name === c.name)?.label ?? c.name}」` : `「${c.command}」`;
}

export function actionText(a: DutyAction, ctx: DutyCtx): string {
  const profile = (id?: string | null) => ctx.profiles.find((p) => p.id === id)?.label ?? id ?? "";
  if (a.kind === "builtin") return `Studio：${ctx.builtins.find((b) => b.name === a.name)?.label ?? a.name}`;
  if (a.kind === "bot") return a.job === "memory" ? "整理 Bot 记忆" : `发送给 Bot · ${a.prompt}`;
  if (a.kind === "command") {
    const ws = ctx.snapshot?.workspaces.find((w) => w.id === a.workspaceId);
    return `命令：${a.command}${ws ? `（在「${ws.name}」里）` : ""}`;
  }
  const task = ctx.snapshot?.tasks.find((t) => t.id === a.taskId);
  const ws = ctx.snapshot?.workspaces.find((w) => w.id === a.workspaceId);
  const where = task ? `在任务「${task.title}」里${ws && ws.id !== task.workspaceId ? `（在「${ws.name}」的文件夹里跑）` : ""}` : `每次新建任务${ws ? `（项目「${ws.name}」）` : ""}`;
  const c = a.check;
  const check = !c ? "" : c.kind === "all" ? `先查 ${c.checks.map((x) => checkLabel(x, ctx)).join("、")}，有一样有事就开` : c.kind === "builtin" ? `先检查${checkLabel(c, ctx)}，有事才开` : `先跑检查命令 ${c.command}，有输出才开`;
  return `${check ? `${check}；` : ""}开会话：${profile(a.profileId)}${a.fallbackProfileId ? `，额度不够时用 ${profile(a.fallbackProfileId)}` : ""}，${where}${a.untilDone ? "；做完了 AI 可以关掉它" : ""}`;
}

function isMemoryJob(item: DutyItem): boolean {
  return item.action.kind === "bot" && item.action.job === "memory";
}

function isFailed(run: DutyRun | undefined): boolean {
  return !!run && run.ok === false && !run.skipped;
}

function IconClock() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  );
}

function IconLayers() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.2 13.8 5.5 8 8.8 2.2 5.5 8 2.2Z" />
      <path d="M2.2 8.6 8 11.9l5.8-3.3" />
      <path d="M2.2 11.4 8 14.7l5.8-3.3" />
    </svg>
  );
}

function IconBolt() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.2 1.8 3.6 9h4.1l-.9 5.2L12.4 7H8.3l.9-5.2Z" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5.2v3.3M8 11.1h.01" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <polygon points="4.5 3 13 8 4.5 13 4.5 3" />
    </svg>
  );
}

function IconSpinner() {
  return (
    <svg className="duty-page-spin" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-3.4-5.08" />
    </svg>
  );
}

function IconEdit() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.3 2.5a1.6 1.6 0 0 1 2.2 2.2L5.6 12.6 2.5 13.5l.9-3.1 7.9-7.9Z" />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.8 4.4h10.4M6 4.4V3a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4M11.8 4.4l-.6 8.3a1.2 1.2 0 0 1-1.2 1.1H6a1.2 1.2 0 0 1-1.2-1.1l-.6-8.3" />
    </svg>
  );
}

function IconChatGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 9.8a1.2 1.2 0 0 1-1.2 1.2H5.2L2.5 13.5V3.7a1.2 1.2 0 0 1 1.2-1.2h8.6a1.2 1.2 0 0 1 1.2 1.2z" />
    </svg>
  );
}

function IconBuiltinGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.8" y="2.8" width="10.4" height="10.4" rx="2" />
      <rect x="6" y="6" width="4" height="4" rx=".6" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.5 6.7 11.5 12.8 4.8" />
    </svg>
  );
}

function DutyKindAvatar({ item, bot, size = 34 }: { item: DutyItem; bot?: StudioBot; size?: number }) {
  if (item.action.kind === "bot") {
    const disabled = bot ? !bot.enabled : false;
    return (
      <span className={`duty-page-avatar is-bot${disabled ? " is-bot-off" : ""}`} title={bot ? `${bot.name}${bot.enabled ? "" : "（已停用）"}` : "Bot"}>
        <BotAvatar botId={bot?.id} name={bot?.name ?? item.title} avatar={bot?.avatar} size={size} />
      </span>
    );
  }
  const kind = item.action.kind;
  return (
    <span className={`duty-page-avatar is-${kind}`} style={{ width: size, height: size }} aria-hidden="true">
      {kind === "command" ? <IconTerminal /> : kind === "session" ? <IconChatGlyph /> : <IconBuiltinGlyph />}
    </span>
  );
}

/**
 * `state` is the window's live snapshot (tasks, projects, models), so a task made since the page opened is offered too;
 * the items are the shell's copy (duty/duty.ts), kept live and read again after a reconnect (2026-11-04: the page used
 * to read both itself, once, and the snapshot again each time a form opened).
 */
export function DutyPage({ link, state: snapshot }: { link: HostLink; state: StateSnapshot }) {
  const state = useDuty();
  const { pauseReason } = useAutomationAccess(link);
  const bots = useBots(link);
  const [editing, setEditing] = useState<DutyItem | "new" | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [statusFilter, setStatusFilter] = useState<DutyStatusFilter>("all");
  const [typeFilter, setTypeFilter] = useState<DutyTypeFilter>("all");
  const [botFilter, setBotFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const fail = (err: unknown) => setMessage({ text: err instanceof HostApiError ? err.message : String(err), error: true });

  const profiles = snapshot.profiles.filter((p) => !p.hidden && p.runtime !== "remote");
  const ctx: DutyCtx = { profiles, snapshot, builtins: state?.builtins ?? [], checks: state?.checks ?? [] };
  const act = (run: () => Promise<DutyState>) => {
    setMessage(null);
    run().then(setDuty, fail);
  };

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const entries = useMemo(() => (state ? dutyTree(state.items) : []), [state]);
  const runMap = useMemo(() => {
    const map = new Map<string, DutyRun>();
    for (const r of state?.runs ?? []) {
      if (!map.has(r.itemId)) map.set(r.itemId, r);
    }
    return map;
  }, [state?.runs]);

  const totalCount = entries.length;
  const isAttention = (item: DutyItem, run: DutyRun | undefined) => !item.enabled || !!pauseReason(item) || isFailed(run);
  const enabledCount = entries.filter(({ item }) => item.enabled && !pauseReason(item)).length;
  const runningCount = state?.running.length ?? 0;
  const attentionCount = entries.filter(({ item }) => isAttention(item, runMap.get(item.id))).length;
  const failedCount = entries.filter(({ item }) => isFailed(runMap.get(item.id))).length;

  const botFilters = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { item } of entries) {
      if (item.action.kind === "bot") counts.set(item.action.botId, (counts.get(item.action.botId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([id, count]) => ({ id, count, bot: botById.get(id) }));
  }, [entries, botById]);

  const hasFilter = statusFilter !== "all" || typeFilter !== "all" || botFilter !== "all" || query.trim() !== "";

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter(({ item, parent }) => {
      const run = runMap.get(item.id);
      if (statusFilter === "on" && (!item.enabled || pauseReason(item))) return false;
      if (statusFilter === "attention" && !isAttention(item, run)) return false;
      if (typeFilter === "active" && isMemoryJob(item)) return false;
      if (typeFilter === "memory" && !isMemoryJob(item)) return false;
      if (botFilter !== "all") {
        const matchSelf = item.action.kind === "bot" && item.action.botId === botFilter;
        const matchParent = parent?.action.kind === "bot" && parent.action.botId === botFilter;
        if (!matchSelf && !matchParent) return false;
      }
      if (q) {
        const botName = item.action.kind === "bot" ? (botById.get(item.action.botId)?.name ?? "") : "";
        const hay = `${item.title}\n${botName}\n${actionText(item.action, ctx)}\n${run?.summary ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, runMap, statusFilter, typeFilter, botFilter, query, botById, ctx, pauseReason, isAttention]);

  function resetFilters() {
    setStatusFilter("all");
    setTypeFilter("all");
    setBotFilter("all");
    setQuery("");
  }

  return (
    <section className="settings-section duty-page" aria-label="值守">
      <SettingsPageActions>
        <button
          type="button"
          className="btn-primary small duty-new-btn"
          onClick={() => setEditing("new")}
          disabled={editing === "new"}
          data-testid="duty-new"
        >
          <IconPlus />
          <span>新建值守项</span>
        </button>
      </SettingsPageActions>

      {!state ? (
        <span className="settings-hint">读取中…</span>
      ) : (
        <>
          {totalCount > 0 && (
            <div className="duty-overview">
              <SettingKpiGrid ariaLabel="值守概览">
                <SettingKpiCard
                  value={totalCount}
                  unit="项"
                  label="全部值守"
                  icon={<IconLayers />}
                  tone="cyan"
                  selected={statusFilter === "all"}
                  onClick={() => setStatusFilter("all")}
                />
                <SettingKpiCard
                  value={enabledCount}
                  unit={runningCount > 0 ? `· ${runningCount} 运行中` : "开启"}
                  label="已启用定时"
                  icon={<IconBolt />}
                  tone="green"
                  selected={statusFilter === "on"}
                  onClick={() => setStatusFilter(statusFilter === "on" ? "all" : "on")}
                />
                <SettingKpiCard
                  value={attentionCount}
                  unit={failedCount > 0 ? `· ${failedCount} 失败` : "项"}
                  label="异常与已停用"
                  icon={<IconAlert />}
                  tone={failedCount > 0 ? "red" : "amber"}
                  danger={failedCount > 0}
                  selected={statusFilter === "attention"}
                  onClick={() => setStatusFilter(statusFilter === "attention" ? "all" : "attention")}
                />
              </SettingKpiGrid>

              <div className="duty-filter-bar">
                <label className="duty-page-search">
                  <IconSearch />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索值守名称、机器人、内容或上次结果…"
                    aria-label="搜索值守项"
                  />
                  {query && (
                    <button type="button" className="duty-search-clear" onClick={() => setQuery("")} aria-label="清空搜索">
                      <IconX />
                    </button>
                  )}
                </label>

                <div className="duty-type-seg" role="group" aria-label="按类型筛选">
                  {([
                    ["all", "全部"],
                    ["active", "巡检与任务"],
                    ["memory", "整理记忆"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={typeFilter === key}
                      onClick={() => setTypeFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {botFilters.length > 0 && (
                <div className="duty-bot-strip" role="group" aria-label="按机器人筛选">
                  <button
                    type="button"
                    className={`duty-bot-chip${botFilter === "all" ? " is-active" : ""}`}
                    aria-pressed={botFilter === "all"}
                    onClick={() => setBotFilter("all")}
                  >
                    <span>全部机器人</span>
                    <small>{botFilters.reduce((sum, entry) => sum + entry.count, 0)}</small>
                  </button>
                  {botFilters.map(({ id, count, bot }) => (
                    <button
                      key={id}
                      type="button"
                      className={`duty-bot-chip${botFilter === id ? " is-active" : ""}${bot && !bot.enabled ? " is-bot-off" : ""}`}
                      aria-pressed={botFilter === id}
                      onClick={() => setBotFilter(botFilter === id ? "all" : id)}
                      title={bot ? `${bot.name}${bot.enabled ? "" : "（已停用）"}` : id}
                    >
                      <BotAvatar botId={id} name={bot?.name ?? id} avatar={bot?.avatar} size={18} />
                      <span className="duty-bot-chip-name">{bot?.name ?? id}</span>
                      <small>{count}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {editing === "new" && (
            <DutyForm
              link={link}
              ctx={ctx}
              bots={bots}
              items={state.items}
              item={null}
              onDone={(s) => {
                if (s) setDuty(s);
                setEditing(null);
              }}
            />
          )}

          <ul className="duty-list" data-testid="duty-list">
            {state.items.length === 0 && (
              <li className="duty-empty-state">
                <div className="duty-empty-icon"><IconClock /></div>
                <div className="duty-empty-title">还没有值守项</div>
                <p className="settings-hint">定时让机器人巡检、整理记忆、自动开会话或跑本地命令。</p>
                {editing !== "new" && (
                  <button type="button" className="btn-primary small" onClick={() => setEditing("new")}>
                    <IconPlus />
                    <span>新建第一条值守项</span>
                  </button>
                )}
              </li>
            )}

            {state.items.length > 0 && visibleEntries.length === 0 && (
              <li className="duty-empty-state is-filtered">
                <div className="duty-empty-title">当前筛选下没有匹配的值守项</div>
                {hasFilter && (
                  <button type="button" className="btn-ghost small" onClick={resetFilters}>
                    重置筛选条件
                  </button>
                )}
              </li>
            )}

            {visibleEntries.map(({ item, parent }) => {
              const run = state.runs.find((r) => r.itemId === item.id);
              const running = state.running.includes(item.id);
              const held = !!parent && !parent.enabled && !item.enabled;
              const failed = isFailed(run);
              const skipped = !!run?.skipped && !running && run.ok !== null;
              const succeeded = !!run?.ok && !skipped && !running;
              const bot = item.action.kind === "bot" ? botById.get(item.action.botId) : undefined;
              const parentBot = parent?.action.kind === "bot" ? botById.get(parent.action.botId) : undefined;
              const desc = actionText(item.action, ctx);
              const collapsible = desc.length > 92 || desc.includes("\n");
              const isExpanded = !!expanded[item.id];
              const isEditingThis = editing !== "new" && editing?.id === item.id;
              const paused = pauseReason(item);
              const nextIso = !paused && item.enabled && !running ? state.next[item.id] : undefined;

              return (
                <li
                  key={item.id}
                  className={`duty-item${parent ? " duty-child" : ""}${failed ? " is-bad" : ""}${running ? " is-running" : ""}${isEditingThis ? " is-editing" : ""}`}
                  data-testid="duty-item"
                  data-enabled={item.enabled}
                  data-parent={parent?.id}
                >
                  <div className="duty-item-top">
                    <label className="duty-toggle" title={held ? `挂在「${parent!.title}」下面，先开「${parent!.title}」` : `开启「${item.title}」`}>
                      <input
                        type="checkbox"
                        checked={item.enabled}
                        disabled={held || (!!paused && !item.enabled)}
                        onChange={(e) => act(() => call(link, "PATCH /api/duty/items/:id", { id: item.id }, { enabled: e.target.checked }))}
                        aria-label={`开启「${item.title}」`}
                      />
                    </label>

                    <DutyKindAvatar item={item} bot={bot} size={34} />

                    <div className="duty-item-main">
                      <div className="duty-item-head">
                        <b className="duty-item-title">{item.title}</b>
                        {paused && <span className="settings-hint">{paused}</span>}
                        <span className="duty-schedule-pill">
                          <IconClock />
                          <span>{scheduleText(item.schedule)}</span>
                        </span>
                        {bot && (
                          <span className={`duty-bot-pill${bot.enabled ? "" : " is-off"}`} title={bot.enabled ? `由机器人「${bot.name}」执行` : `机器人「${bot.name}」已停用`}>
                            <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={15} />
                            <span>{bot.name}{bot.enabled ? "" : " · 已停用"}</span>
                          </span>
                        )}
                        {parent && (
                          <span className="settings-tag duty-parent-tag" title="父值守关掉时它也跟着关">
                            {parentBot && <BotAvatar botId={parentBot.id} name={parentBot.name} avatar={parentBot.avatar} size={14} />}
                            <span>挂在「{parent.title}」下</span>
                          </span>
                        )}
                        {item.builtin && <span className="settings-tag">Studio 自带</span>}
                        {item.by === "agent" && <span className="settings-tag is-ai" title="AI 用 duty_save 建的或最后改的（你批准过）">AI 建的</span>}
                      </div>

                      <div className="duty-desc-wrap">
                        <div className={`duty-desc${collapsible && !isExpanded ? " is-clamped" : ""}`}>{desc}</div>
                        {collapsible && (
                          <button
                            type="button"
                            className="duty-expand-btn"
                            onClick={() => setExpanded((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                          >
                            {isExpanded ? "收起" : "展开全文"}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="duty-item-actions">
                      <button
                        type="button"
                        className="btn-ghost small duty-act-btn"
                        disabled={running || !!paused}
                        title={paused || undefined}
                        onClick={() => act(() => call(link, "POST /api/duty/items/:id/run", { id: item.id }))}
                      >
                        {running ? <IconSpinner /> : <IconPlay />}
                        <span>立即运行</span>
                      </button>
                      <button
                        type="button"
                        className={`btn-ghost small duty-act-btn${isEditingThis ? " is-active" : ""}`}
                        onClick={() => setEditing(isEditingThis ? null : item)}
                      >
                        <IconEdit />
                        <span>编辑</span>
                      </button>
                      {!item.builtin && (
                        <button
                          type="button"
                          className="btn-ghost small soft-danger duty-act-btn"
                          onClick={() => window.confirm(`删掉值守项「${item.title}」？`) && act(() => call(link, "DELETE /api/duty/items/:id", { id: item.id }))}
                        >
                          <IconTrash />
                          <span>删除</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="duty-run" data-testid="duty-run">
                    <span className={`duty-mark${running || run?.ok === null ? " on" : failed ? " bad" : succeeded ? " ok" : skipped ? " skip" : ""}`}>
                      {runMark(run, running)}
                    </span>
                    {run && (
                      <span className="duty-run-summary">
                        <span className="duty-mono-time">{when(run.startedAt)}</span>
                        {run.summary && run.ok !== null ? ` · ${run.summary}` : ""}
                      </span>
                    )}
                    {nextIso && (
                      <span className="duty-next-time">
                        下次 <span className="duty-mono-time">{when(nextIso)}</span>
                      </span>
                    )}
                  </div>

                  {isEditingThis && (
                    <DutyForm
                      link={link}
                      ctx={ctx}
                      bots={bots}
                      items={state.items}
                      item={item}
                      onDone={(s) => {
                        if (s) setDuty(s);
                        setEditing(null);
                      }}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {message && <span className={`settings-hint${message.error ? " error" : ""}`}>{message.text}</span>}
    </section>
  );
}

function DutyForm({
  link,
  ctx,
  bots,
  items,
  item,
  onDone,
}: {
  link: HostLink;
  ctx: DutyCtx;
  bots: readonly StudioBot[];
  items: readonly DutyItem[];
  item: DutyItem | null;
  onDone(state: DutyState | null): void;
}) {
  const a = item?.action;
  const builtin = !!item?.builtin;
  const [title, setTitle] = useState(item?.title ?? "");
  const [parentId, setParentId] = useState(item?.parentId ?? "");
  // One level: a parent is a top-level item other than this one, and an item with children stays on top.
  const parents = item && items.some((i) => i.parentId === item.id) ? [] : items.filter((i) => !i.parentId && i.id !== item?.id);
  const [daily, setDaily] = useState(item && "daily" in item.schedule ? item.schedule.daily : "");
  const every = item && "every" in item.schedule ? item.schedule.every : 1800;
  const startUnit = [...UNITS].reverse().find(([, n]) => every % n === 0) ?? UNITS[0];
  const [amount, setAmount] = useState(String(every / startUnit[1]));
  const [unit, setUnit] = useState<number>(startUnit[1]);
  const [mode, setMode] = useState<"every" | "daily">(item && "daily" in item.schedule ? "daily" : "every");
  const [kind, setKind] = useState<DutyAction["kind"]>(a?.kind ?? "session");
  const access = useAutomationAccess(link);
  const botAllowed = a?.kind === "bot" && a.job === "memory" ? access.memory : access.patrol;
  const [botId, setBotId] = useState(a?.kind === "bot" ? a.botId : "");
  const [profileId, setProfileId] = useState(a?.kind === "session" ? a.profileId : (ctx.profiles[0]?.id ?? ""));
  const [model, setModel] = useState(a?.kind === "session" ? (a.options?.model ?? "") : "");
  const [effort, setEffort] = useState(a?.kind === "session" ? (a.options?.effort ?? "") : "");
  const [permission, setPermission] = useState(a?.kind === "session" ? (a.options?.permission ?? "") : "");
  const { choices } = useProfileChoices(link, kind === "session" && profileId ? profileId : null);
  const shownModel = choices && ((model && choices.models.find((m) => m.id === model)) || defaultModel(choices));
  const [fallback, setFallback] = useState(a?.kind === "session" ? (a.fallbackProfileId ?? "") : "");
  const [prompt, setPrompt] = useState(a?.kind === "session" || a?.kind === "bot" ? a.prompt : "");
  const [taskId, setTaskId] = useState(a?.kind === "session" ? (a.taskId ?? "") : "");
  const [workspaceId, setWorkspaceId] = useState(a?.kind === "session" || a?.kind === "command" ? (a.workspaceId ?? "") : "");
  const [taskTitle, setTaskTitle] = useState(a?.kind === "session" ? (a.taskTitle ?? "") : "");
  const [command, setCommand] = useState(a?.kind === "command" ? a.command : "");
  const [timeoutMin, setTimeoutMin] = useState(String(a?.kind === "command" ? Math.round((a.timeoutSec ?? 1800) / 60) : 30));
  const [name, setName] = useState(a?.kind === "builtin" ? a.name : (ctx.builtins[0]?.name ?? ""));
  const check = a?.kind === "session" ? a.check : null;
  // Several checks (kind all) come from duty_save; the form keeps them as they are or takes them off.
  const [checkKind, setCheckKind] = useState<"" | "command" | "builtin" | "all">(check?.kind ?? "");
  const [checkCommand, setCheckCommand] = useState(check?.kind === "command" ? check.command : "");
  const [checkWorkspace, setCheckWorkspace] = useState(check?.kind === "command" ? (check.workspaceId ?? "") : "");
  const [checkName, setCheckName] = useState(check?.kind === "builtin" ? check.name : (ctx.checks[0]?.name ?? ""));
  const [untilDone, setUntilDone] = useState(a?.kind === "session" && a.untilDone === true);
  const [error, setError] = useState<string | null>(null);
  const tasks = (ctx.snapshot?.tasks ?? []).filter((t) => !t.archivedAt && !t.remote);
  const projects = projectWorkspaces(ctx.snapshot?.workspaces ?? []);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const selectedBot = botId ? botById.get(botId) : undefined;
  const selectedParent = parentId ? parents.find((p) => p.id === parentId) : undefined;
  const selectedParentBot = selectedParent?.action.kind === "bot" ? botById.get(selectedParent.action.botId) : undefined;

  function input(): DutyItemInput {
    const schedule: DutySchedule = mode === "daily" ? { daily } : { every: Math.round(Number(amount) * unit) };
    if (builtin) return { title, schedule, parentId: parentId || null };
    const action: DutyAction =
      kind === "session"
        ? { kind, profileId, prompt, taskId: taskId || null, workspaceId: workspaceId || null, taskTitle, options: { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permission ? { permission } : {}) }, fallbackProfileId: fallback || null, check: checkKind === "command" ? { kind: "command", command: checkCommand, workspaceId: checkWorkspace || null } : checkKind === "builtin" ? { kind: "builtin", name: checkName } : checkKind === "all" && check?.kind === "all" ? check : null, untilDone }
        : kind === "command"
          ? { kind, command, workspaceId: workspaceId || null, timeoutSec: Math.round(Number(timeoutMin) * 60) }
          : kind === "bot" ? { kind, botId, prompt, ...(a?.kind === "bot" && a.job ? { job: a.job } : {}) } : { kind, name };
    return { title, schedule, action, parentId: parentId || null };
  }

  function save() {
    setError(null);
    const body = input();
    const done = item ? call(link, "PATCH /api/duty/items/:id", { id: item.id }, body) : call(link, "POST /api/duty/items", {}, { ...body, enabled: true });
    done.then(onDone, (err: unknown) => setError(err instanceof HostApiError ? err.message : String(err)));
  }

  return (
    <div className="duty-form" data-testid="duty-form">
      <div className="duty-form-head">
        <span className="duty-form-title">{item ? "编辑值守项" : "新建值守项"}</span>
        <button type="button" className="duty-form-close" onClick={() => onDone(null)} aria-label="关闭表单" title="取消">
          <IconX />
        </button>
      </div>

      <div className="duty-form-group">
        <label className="stack-field">
          名字
          <input className="field" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如 每天检查构建结果" aria-label="值守项名字" />
        </label>
        {parents.length > 0 && (
          <div className="settings-row">
            <span className="settings-label">挂在</span>
            <select
              className="field duty-parent-select"
              value={parentId}
              onChange={(e) => setParentId(e.target.value)}
              aria-label="挂在哪个值守项下面"
            >
              <button type="button">
                {selectedParentBot && <BotAvatar botId={selectedParentBot.id} name={selectedParentBot.name} avatar={selectedParentBot.avatar} size={18} />}
                <span className="duty-select-text">{selectedParent ? `「${selectedParent.title}」下面` : "不挂，单独一项"}</span>
              </button>
              <option value="">不挂，单独一项</option>
              {parents.map((p) => {
                const pBot = p.action.kind === "bot" ? botById.get(p.action.botId) : undefined;
                return (
                  <option key={p.id} value={p.id}>
                    {pBot && <BotAvatar botId={pBot.id} name={pBot.name} avatar={pBot.avatar} size={18} />}
                    <span>「{p.title}」下面</span>
                  </option>
                );
              })}
            </select>
            <span className="settings-hint">只表示它们是一起的，各自照自己的时间跑；父值守关掉时它也跟着关。</span>
          </div>
        )}
        <div className="settings-row">
          <span className="settings-label">多久一次</span>
          <div role="radiogroup" aria-label="多久一次" className="chips">
            <button type="button" role="radio" className="chip" aria-checked={mode === "every"} aria-pressed={mode === "every"} onClick={() => setMode("every")}>
              每隔
            </button>
            <button type="button" role="radio" className="chip" aria-checked={mode === "daily"} aria-pressed={mode === "daily"} onClick={() => setMode("daily")}>
              每天定时
            </button>
          </div>
          {mode === "every" ? (
            <>
              <input className="field duty-num" type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="间隔" />
              <select className="field" value={unit} onChange={(e) => setUnit(Number(e.target.value))} aria-label="间隔单位">
                {UNITS.map(([label, n]) => (
                  <option key={n} value={n}>
                    {label}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <input className="field duty-num" value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="02:00" aria-label="每天几点" />
          )}
        </div>
      </div>

      {!builtin && (
        <div className="duty-form-group">
          <div className="settings-row">
            <span className="settings-label">做什么</span>
            <div role="radiogroup" aria-label="做什么" className="chips">
              <button type="button" role="radio" className="chip" aria-checked={kind === "session"} aria-pressed={kind === "session"} onClick={() => setKind("session")}>
                开会话
              </button>
              <button type="button" role="radio" className="chip" aria-checked={kind === "command"} aria-pressed={kind === "command"} onClick={() => setKind("command")}>
                跑命令
              </button>
              {(bots.length > 0 && botAllowed || kind === "bot") && (
                <button type="button" role="radio" className="chip" aria-checked={kind === "bot"} aria-pressed={kind === "bot"} onClick={() => setKind("bot")}>
                  运行 Bot
                </button>
              )}
              {ctx.builtins.length > 0 && (
                <button type="button" role="radio" className="chip" aria-checked={kind === "builtin"} aria-pressed={kind === "builtin"} onClick={() => setKind("builtin")}>
                  Studio 自带
                </button>
              )}
            </div>
          </div>

          {kind === "session" && (
            <>
              <div className="settings-row">
                <span className="settings-label">模型</span>
                <select
                  className="field"
                  value={profileId}
                  onChange={(e) => {
                    // Model, effort and permissions are the profile's own: a new profile starts from its defaults.
                    setProfileId(e.target.value);
                    setModel("");
                    setEffort("");
                    setPermission("");
                  }}
                  aria-label="值守的模型"
                >
                  {ctx.profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <span className="settings-label">额度不够时改用</span>
                <select className="field" value={fallback} onChange={(e) => setFallback(e.target.value)} aria-label="额度不够时改用">
                  <option value="">不改用，跳过这次</option>
                  {ctx.profiles
                    .filter((p) => p.id !== profileId)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                </select>
              </div>
              {choices && (
                <div className="settings-row">
                  <span className="settings-label">型号</span>
                  <select className="field" value={model} onChange={(e) => { setModel(e.target.value); setEffort(""); }} aria-label="值守会话的型号">
                    <option value="">默认{defaultModel(choices) ? `（${defaultModel(choices)!.label}）` : ""}</option>
                    {choices.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  {!!shownModel?.efforts.length && (
                    <select className="field" value={effort} onChange={(e) => setEffort(e.target.value)} aria-label="值守会话的思考强度">
                      <option value="">默认{shownModel.defaultEffort ? `（${effortLabel(shownModel.defaultEffort)}）` : ""}</option>
                      {shownModel.efforts.map((x) => (
                        <option key={x} value={x}>
                          {effortLabel(x)}
                        </option>
                      ))}
                    </select>
                  )}
                  <span className="settings-label">权限</span>
                  <select className="field" value={permission} onChange={(e) => setPermission(e.target.value)} aria-label="值守会话的权限">
                    <option value="">默认（{choices.permissions.find((p) => p.id === choices.defaultPermission)?.label ?? choices.defaultPermission}）</option>
                    {choices.permissions.map((p) => (
                      <option key={p.id} value={p.id} disabled={!!p.unavailable}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <span className="settings-hint">没人看着时，选一个不用逐条询问的权限，不然会话会停在等你批准。额度不够改用别的模型时，用那个模型的默认设置。</span>
              <div className="settings-row">
                <span className="settings-label">在哪</span>
                <select className="field" value={taskId} onChange={(e) => setTaskId(e.target.value)} aria-label="在哪个任务里开会话">
                  <option value="">每次新建一个任务</option>
                  {tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      任务「{t.title}」
                    </option>
                  ))}
                </select>
                {taskId ? (
                  <select className="field" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} aria-label="会话在哪个文件夹里跑">
                    <option value="">在任务自己的项目里跑</option>
                    {projects.map((w) => (
                      <option key={w.id} value={w.id}>
                        在「{w.name}」的文件夹里跑
                      </option>
                    ))}
                  </select>
                ) : (
                  <>
                    <select className="field" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} aria-label="新任务的项目">
                      <option value="">不属于项目</option>
                      {projects.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                    <input className="field duty-grow" value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} placeholder="新任务的名字（不填用值守项的名字）" aria-label="新任务的名字" />
                  </>
                )}
              </div>
              <label className="stack-field">
                开会话时说的话
                <textarea className="field" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label="开会话时说的话" />
              </label>
              <div className="settings-row">
                <span className="settings-label">先检查</span>
                <div role="radiogroup" aria-label="先检查" className="chips">
                  <button type="button" role="radio" className="chip" aria-checked={checkKind === ""} aria-pressed={checkKind === ""} onClick={() => setCheckKind("")}>
                    不检查，到点就开
                  </button>
                  <button type="button" role="radio" className="chip" aria-checked={checkKind === "command"} aria-pressed={checkKind === "command"} onClick={() => setCheckKind("command")}>
                    跑检查命令
                  </button>
                  {check?.kind === "all" && (
                    <button type="button" role="radio" className="chip" aria-checked={checkKind === "all"} aria-pressed={checkKind === "all"} onClick={() => setCheckKind("all")} title={check.checks.map((x) => checkLabel(x, ctx)).join("、")}>
                      几样都查（{check.checks.length} 样）
                    </button>
                  )}
                  {ctx.checks.length > 0 && (
                    <button type="button" role="radio" className="chip" aria-checked={checkKind === "builtin"} aria-pressed={checkKind === "builtin"} onClick={() => setCheckKind("builtin")}>
                      Studio 自带检查
                    </button>
                  )}
                </div>
              </div>
              {checkKind === "command" && (
                <div className="settings-row">
                  <input className="field mono duty-grow" value={checkCommand} onChange={(e) => setCheckCommand(e.target.value)} placeholder="例如 node scripts/check.mjs" aria-label="检查命令" />
                  <select className="field" value={checkWorkspace} onChange={(e) => setCheckWorkspace(e.target.value)} aria-label="检查命令所在的项目">
                    <option value="">公共目录</option>
                    {projects.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {checkKind === "builtin" && (
                <div className="settings-row">
                  <select className="field" value={checkName} onChange={(e) => setCheckName(e.target.value)} aria-label="Studio 自带检查">
                    {!ctx.checks.some((c) => c.name === checkName) && <option value={checkName} disabled>原检查已下线，请重新选择检查方式</option>}
                    {ctx.checks.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  <span className="settings-hint">{ctx.checks.find((c) => c.name === checkName)?.description}</span>
                </div>
              )}
              {checkKind && <span className="settings-hint">到点先检查，有事才开会话，检查发现的内容接在上面那段话后面。{checkKind === "command" ? `检查命令有输出、退出码 0 算有事；没输出算没事；别的退出码算检查失败；输出一行 ${DUTY_DONE_MARK} 就在这次之后关掉值守。` : ""}和上次开会话时一模一样的发现不会再开一次。</span>}
              <label className="duty-toggle">
                <input type="checkbox" checked={untilDone} onChange={(e) => setUntilDone(e.target.checked)} aria-label="AI 做完可以关掉值守" />
                AI 判断事情做完、不用再盯了，可以自己关掉这个值守项
              </label>
            </>
          )}

          {kind === "command" && (
            <>
              <label className="stack-field">
                命令
                <input className="field mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="例如 npm run typecheck" aria-label="命令" />
              </label>
              <div className="settings-row">
                <span className="settings-label">在哪个项目里跑</span>
                <select className="field" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} aria-label="命令所在的项目">
                  <option value="">公共目录</option>
                  {projects.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
                <span className="settings-label">超时</span>
                <input className="field duty-num" type="number" min={1} value={timeoutMin} onChange={(e) => setTimeoutMin(e.target.value)} aria-label="超时分钟" />
                <span className="settings-hint">分钟</span>
              </div>
            </>
          )}

          {kind === "builtin" && (
            <div className="settings-row">
              <span className="settings-label">Studio 自带</span>
              <select className="field" value={name} onChange={(e) => setName(e.target.value)} aria-label="Studio 自带的任务">
                {ctx.builtins.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.label}
                  </option>
                ))}
              </select>
              <span className="settings-hint">{ctx.builtins.find((b) => b.name === name)?.description}</span>
            </div>
          )}

          {kind === "bot" && (
            <div className="duty-bot-fields">
              {!botAllowed && <span className="settings-hint">计划已暂停。请在「设置 → 插件管理」中检查{a?.kind === "bot" && a.job === "memory" ? "智能记忆" : "机器人自动化"}。</span>}
              <div className="stack-field">
                <span className="duty-field-head">
                  <span>选择机器人</span>
                  {selectedBot && (
                    <span className={`duty-bot-selected-hint${selectedBot.enabled ? "" : " is-warn"}`}>
                      <BotAvatar botId={selectedBot.id} name={selectedBot.name} avatar={selectedBot.avatar} size={16} />
                      <span>已选：{selectedBot.name}{selectedBot.enabled ? "" : "（已停用，到点会被跳过）"}</span>
                    </span>
                  )}
                </span>
                {bots.length === 0 ? (
                  <span className="settings-hint">还没有可用的机器人，请先在 Bots 设置里创建。</span>
                ) : (
                  <div className="duty-bot-picker" role="radiogroup" aria-label="选择 Bot" data-testid="duty-bot-picker">
                    {bots.map((bot) => {
                      const active = botId === bot.id;
                      return (
                        <button
                          key={bot.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`duty-bot-option${active ? " is-selected" : ""}${bot.enabled ? "" : " is-off"}`}
                          onClick={() => setBotId(bot.id)}
                          title={bot.purpose || bot.name}
                        >
                          <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={28} />
                          <span className="duty-bot-option-body">
                            <span className="duty-bot-option-name">{bot.name}</span>
                            <span className="duty-bot-option-sub">
                              {bot.enabled ? (bot.purpose?.trim() || "已启用") : "已停用"}
                            </span>
                          </span>
                          {active && <span className="duty-bot-option-check" aria-hidden="true"><IconCheck /></span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <label className="stack-field">
                运行内容
                <textarea
                  className="field"
                  rows={4}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="到点后发给机器人的指令…"
                  aria-label="运行内容"
                />
              </label>
            </div>
          )}
        </div>
      )}

      {error && <span className="settings-hint error">{error}</span>}
      <div className="duty-form-foot">
        <button type="button" className="btn-primary small" disabled={kind === "bot" && !botAllowed && a?.kind !== "bot"} onClick={save} data-testid="duty-save">
          保存
        </button>
        <button type="button" className="btn-ghost small" onClick={() => onDone(null)}>
          取消
        </button>
      </div>
    </div>
  );
}
