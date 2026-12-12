import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BotDeliveryStat, ModelProfile, StudioBot, Task } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { ActionMenu } from "../lib/ActionMenu.js";
import { Modal } from "../lib/Modal.js";
import { ReplaceLeadDialog } from "../bots/LeadLifecycle.js";
import type { LeadDirectory } from "../bots/LeadAppointment.js";
import { shortModel } from "../lib/profiles.js";
import { effortLabel } from "../lib/choices.js";
import { executionHolder, heldTasks, holderCandidateBlock, holderModel, holderRecordText, holderSourceLabel, holderSourceTitle, holderSwitchBlock } from "./holder.js";
import "../bots/lead-appointment.css";
import "./holder.css";

// 持卡人标签 and 换持卡人 (Bot 持卡 step 2b, 2026-12-11, plans/bot-card-holder.md 「界面」2 和 4). The card's model tag
// becomes its holder: Bot · model, 人工改 when the person changed the model, 切换中 while the Host waits for the turn to
// end. The person switches from the task page's tag or the canvas card's right-click menu; a lead switches with
// task_holder_set (step 3), and the tag then says 主控派 / 主控换 with the lead's reason on hover.

const errorText = (err: unknown) => err instanceof HostApiError || err instanceof Error ? err.message : String(err);

export function RouteDeclineMark({ task }: { task: Task }) {
  if (!task.holderReason || task.holderBot || task.lead) return null;
  return <span className="holder-mark" data-testid="route-decline" title={`派工时改用兜底模型的理由：${task.holderReason}`}>改派理由</span>;
}

/** The holder as one line: on canvas cards (read-only) and inside the task page's tag. Null without a Bot or a switch. */
export function HolderBadge({ task, bots, profiles, size = 16 }: { task: Task; bots: readonly StudioBot[]; profiles: readonly ModelProfile[]; size?: number }) {
  const holder = executionHolder(task);
  const pending = task.holderSwitch;
  if (pending && pending.state !== "failed") {
    const to = pending.to;
    return <span className="holder-badge" data-state="switching" data-testid="holder-badge" title={pending.state === "starting" ? "已换好，正在用新 Bot 开会话" : "等这张卡当前的回合和没答的问题结束，再换"}>
      <span className="holder-switching">切换中</span>
      <span aria-hidden="true">→</span>
      {to ? <><BotAvatar name={to.name} avatar={to.avatar} size={size} /><span className="holder-name">{to.name}</span></> : <span className="holder-name">不用 Bot</span>}
    </span>;
  }
  if (!holder) return null;
  const profile = (id: string) => profiles.find((p) => p.id === id);
  const override = task.modelOverride;
  const model = holderModel(task, bots, profiles);
  const strength = (effort?: string | null) => effort === undefined ? "" : ` · 思考强度 ${effort ? effortLabel(effort) : "默认"}`;
  const by = holderSourceLabel(task);
  return <span className="holder-badge" data-testid="holder-badge" data-state={pending?.state === "failed" ? "failed" : undefined}>
    <BotAvatar name={holder.name} avatar={holder.avatar} size={size} />
    <span className="holder-name" title={holder.name}>{holder.name}</span>
    {model && <span className="holder-model" title={model}>· {model}</span>}
    {override && <span className="holder-mark" data-testid="holder-override" title={`人工调整了这张卡的型号或思考强度\n原来：${override.from.model ?? shortModel(profile(override.from.profileId))}${strength(override.from.effort)}\n现在：${model}${strength(override.to.effort)}`}>人工改</span>}
    {by && <span className="holder-mark" data-testid="holder-source" title={holderSourceTitle(by, task.holderReason)}>{by}</span>}
    {!by && task.holderReason && <span className="holder-mark" title={`换人理由：${task.holderReason}`}>理由</span>}
    {pending?.state === "failed" && <span className="holder-mark" data-state="failed" title={pending.error ?? "换持卡人没有完成"}>切换失败</span>}
  </span>;
}

/** The task page's holder tag: the badge with its menu (换持卡人… / 取下 Bot, or 取消切换 while one waits). */
export function HolderTag({ link, task, tasks, bots, profiles, running = false, onError }: { link: HostLink; task: Task; tasks: readonly Task[]; bots: readonly StudioBot[]; profiles: readonly ModelProfile[]; running?: boolean; onError(text: string): void }) {
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLElement }>();
  const [dialog, setDialog] = useState<{ off: boolean }>();
  const [busy, setBusy] = useState(false);
  if (!executionHolder(task) && !task.holderSwitch) return null;
  const pending = task.holderSwitch;
  const blocked = holderSwitchBlock(task);
  const cancel = async () => {
    if (!pending || busy) return;
    setBusy(true);
    try { await call(link, "POST /api/tasks/:id/holder/cancel", { id: task.id }, { operationId: pending.operationId }); }
    catch (err) { onError(errorText(err)); }
    finally { setBusy(false); }
  };
  const actions = pending && pending.state !== "failed"
    ? [[{ label: "取消切换", run: () => void cancel(), disabled: busy || pending.state === "starting", title: pending.state === "starting" ? "已经换好，正在开新会话，不能再取消" : undefined }]]
    : [
        [{ label: "换持卡人…", run: () => setDialog({ off: false }), disabled: !!blocked, title: blocked }],
        [executionHolder(task) && { label: "取下 Bot", run: () => setDialog({ off: true }), disabled: !!blocked, title: blocked, danger: true }],
        ...(pending?.state === "failed" ? [[{ label: "清除失败的切换", run: () => void cancel(), disabled: busy }]] : []),
      ];
  return <>
    <button type="button" className="holder-tag" aria-haspopup="menu" aria-expanded={!!menu} aria-label="持卡人" data-testid="holder-tag"
      onClick={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        setMenu(menu ? undefined : { x: box.right, y: box.bottom + 4, trigger: e.currentTarget });
      }}>
      <HolderBadge task={task} bots={bots} profiles={profiles} size={18} />
      <span className="holder-caret" aria-hidden="true">▾</span>
    </button>
    {menu && createPortal(<ActionMenu label="持卡人" testId="holder-menu" at={menu} trigger={menu.trigger} focus alignEnd groups={actions} onClose={() => setMenu(undefined)} />, document.body)}
    {dialog && <HolderSwitchDialog link={link} task={task} tasks={tasks} bots={bots} profiles={profiles} takeOff={dialog.off} running={running} onClose={() => setDialog(undefined)} />}
  </>;
}
/**
 * A lead card's holder is its current term: the header tag shows that Bot, and switching it is the existing
 * 更换负责机器人 (a lead hand-over), not a new flow.
 */
export function LeadHolderTag({ directory, task }: { directory: LeadDirectory; task: Task }) {
  const [open, setOpen] = useState(false);
  const projected = task.botLead?.kind === "appointed" ? task.botLead : undefined;
  if (!projected) return null;
  const term = projected.term;
  const can = !task.archivedAt && term.state === "active";
  return <>
    <button type="button" className="holder-tag" data-testid="holder-tag" aria-label="持卡人" disabled={!can} title={can ? "更换负责这张主控卡的机器人" : undefined} onClick={() => setOpen(true)}>
      <span className="holder-badge" data-testid="holder-badge">
        <BotAvatar name={term.name} avatar={term.avatar} size={18} />
        <span className="holder-name" title={term.name}>{term.name}</span>
        {term.reason && <span className="holder-mark" title={`换人理由：${term.reason}`}>理由</span>}
      </span>
      {can && <span className="holder-caret" aria-hidden="true">▾</span>}
    </button>
    {open && <ReplaceLeadDialog directory={directory} task={task} term={term} canReopen={projected.canReopen} onClose={() => setOpen(false)} />}
  </>;
}

/**
 * 换持卡人: the Bots with the reason each one cannot take the card, 「不用 Bot，只用模型」 when a Bot holds it, and an
 * optional reason (shown on the card) and handoff note. One operation id per opened dialog, so a retry cannot switch twice.
 */
export function HolderSwitchDialog({ link, task, tasks, bots, profiles, takeOff = false, running = false, onClose }: { link: HostLink; task: Task; tasks: readonly Task[]; bots: readonly StudioBot[]; profiles: readonly ModelProfile[]; takeOff?: boolean; running?: boolean; onClose(): void }) {
  const titleId = useId();
  const holder = executionHolder(task);
  const [pick, setPick] = useState<string | null | undefined>(takeOff ? null : undefined);
  const [reason, setReason] = useState("");
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const operationId = useRef(`holder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const blocked = holderSwitchBlock(task);
  const profile = (id: string) => profiles.find((p) => p.id === id);
  // 交付统计 (step 6): counted by the Host at each review; reloaded when a review lands while the dialog is open.
  const [stats] = useLiveResource<{ botId: string; rows: BotDeliveryStat[] }[] | undefined>({
    initial: undefined,
    load: takeOff ? null : () => call(link, "GET /api/bots/delivery-stats"),
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, takeOff]);
  const submit = async () => {
    if (pick === undefined || busy || blocked) return;
    setBusy(true);
    setError(undefined);
    try {
      await call(link, "POST /api/tasks/:id/holder", { id: task.id }, {
        operationId: operationId.current, botId: pick,
        ...(reason.trim() ? { reason: reason.trim() } : {}), ...(summary.trim() ? { summary: summary.trim() } : {}),
      });
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return <Modal labelledBy={titleId} className="lead-appointment holder-dialog" testId="holder-dialog" busy={busy} onClose={onClose} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <h2 id={titleId}>{takeOff ? "取下 Bot" : "换持卡人"}</h2>
    <p className="drawer-note">{task.title || "这张卡"}{holder ? ` 现在由 ${holder.name} 持有。` : " 现在没有 Bot 持有。"}</p>
    {blocked && <p className="holder-warn" role="alert">{blocked}</p>}
    {!blocked && running && <p className="holder-warn" role="status">这张卡有回合在跑，这一轮结束后再换。等待期间可以取消。</p>}
    {!takeOff && <div className="holder-choices" role="radiogroup" aria-label="选择持卡人">
      {bots.map((bot) => {
        const why = holderCandidateBlock(bot, task, tasks, profiles);
        const model = bot.model ?? shortModel(profile(bot.profileId));
        return <label key={bot.id} className="holder-choice" data-disabled={why ? "" : undefined} title={why}>
          <input type="radio" name={`${titleId}-bot`} checked={pick === bot.id} disabled={!!why || busy} onChange={() => setPick(bot.id)} />
          <BotAvatar name={bot.name} avatar={bot.avatar} size={24} />
          <span className="holder-choice-text">
            <strong>{bot.name}<span className="holder-model"> · {model}</span></strong>
            <span className="drawer-note">{why ?? (bot.purpose.split("\n")[0] || "没写职责")}</span>
            {stats && <span className="drawer-note holder-record" data-testid="holder-record">{holderRecordText(stats.find((s) => s.botId === bot.id)?.rows ?? [], task.workspaceId, heldTasks(bot.id, tasks).length)}</span>}
          </span>
        </label>;
      })}
      {!bots.length && <p className="drawer-note">还没有 Bot。先在 Bot 页新建一个。</p>}
      {holder && <label className="holder-choice">
        <input type="radio" name={`${titleId}-bot`} checked={pick === null} disabled={busy} onChange={() => setPick(null)} />
        <span className="holder-choice-none" aria-hidden="true" />
        <span className="holder-choice-text"><strong>不用 Bot，只用模型</strong><span className="drawer-note">新会话照这张卡原来的模型开，不带 Bot 的职责和经验。</span></span>
      </label>}
    </div>}
    {takeOff && <p>取下后这张卡不再由 Bot 持有，之后的新会话只用模型。{task.column === "doing" ? "当前会话会归档，不会自动开新会话。" : ""}</p>}
    <fieldset disabled={busy}>
      {!takeOff && <label className="lead-field"><span>换人理由（选填，显示在卡上）</span>
        <input className="field" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></label>}
      {!takeOff && task.column === "doing" && <label className="lead-field"><span>交接备注（选填，写进新会话的第一句话）</span>
        <textarea className="field" value={summary} maxLength={8000} onChange={(e) => setSummary(e.target.value)} /></label>}
    </fieldset>
    {error && <p className="holder-warn" role="alert">{error}</p>}
    <div className="lead-actions">
      <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" className={takeOff ? "btn-danger" : "btn-primary"} disabled={busy || !!blocked || pick === undefined}>{takeOff ? "取下 Bot" : "换"}</button>
    </div>
  </Modal>;
}
