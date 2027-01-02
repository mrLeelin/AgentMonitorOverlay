import { useEffect, useMemo, useRef, useState } from "react";
import { supportsGoal, type Session, type SessionGoal, type SessionGoalState, type SessionGoalUpdate } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ComposerToolIcon } from "../attach/ComposerToolIcon.js";
import { IconEdit, IconPause, IconTrash } from "./icons.js";
import { goalObjective } from "./goalMode.js";
import "./goal.css";

const STATUS: Record<SessionGoal["status"], string> = { active: "进行中", paused: "已暂停", blocked: "遇到阻碍", usageLimited: "额度已用尽", budgetLimited: "预算已用尽", complete: "已完成" };
const CODEX_CAPABILITIES = { tokenBudget: true, pause: true, tokens: true, elapsed: true, roundBudget: false };
const UNKNOWN_CAPABILITIES = { tokenBudget: false, pause: false, tokens: false, elapsed: false, roundBudget: false };
type GoalView = { sessionId: string; state: SessionGoalState | null; error: string | null };
type GoalDraft = { sessionId: string; budget: string; busy: boolean; note: string | null };

function errorText(error: unknown): string {
  if (error instanceof HostApiError && error.status === 404) return "当前 Host 没有提供 Goal 接口。请在会话空闲后手动重启新版 Host，再刷新重试。";
  return error instanceof Error ? error.message : String(error);
}

function budgetValue(text: string, label = "Token 预算"): number | undefined {
  if (!text.trim()) return undefined;
  const value = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label}请输入大于 0 的整数。`);
  return value;
}

function statusLabel(goal: SessionGoal, roundBudget: boolean): string {
  return goal.status === "budgetLimited" && roundBudget ? "轮数已用尽" : STATUS[goal.status];
}

/** Goal stays in the Agent; a fresh read and its native notifications are the only source of truth here. */
export function useSessionGoal(link: HostLink, session: Session | null, enabled = true) {
  const sessionId = session?.id ?? "";
  const runtime = session?.runtime;
  const scope = useMemo(() => ({}), [link.url, link.token, sessionId]);
  const current = useRef<object | null>(scope);
  current.current = scope;
  useEffect(() => {
    current.current = scope;
    return () => { if (current.current === scope) current.current = null; };
  }, [scope]);
  const initial: GoalView = { sessionId, state: null, error: null };
  const latestView = useRef<GoalView>(initial);
  const supported = enabled && supportsGoal(runtime) && session?.kind !== "sub" && !session?.archivedAt;
  const [view, , refresh] = useLiveResource<GoalView>({
    initial,
    reset: true,
    load: supported ? async () => {
      try { return { sessionId, state: await call(link, "GET /api/sessions/:id/goal", { id: sessionId }), error: null }; }
      catch (error) { return { sessionId, state: null, error: errorText(error) }; }
    } : null,
    onEvent: (value, event) => event.type === "session.goal" && event.sessionId === sessionId ? { sessionId, state: { ...(value.sessionId === sessionId ? value.state : null), unavailable: undefined, goal: event.goal }, error: null } : value,
    // Claude exposes reliable consumption only after its native completion check. Refresh capabilities on that
    // transition, and when an unavailable runtime starts reporting again, without polling every Goal snapshot.
    reloadOn: (event) => event.type === "session.goal" && event.sessionId === sessionId && (!!latestView.current.state?.unavailable || (runtime !== "codex" && (event.goal?.status === "complete" || event.goal?.status === "blocked") && latestView.current.state?.goal?.status !== event.goal.status)),
    reloadDelay: 100,
  }, [link.url, link.token, sessionId, runtime, supported]);
  latestView.current = view;
  const empty: GoalDraft = { sessionId, budget: "", busy: false, note: null };
  const [savedDraft, setDraft] = useState<GoalDraft>(empty);
  useEffect(() => { setDraft({ sessionId, budget: "", busy: false, note: null }); }, [scope]);
  const draft = savedDraft.sessionId === sessionId ? savedDraft : empty;
  const data = view.sessionId === sessionId ? view : initial;
  const state = data.state;
  const goal = state?.goal ?? null;
  // A native event may precede the first GET; only Codex had these capabilities before explicit discovery.
  const capabilities = state?.capabilities ?? (runtime === "codex" ? CODEX_CAPABILITIES : UNKNOWN_CAPABILITIES);
  const updateDraft = (patch: Partial<GoalDraft>) => setDraft((previous) => ({ ...(previous.sessionId === sessionId ? previous : empty), ...patch }));

  async function change(action: "create" | "pause" | "resume" | "budget" | "clear", text = "", initialBudget = "") {
    if (draft.busy || !supported) return false;
    if (!state || state.unavailable || data.error) {
      updateDraft({ note: data.error || state?.unavailable || "正在读取目标，请稍后再试。" });
      refresh();
      return false;
    }
    const rounds = capabilities.roundBudget === true;
    const hasBudget = rounds || capabilities.tokenBudget;
    let body: SessionGoalUpdate = {};
    try {
      if (action === "create") {
        const objective = goalObjective(text, runtime);
        const budget = hasBudget ? budgetValue(initialBudget, rounds ? "续跑轮数上限" : "Token 预算") : undefined;
        body = { objective, status: "active", ...(budget === undefined ? {} : rounds ? { roundBudget: budget } : { tokenBudget: budget }) };
      } else if (action === "budget") {
        if (!hasBudget) throw new Error("当前 Agent 不支持调整 Goal 上限。");
        const budget = budgetValue(draft.budget, rounds ? "续跑轮数上限" : "Token 预算");
        const minimum = goal ? rounds ? Math.max(goal.iterations ?? 0, goal.roundBudget ?? 0) : Math.max(goal.tokensUsed, goal.tokenBudget ?? 0) : 0;
        if (!goal || budget === undefined || budget <= minimum) throw new Error(rounds ? "新的轮数上限必须大于已续跑轮数和原上限。" : "新总预算必须大于已用 Token 数和原预算。");
        body = { status: "active", ...(rounds ? { roundBudget: budget } : { tokenBudget: budget }) };
      } else if (action !== "clear") {
        if (action === "pause" && !capabilities.pause) throw new Error("当前 Agent 不支持暂停 Goal。");
        body = { status: action === "pause" ? "paused" : "active" };
      }
    } catch (error) {
      updateDraft({ note: errorText(error) });
      return false;
    }
    updateDraft({ busy: true, note: null });
    try {
      if (action === "clear") await call(link, "DELETE /api/sessions/:id/goal", { id: sessionId });
      else await call(link, "PUT /api/sessions/:id/goal", { id: sessionId }, body);
      if (current.current === scope && (action === "create" || action === "budget" || action === "clear")) updateDraft({ budget: "" });
      return true;
    } catch (error) {
      if (current.current === scope) updateDraft({ note: errorText(error) });
      return false;
    } finally {
      if (current.current === scope) {
        updateDraft({ busy: false });
        // A response can arrive after a newer native event. Re-read instead of overwriting that event with it.
        refresh();
      }
    }
  }

  if (!session) return null;
  return { state, goal, capabilities, supported, runtime, error: data.error, draft, updateDraft, change, refresh };
}

type GoalControl = NonNullable<ReturnType<typeof useSessionGoal>>;

export function SessionGoalBar({ control, disabled }: { control: GoalControl; disabled: boolean }) {
  const { goal, capabilities, draft, change } = control;
  const [expanded, setExpanded] = useState(false);
  const [edit, setEdit] = useState<string | null>(null);
  if (!goal) return null;
  const active = goal.status === "active";
  const locked = disabled || draft.busy || !!control.state?.unavailable || !!control.error;
  const elapsed = capabilities.elapsed && Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? Math.floor(goal.timeUsedSeconds) : null;
  const status = statusLabel(goal, capabilities.roundBudget === true);
  const budget = goal.status === "budgetLimited" && (capabilities.tokenBudget || capabilities.roundBudget);
  const action = active ? "暂停目标" : budget ? "调整预算并继续" : "继续目标";
  return <div className="goal-bar" data-testid="goal-bar">
    <div className="goal-bar-row">
      <button type="button" className="goal-summary" data-testid="switch-goal" aria-expanded={expanded} onClick={() => setExpanded(value => !value)} title={goal.objective}>
        <ComposerToolIcon name="goal" size={16} />
        <strong><span data-testid="goal-status">{status}</span>的目标</strong>
        <span>{goal.objective}</span>
        {elapsed !== null && <small>· {elapsed}s</small>}
      </button>
      <button type="button" data-testid="goal-clear" aria-label="清除目标" title="清除目标" disabled={locked} onClick={() => void change("clear")}><IconTrash /></button>
      {(active ? capabilities.pause : goal.status !== "complete") &&
        <button type="button" data-testid={active ? "goal-pause" : "goal-resume"} aria-label={action} title={action} disabled={locked} onClick={() => budget ? setExpanded(true) : void change(active ? "pause" : "resume")}>
          {active ? <IconPause /> : <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3"><circle cx="8" cy="8" r="6.2" /><path d="M6.6 5.5l4 2.5-4 2.5Z" fill="currentColor" stroke="none" /></svg>}
        </button>}
      <button type="button" aria-label="编辑目标" title="编辑目标" disabled={locked} aria-expanded={edit !== null} onClick={() => setEdit(edit === null ? goal.objective : null)}><IconEdit /></button>
    </div>
    {expanded && <GoalDetails control={control} goal={goal} locked={locked} />}
    {edit !== null && <div className="goal-bar-editor">
      <textarea autoFocus className="field" aria-label="修改目标" value={edit} disabled={locked} onChange={e => setEdit(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing) setEdit(null); }} />
      <button type="button" className="btn-ghost small" disabled={draft.busy} onClick={() => setEdit(null)}>取消</button>
      <button type="button" className="btn-primary small" disabled={locked || !edit.trim()} onClick={async () => { if (await change("create", edit)) setEdit(null); }}>保存并继续</button>
    </div>}
  </div>;
}

function GoalDetails({ control, goal, locked }: { control: GoalControl; goal: SessionGoal; locked: boolean }) {
  const { state, capabilities, runtime, draft, updateDraft, change, refresh } = control;
  const format = (value: number) => value.toLocaleString("zh-CN");
  const seconds = capabilities.elapsed && Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? Math.floor(goal.timeUsedSeconds) : null;
  const elapsed = seconds === null ? null : seconds < 60 ? `${seconds} 秒` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
  const showTokens = capabilities.tokens && Number.isFinite(goal.tokensUsed) && goal.tokensUsed >= 0;
  const iterations = goal.iterations !== undefined && Number.isFinite(goal.iterations) && goal.iterations >= 0 ? goal.iterations : null;
  const rounds = capabilities.roundBudget === true;
  const hasBudget = rounds || capabilities.tokenBudget;
  const roundLimit = rounds && goal.roundBudget !== undefined && Number.isFinite(goal.roundBudget) && goal.roundBudget > 0 ? goal.roundBudget : null;
  const minimumBudget = rounds ? Math.max(goal.iterations ?? 0, goal.roundBudget ?? 0) : Math.max(goal.tokensUsed, goal.tokenBudget ?? 0);
  const runtimeNote = state?.note ?? (runtime === "codex" && goal.status !== "complete" ? "暂停续跑或清除目标不会中断当前回复；要立即停止，请使用会话的停止按钮。" : null);
  return (
    <div className="goal-details" data-testid="goal-details">
      <div className="goal-objective" data-testid="goal-objective">{goal.objective}</div>
      {(showTokens || elapsed !== null || iterations !== null || roundLimit !== null) && <div className="goal-metrics">{showTokens && <span>已用 <b>{format(goal.tokensUsed)}</b> Token{capabilities.tokenBudget ? goal.tokenBudget === null ? " · 未设预算" : ` / ${format(goal.tokenBudget)}` : ""}</span>}{elapsed !== null && <span>累计用时 {elapsed}</span>}{iterations !== null ? <span data-testid="goal-iterations">{rounds ? `已续跑 ${format(iterations)}${roundLimit === null ? "" : ` / ${format(roundLimit)}`} 轮` : `目标检查 ${format(iterations)} 次`}</span> : roundLimit !== null && <span>续跑上限 {format(roundLimit)} 轮</span>}</div>}
      {goal.lastReason?.trim() && <div className="goal-reason" data-testid="goal-reason">状态说明：{goal.lastReason}</div>}
      {goal.status === "budgetLimited" && hasBudget && <div className="goal-actions">
        <label className="goal-limit">{rounds ? "新的续跑轮数上限" : "新的 Token 总预算"}
          <input className="field" inputMode="numeric" value={draft.budget} placeholder={`大于 ${format(minimumBudget)}`} disabled={locked} onChange={event => updateDraft({ budget: event.target.value, note: null })} data-testid="goal-budget" />
        </label>
        <button type="button" className="btn-primary small" disabled={locked || !draft.budget.trim()} onClick={() => void change("budget")} data-testid="goal-budget-resume">{rounds ? "增加轮数并继续" : "增加预算并继续"}</button>
      </div>}
      <div className="goal-actions">
        {runtimeNote && <span data-testid="goal-runtime-note">{runtimeNote}</span>}
        <button type="button" className="link-btn" disabled={draft.busy} onClick={refresh}>刷新</button>
      </div>
    </div>
  );
}
