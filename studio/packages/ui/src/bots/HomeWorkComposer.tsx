import { type BotHomeWorkDraft, type BotHomeWorkPreview, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { useModelSummary } from "./BotSettingsSections.js";
import "./HomeWorkComposer.css";

type Action = "execute" | "lead" | "append";
type Attempt = { request: BotHomeWorkDraft; preview: BotHomeWorkPreview };

export function useHomeWorkComposer({ link, bot, sessionId, text, visibleText, eligible, disabled, profiles, onError, onOriginal, onSent }: {
  link: HostLink;
  bot?: StudioBot;
  sessionId: string | null;
  text: string;
  visibleText: string;
  eligible: boolean;
  disabled: boolean;
  profiles: readonly ModelProfile[];
  onError?(message: string): void;
  onOriginal?(taskId: string): void;
  onSent(): void;
}) {
  const active = !!bot && !!sessionId && bot.homeSessionId === sessionId && !disabled;
  const storageKey = "amo.botHomeWork." + sessionId;
  const request = useMemo((): BotHomeWorkDraft | undefined => {
    if (!active || !eligible || !sessionId || !text.trim() || text.length > 20_000) return;
    const draft = { sessionId, text: text.trim() };
    const saved = readStoredJson(storageKey) as BotHomeWorkDraft | undefined;
    const operationId = saved?.sessionId === sessionId && saved.text === draft.text && !saved.workspaceId ? saved.operationId : crypto.randomUUID();
    return { ...draft, operationId };
  }, [active, eligible, sessionId, storageKey, text]);
  const [latest, setLatest] = useState<Attempt>();
  const [pending, setPending] = useState<Attempt>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  const current = useRef(request);
  current.current = request;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const botId = bot?.id;
  useEffect(() => {
    if (!request || !botId) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, request).then(preview => {
        if (!cancelled) setLatest({ request, preview });
      }).catch(() => { if (!cancelled) setLatest(undefined); });
    }, 220);
    return () => { clearTimeout(timer); cancelled = true; };
  }, [botId, link, request, bot?.preferences, bot?.workspaceId, bot?.assignmentPolicy, bot?.profileId, bot?.permission]);

  function finish(attempt: Attempt, receipt: NonNullable<BotHomeWorkPreview["receipt"]>) {
    const key = "amo.botHomeWork." + attempt.request.sessionId;
    if ((readStoredJson(key) as BotHomeWorkDraft | undefined)?.operationId === attempt.request.operationId) writeStored(key, null);
    if (!mounted.current || current.current !== attempt.request) return;
    setPending(undefined);
    onSent();
    if (receipt.status) showToast({ text: receipt.status, error: receipt.state === "failed" || receipt.state === "unknown" });
  }

  async function dispatch(attempt: Attempt, action: Action, taskId?: string) {
    if (!botId || !attempt.preview.revision) return;
    const receipt = await call(link, "POST /api/bots/:id/home-work/dispatch", { id: botId }, {
      ...attempt.request, revision: attempt.preview.revision, action, ...(taskId ? { taskId } : {}),
      ...(attempt.preview.confirmation ? { confirm: true } : {}),
    });
    finish(attempt, receipt);
    if (action === "append" && mounted.current && current.current === attempt.request) onOriginal?.(receipt.taskId);
  }

  async function intercept(): Promise<boolean> {
    if (locked.current) return true;
    if (!request || !botId) return false;
    locked.current = true;
    setBusy(true); setError("");
    writeStoredJson(storageKey, request);
    try {
      const preview = await call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, request);
      if (!mounted.current || current.current !== request) return true;
      const attempt = { request, preview };
      setLatest(attempt);
      if (preview.receipt) { finish(attempt, preview.receipt); return true; }
      if (preview.kind === "chat") { writeStored(storageKey, null); return false; }
      if (!preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")) await dispatch(attempt, preview.kind);
      else setPending(attempt);
    } catch (err) {
      if (mounted.current && current.current === request) onError?.(err instanceof Error ? err.message : String(err));
    } finally { locked.current = false; if (mounted.current) setBusy(false); }
    return true;
  }

  async function confirm(attempt: Attempt, action: Action, taskId?: string) {
    if (locked.current || attempt.request !== current.current) return;
    locked.current = true;
    setBusy(true); setError("");
    try { await dispatch(attempt, action, taskId); }
    catch (err) { if (mounted.current && current.current === attempt.request) setError(err instanceof Error ? err.message : String(err)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  const prepared = pending && pending.request === request ? pending : undefined;
  const preview = latest && latest.request === request ? latest.preview : undefined;
  // Ordinary conversation never needs a bar. Only a prior grant can make Send start work immediately.
  const hint = preview?.project && !preview.receipt && !preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")
    ? <small className="bot-home-work-hint" role="status">{preview.project.name} · 发送后{preview.kind === "lead" ? "新建主控任务并带队" : "新建普通任务并开工"}{preview.fileAccess && " · " + preview.fileAccess}</small> : null;
  const dialog = prepared && bot ? <HomeWorkDialog link={link} bot={bot} profile={profiles.find(p => p.id === bot.profileId)} attempt={prepared} visibleText={visibleText}
    busy={busy} error={error} onClose={() => setPending(undefined)} confirm={(action, taskId) => void confirm(prepared, action, taskId)}
    onOriginal={onOriginal} /> : null;
  return { intercept, hint, dialog, busy };
}

function HomeWorkDialog({ link, bot, profile, attempt, visibleText, busy, error, onClose, confirm, onOriginal }: {
  link: HostLink; bot: StudioBot; profile?: ModelProfile; attempt: Attempt; visibleText: string; busy: boolean; error: string;
  onClose(): void; confirm(action: Action, taskId?: string): void; onOriginal?(taskId: string): void;
}) {
  const heading = useId();
  const model = useModelSummary(link, bot, profile);
  const plan = attempt.preview;
  const title = plan.kind === "existing" ? "核对原任务" : plan.kind === "project" ? "请确认开工项目" :
    plan.kind === "lead" ? "确认建主控任务并带队？" : "确认建普通任务并开工？";
  const [original, setOriginal] = useState(plan.candidates?.length === 1 ? plan.candidates[0]!.taskId : "");
  const card = plan.candidates?.find(row => row.taskId === original);
  return <Modal portal labelledBy={heading} busy={busy} onClose={onClose} className="bot-home-work-dialog">
    <h2 id={heading}>{title}</h2>
    <div className="bot-home-work-identity"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={30} /><strong>{bot.name}</strong>{model.content}</div>
    {plan.project && <div className="side-note">开工项目 {plan.project.name}</div>}
    <blockquote>{visibleText.trim()}</blockquote>
    {plan.confirmation && <>
      <p>确认后立即{plan.kind === "lead" ? "建主控任务，由机器人带队分工" : "建普通任务，由机器人独立开工"}。只记住这个机器人在本项目的这类委托，下次发送同类要求会直接开工。可在「工作范围」单独撤销。</p>
      <p className="side-note">接单不会扩大文件权限。{plan.fileAccess}取消会保留草稿，不建卡。</p>
    </>}
    {plan.kind === "project" && <p>项目不明确或超出工作范围，尚未开工。请核对项目名单，并在消息里写明已授权项目的完整名称或编号。</p>}
    {plan.kind === "existing" && (plan.candidates?.length ? <>
      <label>原任务 <select value={original} disabled={busy} onChange={e => setOriginal(e.target.value)}>
        <option value="">选择原任务</option>
        {plan.candidates.map(row => <option key={row.taskId} value={row.taskId}>{row.title} · {row.taskId}</option>)}
      </select></label>
      {card && <div className="bot-home-work-actions">
        <button className="link-btn" type="button" disabled={busy || !onOriginal} onClick={() => onOriginal?.(card.taskId)}>打开原任务</button>
        <button className="btn-primary small" type="button" disabled={busy || !card.canAppend} onClick={() => confirm("append", card.taskId)}>追加要求</button>
      </div>}
    </> : <p>请补充原任务的标题或编号，或者先发消息查找原任务。</p>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-home-work-actions">
      <button className="btn-ghost small" type="button" disabled={busy} autoFocus onClick={onClose}>取消</button>
      {plan.kind === "execute" && <button className="btn-primary small" type="button" disabled={busy} onClick={() => confirm("execute")}>确认建卡并开工</button>}
      {plan.kind === "lead" && <button className="btn-primary small" type="button" disabled={busy} onClick={() => confirm("lead")}>确认建卡并带队</button>}
    </footer>
  </Modal>;
}
