import { useEffect, useId, useRef, useState } from "react";
import type { BotLeadAppointmentInput, BotLeadChoice, BotLeadOperationReceipt, BotLeadUserSource, DecisionRequest, Id, ModelProfile, StudioBot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { readStored, writeStored } from "../lib/stored.js";
import { leadBotProfiles, newBotDraft } from "./roster.js";
import type { LeadAttentionTarget } from "./lead-navigation.js";
import { useSettings } from "../settings/useSettings.js";
import "./lead-appointment.css";

export type LeadCanvasOpen = (topicId: Id, taskId: Id, attention?: LeadAttentionTarget) => void;

export interface LeadDirectory {
  link: HostLink;
  tasks: readonly Task[];
  topics: readonly Topic[];
  workspaces: readonly Workspace[];
  profiles: readonly ModelProfile[];
  bots: readonly StudioBot[];
  decisions?: readonly DecisionRequest[];
  originTopicId?: Id;
  onCanvas: LeadCanvasOpen;
  onTask(taskId: Id, sessionId?: Id): void;
}

export interface LeadSeed {
  source: BotLeadUserSource;
  intent: "continue" | "upgrade";
  taskId?: Id;
  topicId?: Id;
  profileId?: Id;
  title?: string;
  topicTitle?: string;
  text?: string;
  summary?: string;
  fixedTarget?: boolean;
}

export function appointmentSourceKey(source: BotLeadUserSource) {
  if (source.kind === "bot-request") return `request:${source.requestId}`;
  if (source.kind === "user-message") return `message:${source.sessionId}:${source.messageId}`;
  return null;
}

export function operationKey(source: BotLeadUserSource) {
  const key = appointmentSourceKey(source);
  return key ? `amo.lead-operation:${key}` : null;
}

export function appointmentTargets(tasks: readonly Task[], topics: readonly Topic[], topicId?: Id) {
  const live = new Set(topics.filter((topic) => !topic.archivedAt).map((topic) => topic.id));
  return tasks.filter((task) => task.lead && !task.managerTaskId && !task.archivedAt && !task.remote && task.topicId && live.has(task.topicId) &&
    (!topicId || task.topicId === topicId) && task.botLead?.kind === "appointed" && task.botLead.term.state === "active");
}

export function leadTargetLabel(target: Task, topics: readonly Topic[], workspaces: readonly Workspace[]) {
  const topic = topics.find((item) => item.id === target.topicId);
  const workspace = workspaces.find((item) => item.id === target.workspaceId);
  const owner = target.botLead?.kind === "appointed" ? target.botLead.term.name : "";
  return [topic?.title, target.title || "未命名目标", owner, workspace && `${workspace.name}（${workspace.path}）`].filter(Boolean).join(" · ");
}

export function openLeadReceipt(directory: Pick<LeadDirectory, "onCanvas" | "onTask">, receipt: BotLeadOperationReceipt) {
  if (receipt.action !== "worker" && receipt.topicId && receipt.state.kind !== "pending-upgrade") directory.onCanvas(receipt.topicId, receipt.taskId);
  else directory.onTask(receipt.taskId);
}

export function LeadAppointment({ directory, seed, onClose, onReceipt }: { directory: LeadDirectory; seed: LeadSeed; onClose(): void; onReceipt(receipt: BotLeadOperationReceipt): void }) {
  const { link, tasks, topics, workspaces, profiles, bots } = directory;
  const heading = useId();
  const intent = seed.intent;
  const upgrade = intent === "upgrade";
  const eligibleProfiles = leadBotProfiles(profiles);
  const eligibleBots = bots.filter((item) => item.enabled && eligibleProfiles.some((profile) => profile.id === item.profileId));
  const targets = appointmentTargets(tasks, topics, seed.topicId).filter((item) => !seed.fixedTarget || item.id === seed.taskId);
  const original = upgrade ? tasks.find((item) => item.id === seed.taskId) : undefined;
  const [targetId, setTargetId] = useState(!upgrade && seed.taskId ? seed.taskId : seed.topicId && targets.length === 1 ? targets[0]!.id : "");
  const picked = targets.find((item) => item.id === targetId);
  const term = picked?.botLead?.kind === "appointed" ? picked.botLead.term : undefined;
  const termKey = term ? `${term.termId}:${term.generation}` : "";
  const [pickedTerm, setPickedTerm] = useState(termKey);
  const [botId, setBotId] = useState(eligibleBots.length === 1 ? eligibleBots[0]!.id : "");
  const [topicTitle, setTopicTitle] = useState(seed.topicTitle ?? seed.title?.slice(0, 100) ?? "");
  const [text, setText] = useState(seed.summary ?? seed.text ?? "");
  const [reopen, setReopen] = useState(false);
  // 总主控的共享执行树 (2026-12-02): on by default for a task becoming a top lead; off keeps everyone in the project folder.
  // Offered only by a Host that has it (an older one would ignore the choice).
  const [useWorktree, setUseWorktree] = useState(true);
  const liveSettings = useSettings(link);
  const leadTrees = liveSettings?.leadTrees === true;
  const routingConfig = liveSettings?.routingConfig;
  const [newBotName, setNewBotName] = useState("");
  const [profileId, setProfileId] = useState(eligibleProfiles.find((profile) => profile.id === seed.profileId)?.id ?? eligibleProfiles[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<BotLeadOperationReceipt>();
  const attempt = useRef<{ payload: string; id: Id } | null>(null);
  const pending = useRef(false);
  const storageKey = operationKey(seed.source);
  const completed = picked?.column === "done" || picked?.column === "review";
  const selectedBot = eligibleBots.find((item) => item.id === botId);
  const choice: BotLeadChoice | undefined = selectedBot ? { botId: selectedBot.id } : botId === "new" && newBotName.trim() && eligibleProfiles.some((profile) => profile.id === profileId)
    ? { newBot: { ...newBotDraft(profiles), name: newBotName.trim(), profileId, workspaceId: original?.workspaceId ?? null } }
    : undefined;
  const maySubmit = upgrade ? !!choice && !!original && !!text.trim() && (!!original.topicId || !!topicTitle.trim())
    : !!term && pickedTerm === termKey && !!text.trim() && (!completed || reopen);

  useEffect(() => {
    const id = storageKey && readStored(storageKey);
    if (!id) return;
    let current = true;
    void call(link, "GET /api/bot-leads/operations/:id", { id }).then((view) => {
      if (current && !pending.current) setReceipt(view.receipt);
    }).catch(() => {});
    return () => { current = false; };
  }, [link.url, link.token, storageKey]);

  async function submit() {
    if (!maySubmit || pending.current || receipt) return;
    let input: BotLeadAppointmentInput;
    const base = { operationId: "", source: seed.source };
    if (intent === "continue" && picked && term) {
      input = { ...base, intent, taskId: picked.id, expectedTerm: { termId: term.termId, generation: term.generation }, text: text.trim(), purpose: reopen ? "reopen" : "work" };
    } else if (intent === "upgrade" && original && choice) {
      input = { ...base, ...choice, intent, taskId: original.id, expectedTerm: null, summary: text.trim(), ...(!original.topicId ? { topicTitle: topicTitle.trim() } : {}),
        ...(leadTrees && !original.managerTaskId && !original.lead && !useWorktree ? { useWorktree: false } : {}) };
    } else return;
    const payload = JSON.stringify(input);
    if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
    const id = attempt.current.id;
    if (storageKey) writeStored(storageKey, id);
    pending.current = true; setBusy(true); setError("");
    try {
      if (intent === "upgrade" && original && !original.routingGroupId && routingConfig?.groups.length) {
        const nextGroupId = selectedBot?.routingGroupId || routingConfig.defaultGroupId;
        if (nextGroupId) {
          await call(link, "PATCH /api/tasks/:id", { id: original.id }, { routingGroupId: nextGroupId });
        }
      }
      const result = await call(link, "POST /api/bot-leads/appointments", {}, { ...input, operationId: id });
      if (storageKey) writeStored(storageKey, result.operationId);
      onReceipt(result);
    } catch (err) {
      const details = err instanceof HostApiError ? err.details : undefined;
      if (details?.reason === "source-already-accepted") {
        if (storageKey) writeStored(storageKey, details.receipt.operationId);
        onReceipt(details.receipt);
      } else {
        setError(details?.reason === "stale-term" ? "主控已变化。请核对当前收件人后重新发送。" : err instanceof Error ? err.message : String(err));
      }
    } finally { pending.current = false; setBusy(false); }
  }

  const header = upgrade ? "选择机器人继续交接" : "交给已有主控";
  const projectName = (id: Id) => workspaces.find((item) => item.id === id)?.name ?? "未知项目";
  return <Modal portal className="lead-appointment" labelledBy={heading} testId="lead-appointment" busy={busy} onClose={onClose}
    onKeyDown={(event) => {
      if (event.key !== "Tab") return;
      const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)")].filter((item) => item.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget.querySelector("form"))) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus();
      }
    }}
    onSubmit={(event) => { event.preventDefault(); if (receipt) onReceipt(receipt); else void submit(); }}>
    <h2 className="modal-title" id={heading}>{header}</h2>
    {receipt ? <p role="status">这条请求已有承接。可打开对应工作查看当前状态。</p> : <fieldset disabled={busy}>
      {!upgrade ? <>
        <label className="stack-field">收件目标<select className="field" value={targetId} disabled={!!seed.fixedTarget} onChange={(event) => {
          const id = event.target.value;
          const next = targets.find((item) => item.id === id)?.botLead;
          setPickedTerm(next?.kind === "appointed" ? `${next.term.termId}:${next.term.generation}` : "");
          setTargetId(id); setReopen(false); setError("");
        }}>
          <option value="">选择专题、目标与主控…</option>{targets.map((item) => {
            const label = leadTargetLabel(item, topics, workspaces);
            return <option key={item.id} value={item.id}>{label}{targets.some((other) => other.id !== item.id && leadTargetLabel(other, topics, workspaces) === label) ? ` · ${item.id.slice(-6)}` : ""}</option>;
          })}
        </select></label>
        {!targets.length && <span className="side-note">这里还没有可接收追加的主控任务。</span>}
        {picked && <p className="lead-target" title={leadTargetLabel(picked, topics, workspaces)}>{leadTargetLabel(picked, topics, workspaces)}</p>}
        {term && pickedTerm !== termKey && <div className="lead-mode"><span role="status">收件主控已变化。</span><button type="button" className="link-btn" onClick={() => setPickedTerm(termKey)}>选用当前主控</button></div>}
        {completed && <div className="lead-mode"><label><input type="checkbox" checked={reopen} onChange={(event) => setReopen(event.target.checked)} />重开这项工作</label></div>}
      </> : <>
        {original && <p className="lead-target">{original.title || "未命名任务"} · {projectName(original.workspaceId)} · {topics.find((item) => item.id === original.topicId)?.title ?? "新建专题"}
          {original.managerTaskId && <> · 直属主控 {tasks.find((item) => item.id === original.managerTaskId)?.title ?? "待核对"}</>}</p>}
        {!original?.topicId && <label className="stack-field">新专题名称<input className="field" maxLength={100} value={topicTitle} onChange={(event) => setTopicTitle(event.target.value)} /></label>}
        <label className="stack-field">负责机器人<select className="field" value={botId} onChange={(event) => setBotId(event.target.value)}><option value="">选择可用机器人…</option>
          {eligibleBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name} · {eligibleProfiles.find((profile) => profile.id === bot.profileId)?.label}{bot.workspaceId ? ` · ${projectName(bot.workspaceId)}` : ""}{eligibleBots.some((other) => other.id !== bot.id && other.name === bot.name) ? ` · ${bot.id.slice(-6)}` : ""}</option>)}
          {!!eligibleProfiles.length && <option value="new">快速创建并任命机器人…</option>}</select></label>
        {botId === "new" && <>
          <label className="stack-field">机器人名称<input className="field" maxLength={100} value={newBotName} onChange={(event) => setNewBotName(event.target.value)} /></label>
          <label className="stack-field">模型配置<select className="field" value={profileId} onChange={(event) => setProfileId(event.target.value)}>{eligibleProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}</select></label>
        </>}
        {leadTrees && original && !original.managerTaskId && !original.lead && <div className="lead-mode">
          <label><input type="checkbox" checked={useWorktree} onChange={(event) => setUseWorktree(event.target.checked)} />使用独立工作树</label>
          <span className="side-note">{useWorktree ? "Git 项目里主控和下级任务共用一棵工作树，主控在里面只读查看。工作树从项目当前提交开始，原目录里没提交的改动不会带过去。" : "主控和下级任务都在项目原目录里执行。"}</span>
        </div>}
      </>}
      <label className="stack-field" htmlFor={`${heading}-text`}>
        {upgrade ? "交接说明、未决问题与证据" : "追加工作"}
      </label>
      <textarea id={`${heading}-text`} className="field" rows={4} maxLength={20000} value={text} onChange={(event) => setText(event.target.value)} />
    </fieldset>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="lead-actions">
      <button type="button" className="btn-ghost small" disabled={busy} onClick={onClose}>取消</button>
      <button type="submit" className="btn-primary small" disabled={busy || (!receipt && !maySubmit)}>{busy ? "正在办理…" : receipt ? "打开已有承接" : intent === "continue" ? reopen ? "确认重开并追加" : "发送给主控" : "任命机器人"}</button>
    </div>
  </Modal>;
}
