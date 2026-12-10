import { useId, useState } from "react";
import { BOT_FLOW_RETRY_LIMIT, BOT_FLOW_STAGE_LIMIT, DEFAULT_BOT_FLOW_RETRIES, type BotFlow, type BotFlowInput, type BotFlowRun, type BotFlowStage, type BotFlowStep, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconPlan, IconPlus, IconTrash } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { relativeTime } from "../lib/status.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import "./BotFlows.css";

const EMPTY_FLOWS: readonly BotFlow[] = [];
const EMPTY_RUNS: readonly BotFlowRun[] = [];
const statusLabels: Record<BotFlowRun["status"], string> = { running: "进行中", waiting: "等你决定", completed: "已完成", stopped: "已停止" };
const reasonLabels: Record<BotFlowStep["reason"], string> = { start: "开始", next: "接手", rework: "退回修改", recheck: "复验", retry: "重试", nudge: "催报结论" };

/** 协作流程 templates and their runs (2026-12-10); both reload whenever the Host publishes a Bots change. */
export function useBotFlows(link: HostLink) {
  const reloadOn = (event: { type: string }) => event.type === "bots.changed";
  const [flows] = useLiveResource({ initial: EMPTY_FLOWS, load: () => call(link, "GET /api/bot-flows"), reloadOn }, [link.url, link.token]);
  const [runs] = useLiveResource({ initial: EMPTY_RUNS, load: () => call(link, "GET /api/bot-flow-runs"), reloadOn, reloadDelay: 120 }, [link.url, link.token]);
  return { flows, runs };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const botName = (bots: readonly StudioBot[], id: string) => bots.find((bot) => bot.id === id)?.name ?? "已删除的 Bot";

/** 设置 → Bots → 通用设置: the person's flows, each a fixed order of Bots. */
export function BotFlowSettings({ link, bots, workspaces, disabled }: { link: HostLink; bots: readonly StudioBot[]; workspaces: readonly Workspace[]; disabled: boolean }) {
  const { flows } = useBotFlows(link);
  const [editing, edit] = useState<BotFlow | "new">();
  const [removing, remove] = useState<BotFlow>();
  const [error, setError] = useState("");
  const headingId = useId();
  return <section className="bot-settings-card bot-flow-settings" aria-labelledby={headingId}>
    <h4 id={headingId}>协作流程</h4>
    <p className="settings-hint">把几个 Bot 排成固定顺序，例如「方案 → 开发 → 测试」。每个阶段由该阶段的 Bot 判定是否通过；未通过时退回指定阶段修改，修完再回来复验，退回次数超过上限就停下来等你决定。</p>
    {flows.map((flow) => <div key={flow.id} className="bot-flow-row">
      <span><strong>{flow.name}</strong><small>{flow.stages.map((stage) => `${stage.name}（${botName(bots, stage.botId)}）`).join(" → ")}</small></span>
      <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => edit(flow)}>编辑</button>
      <button type="button" className="btn-ghost small" aria-label={`删除${flow.name}`} disabled={disabled} onClick={() => remove(flow)}><IconTrash /></button>
    </div>)}
    {!flows.length && <p className="settings-hint">还没有协作流程。</p>}
    <button type="button" className="link-btn bot-settings-add" disabled={disabled || bots.length < 2} onClick={() => edit("new")}><IconPlus />新建流程</button>
    {bots.length < 2 && <p className="settings-hint">至少需要 2 个 Bot。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {editing && <BotFlowDialog link={link} bots={bots} workspaces={workspaces} flow={editing === "new" ? undefined : editing} onClose={() => edit(undefined)} />}
    {removing && <ConfirmDialog title={`删除「${removing.name}」？`} action="删除" danger
      onCancel={() => remove(undefined)}
      onConfirm={() => { const flow = removing; remove(undefined); setError(""); void call(link, "DELETE /api/bot-flows/:id", { id: flow.id }).catch((err: unknown) => setError(errorText(err))); }}>
      <p className="settings-hint">正在进行的流程不受影响，会按原来的阶段继续。</p>
    </ConfirmDialog>}
  </section>;
}

type StageDraft = BotFlowStage & { key: string };
let stageKey = 0;
// A new stage gets its id at once, so a rework target picked before saving survives reordering.
const draftStage = (stage: Partial<BotFlowStage> = {}): StageDraft => ({ id: `stage-${Date.now().toString(36)}-${++stageKey}`, name: "", botId: "", instructions: "", ...stage, key: `stage-draft-${stageKey}` });

function BotFlowDialog({ link, bots, workspaces, flow, onClose }: { link: HostLink; bots: readonly StudioBot[]; workspaces: readonly Workspace[]; flow?: BotFlow; onClose(): void }) {
  const [name, setName] = useState(flow?.name ?? "");
  const [workspaceId, setWorkspaceId] = useState(flow?.workspaceId ?? "");
  const [maxRetries, setMaxRetries] = useState(String(flow?.maxRetries ?? DEFAULT_BOT_FLOW_RETRIES));
  const [stages, setStages] = useState<StageDraft[]>(() => flow?.stages.map((stage) => draftStage(stage)) ?? [draftStage({ name: "开发" }), draftStage({ name: "测试" })]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const enabled = bots.filter((bot) => bot.enabled || stages.some((stage) => stage.botId === bot.id));
  const retries = Number(maxRetries);
  const valid = !!name.trim() && stages.length >= 2 && stages.every((stage) => stage.name.trim() && stage.botId)
    && Number.isSafeInteger(retries) && retries >= 1 && retries <= BOT_FLOW_RETRY_LIMIT;
  const title = flow ? "编辑协作流程" : "新建协作流程";

  function update(index: number, change: Partial<BotFlowStage>) {
    setStages((current) => current.map((stage, i) => i === index ? { ...stage, ...change } : stage));
  }
  function move(index: number, offset: number) {
    setStages((current) => {
      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(index + offset, 0, moved!);
      // A rework target must stay before its stage; a move that breaks this falls back to "the previous stage".
      return next.map((stage, i) => stage.onFail && !next.slice(0, i).some((earlier) => earlier.id === stage.onFail) ? { ...stage, onFail: null } : stage);
    });
  }

  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    const body: BotFlowInput = { name: name.trim(), workspaceId: workspaceId || null, maxRetries: retries,
      stages: stages.map((stage) => ({ id: stage.id, name: stage.name.trim(), botId: stage.botId, instructions: stage.instructions.trim(), onFail: stage.onFail || null })) };
    try {
      if (flow) await call(link, "PUT /api/bot-flows/:id", { id: flow.id }, body);
      else await call(link, "POST /api/bot-flows", {}, body);
      onClose();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <Modal portal label={title} className="bot-dialog bot-flow-dialog" backdropClassName="bot-backdrop" busy={busy} onClose={onClose} onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <BotDialogHeader title={title} busy={busy} onClose={onClose} />
    <label className="bot-form-field">流程名称<input className="field" autoFocus required maxLength={40} placeholder="例如：修缺陷" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>
    <div className="bot-flow-dialog-row">
      <label className="bot-form-field">项目<select className="field" value={workspaceId} disabled={busy} onChange={(event) => setWorkspaceId(event.target.value)}>
        <option value="">各 Bot 的默认项目</option>
        {workspaces.filter((workspace) => !workspace.archivedAt).map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select></label>
      <label className="bot-form-field">同一阶段最多退回<input className="field" type="number" min={1} max={BOT_FLOW_RETRY_LIMIT} step={1} value={maxRetries} disabled={busy} onChange={(event) => setMaxRetries(event.target.value)} /></label>
    </div>
    <ol className="bot-flow-stages" aria-label="阶段">
      {stages.map((stage, index) => <li key={stage.key} className="bot-flow-stage">
        <div className="bot-flow-stage-head">
          <span className="bot-flow-stage-index">{index + 1}</span>
          <input className="field" aria-label={`第 ${index + 1} 阶段名称`} maxLength={20} placeholder="阶段名称" value={stage.name} disabled={busy} onChange={(event) => update(index, { name: event.target.value })} />
          <select className="field" aria-label={`第 ${index + 1} 阶段的 Bot`} value={stage.botId} disabled={busy} onChange={(event) => update(index, { botId: event.target.value })}>
            <option value="">选择 Bot</option>
            {enabled.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}{bot.enabled ? "" : "（已停用）"}</option>)}
          </select>
          <button type="button" className="btn-ghost small" aria-label={`上移第 ${index + 1} 阶段`} disabled={busy || index === 0} onClick={() => move(index, -1)}>↑</button>
          <button type="button" className="btn-ghost small" aria-label={`下移第 ${index + 1} 阶段`} disabled={busy || index === stages.length - 1} onClick={() => move(index, 1)}>↓</button>
          <button type="button" className="btn-ghost small" aria-label={`删除第 ${index + 1} 阶段`} disabled={busy || stages.length <= 2}
            onClick={() => setStages((current) => current.filter((_, i) => i !== index).map((other) => other.onFail === stage.id ? { ...other, onFail: null } : other))}><IconTrash /></button>
        </div>
        <textarea className="field" aria-label={`第 ${index + 1} 阶段的要求`} rows={2} maxLength={4_000} placeholder="这个阶段要做什么、怎样算通过" value={stage.instructions} disabled={busy}
          onChange={(event) => update(index, { instructions: event.target.value })} />
        {index > 0 && <label className="bot-flow-stage-fail">未通过时退回<select className="field" value={stage.onFail ?? ""} disabled={busy} onChange={(event) => update(index, { onFail: event.target.value || null })}>
          <option value="">上一阶段（{stages[index - 1]!.name || `第 ${index} 阶段`}）</option>
          {stages.slice(0, index - 1).map((earlier, i) => <option key={earlier.key} value={earlier.id}>{earlier.name || `第 ${i + 1} 阶段`}</option>)}
        </select></label>}
      </li>)}
    </ol>
    <button type="button" className="link-btn bot-settings-add" disabled={busy || stages.length >= BOT_FLOW_STAGE_LIMIT} onClick={() => setStages((current) => [...current, draftStage()])}><IconPlus />添加阶段</button>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-dialog-actions">
      <span className="settings-hint">第一个阶段未通过时，流程停下等你决定。</span>
      <button className="btn-ghost" type="button" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn-primary" type="submit" disabled={!valid || busy}>{busy ? "保存中…" : "保存流程"}</button>
    </footer>
  </Modal>;
}

/** The Bot home's flow section: runs this Bot takes part in, and starting one. */
export function BotFlowRuns({ link, bot, bots, onOpenSession }: { link: HostLink; bot: StudioBot; bots: readonly StudioBot[]; onOpenSession(sessionId: string): void }) {
  const { flows, runs } = useBotFlows(link);
  const [starting, setStarting] = useState(false);
  const [openId, open] = useState<string>();
  const mine = runs.filter((run) => run.stages.some((stage) => stage.botId === bot.id));
  const active = mine.filter((run) => run.status === "running" || run.status === "waiting");
  const recent = mine.filter((run) => run.status !== "running" && run.status !== "waiting").slice(0, 5);
  const opened = runs.find((run) => run.id === openId);
  const row = (run: BotFlowRun) => <button key={run.id} type="button" className="bot-workspace-line bot-flow-run-line" data-status={run.status} onClick={() => open(run.id)}>
    <IconPlan /><span>{run.title}<small>{run.flowName} · {run.status === "running" || run.status === "waiting" ? run.stages[run.stageIndex]?.name : relativeTime(run.endedAt ?? run.updatedAt)}</small></span>
    <small>{statusLabels[run.status]}</small>
  </button>;
  return <details className="bot-workspace-section bot-flow-runs" open>
    <summary><IconChevronDown />协作流程{!!active.length && <span>{active.length}</span>}</summary>
    {active.map(row)}
    {recent.map(row)}
    <button type="button" className="bot-workspace-line" disabled={!flows.length || !bot.enabled} onClick={() => setStarting(true)}>
      <IconPlus /><span>{flows.length ? "启动流程" : "在设置 → Bots 里先建一个流程"}</span>
    </button>
    {starting && <BotFlowStartDialog link={link} flows={flows} bot={bot} bots={bots} onClose={() => setStarting(false)} onStarted={(run) => { setStarting(false); open(run.id); }} />}
    {opened && <BotFlowRunDialog link={link} run={opened} onOpenSession={(id) => { open(undefined); onOpenSession(id); }} onClose={() => open(undefined)} />}
  </details>;
}

function BotFlowStartDialog({ link, flows, bot, bots, onClose, onStarted }: {
  link: HostLink; flows: readonly BotFlow[]; bot: StudioBot; bots: readonly StudioBot[]; onClose(): void; onStarted(run: BotFlowRun): void;
}) {
  const preferred = flows.find((flow) => flow.stages.some((stage) => stage.botId === bot.id)) ?? flows[0];
  const [flowId, setFlowId] = useState(preferred?.id ?? "");
  const [text, setText] = useState("");
  const [id] = useState(() => `run-${crypto.randomUUID()}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flow = flows.find((item) => item.id === flowId);
  async function start() {
    if (!flow || !text.trim() || busy) return;
    setBusy(true);
    setError("");
    try { onStarted(await call(link, "POST /api/bot-flows/:id/runs", { id: flow.id }, { id, text: text.trim() })); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return <Modal portal label="启动协作流程" className="bot-dialog" backdropClassName="bot-backdrop" busy={busy} onClose={onClose} onSubmit={(event) => { event.preventDefault(); void start(); }}>
    <BotDialogHeader title="启动协作流程" busy={busy} onClose={onClose} />
    <label className="bot-form-field">流程<select className="field" value={flowId} disabled={busy} onChange={(event) => setFlowId(event.target.value)}>
      {flows.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {flow && <p className="settings-hint">{flow.stages.map((stage) => `${stage.name}（${botName(bots, stage.botId)}）`).join(" → ")}</p>}
    <label className="bot-form-field">任务说明<textarea className="field" autoFocus required rows={6} maxLength={20_000} value={text} disabled={busy}
      placeholder="目标、范围和验收条件。每个阶段的 Bot 都会收到这段说明。" onChange={(event) => setText(event.target.value)} /></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-dialog-actions">
      <button className="btn-ghost" type="button" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn-primary" type="submit" disabled={busy || !flow || !text.trim()}>{busy ? "启动中…" : "启动"}</button>
    </footer>
  </Modal>;
}

export function BotFlowRunDialog({ link, run, onOpenSession, onClose }: { link: HostLink; run: BotFlowRun; onOpenSession(sessionId: string): void; onClose(): void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = run.status === "running" || run.status === "waiting";
  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await action(); setNote(""); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  const resolve = (action: "retry" | "pass") => act(() => call(link, "POST /api/bot-flow-runs/:id/resolve", { id: run.id }, { action, ...(note.trim() ? { note: note.trim() } : {}) }));
  return <Modal portal label={`流程：${run.title}`} className="bot-dialog bot-flow-run-dialog" backdropClassName="bot-backdrop" busy={busy} onClose={onClose}>
    <BotDialogHeader title={run.title} busy={busy} onClose={onClose} />
    <p className="settings-hint">{run.flowName} · {statusLabels[run.status]} · 开始于 {relativeTime(run.createdAt)}</p>
    <ol className="bot-flow-progress" aria-label="阶段进度">
      {run.stages.map((stage, index) => {
        const done = run.steps.some((step) => step.stageId === stage.id && step.outcome === "passed") && (run.status === "completed" || index < run.stageIndex);
        const state = run.status === "completed" || done ? "passed" : index === run.stageIndex && live ? run.status : "pending";
        return <li key={stage.id} data-state={state}><strong>{stage.name}</strong>{!!run.returns[stage.id] && <small>退回 {run.returns[stage.id]} 次</small>}</li>;
      })}
    </ol>
    {run.status === "waiting" && <div className="bot-flow-waiting" role="status">
      <strong>需要你决定</strong><p>{run.waitingReason}</p>
      <label className="bot-form-field">补充说明（可选）<textarea className="field" rows={2} maxLength={4_000} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} /></label>
      <div className="settings-row">
        <button type="button" className="btn-primary small" disabled={busy} onClick={() => void resolve("retry")}>再试一次</button>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void resolve("pass")}>判定本阶段通过</button>
      </div>
    </div>}
    <ol className="bot-flow-steps" aria-label="经过">
      {run.steps.map((step, index) => <li key={`${step.requestId}-${index}`} data-outcome={step.outcome ?? "open"}>
        <div className="bot-flow-step-head">
          <strong>{step.stageName}</strong><span>{step.resolvedBy === "person" ? "你" : step.botName}</span><small>{reasonLabels[step.reason]}</small>
          <small>{step.outcome === "passed" ? "通过" : step.outcome === "failed" ? "未通过" : index === run.steps.length - 1 && run.status === "running" ? "进行中" : "没有结论"}</small>
          {step.sessionId && <button type="button" className="link-btn" onClick={() => onOpenSession(step.sessionId!)}>打开聊天</button>}
        </div>
        {step.report && <p className="bot-flow-step-report">{step.report}</p>}
      </li>)}
    </ol>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-dialog-actions">
      {live && <button type="button" className="btn-ghost" disabled={busy} onClick={() => void act(() => call(link, "POST /api/bot-flow-runs/:id/stop", { id: run.id }))}>停止流程</button>}
      <button type="button" className="btn-primary" disabled={busy} onClick={onClose}>关闭</button>
    </footer>
  </Modal>;
}
