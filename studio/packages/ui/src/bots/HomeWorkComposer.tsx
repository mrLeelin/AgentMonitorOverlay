import { type BotHomeWorkDraft, type BotHomeWorkPreview, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { dismissToast, showToast } from "../lib/toast.js";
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
    if (action === "append" && !receipt.status && mounted.current && current.current === attempt.request) {
      const title = attempt.preview.candidates?.find(row => row.taskId === receipt.taskId)?.title;
      showToast({ key: "bot-append:" + attempt.request.sessionId, text: (receipt.state === "started" ? "已在原任务排队" : "已发送到原任务") + (title ? " · " + title : "") });
    }
    finish(attempt, receipt);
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
      // A stale destination must never turn a follow-up into a newly authorised task.
      if (latest?.request === request && latest.preview.kind === "existing" && preview.kind !== "existing")
        throw new Error("原任务状态已变化，消息尚未发送。请核对原任务后再发送。");
      if (preview.kind === "chat") { writeStored(storageKey, null); return false; }
      if (preview.kind === "existing" && preview.appendTaskId && latest?.request === request && latest.preview.revision === preview.revision)
        await dispatch(attempt, "append", preview.appendTaskId);
      else if (!preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")) await dispatch(attempt, preview.kind);
      else {
        dismissToast("bot-append:" + attempt.request.sessionId);
        setPending(attempt);
      }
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
    catch (err) {
      if (!mounted.current || current.current !== attempt.request) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      if (!botId || action !== "append") return;
      try {
        const preview = await call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, attempt.request);
        if (!mounted.current || current.current !== attempt.request || preview.receipt || preview.revision === attempt.preview.revision) return;
        const refreshed = { request: attempt.request, preview: preview.kind === "existing" ? { ...preview, appendTaskId: undefined } : { kind: "existing" as const, candidates: [] } };
        setPending(refreshed);
        setLatest(refreshed);
        setError("原任务状态或授权已变化，已保留草稿。请重新选择收件任务。");
      } catch { /* Retain the original error and the unsent draft. */ }
    }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  const prepared = pending && pending.request === request ? pending : undefined;
  const preview = latest && latest.request === request ? latest.preview : undefined;
  const original = preview?.candidates?.find(row => row.taskId === preview.appendTaskId);
  const hint = original ? <small className="bot-home-work-hint" role="status">{original.project} · 发送到原任务「{original.title}」</small>
    : preview?.project && !preview.receipt && !preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")
    ? <small className="bot-home-work-hint" role="status"><b>{preview.project.name}</b> · 发送后创建任务，{preview.kind === "lead" ? "由它带队分工" : "由它独立执行"}{preview.execution && (preview.execution.useWorktree ? " · 按当前提交开工作树（Git 项目）" : " · 原目录，含未提交改动")}{preview.fileAccess && " · " + preview.fileAccess}</small>
    : preview?.kind === "existing" ? <small className="bot-home-work-hint" role="status">发送前选择原任务，核对接收人后再追加</small> : null;
  const dialog = prepared && bot ? <HomeWorkDialog key={prepared.preview.revision} link={link} bot={bot} profile={profiles.find(p => p.id === bot.profileId)} attempt={prepared} visibleText={visibleText}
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
  const title = plan.kind === "existing" ? (plan.candidates && plan.candidates.length > 1 ? "继续哪个任务？" : "核对原任务") :
    plan.kind === "project" ? "请确认开工项目" : "确认创建任务？";
  const [original, setOriginal] = useState(plan.appendTaskId ?? "");
  const [query, setQuery] = useState("");
  const [base, setBase] = useState<string>();
  useEffect(() => {
    if (!plan.project || !plan.execution) return;
    let active = true;
    void call(link, "GET /api/workspaces/:id/git/status", { id: plan.project.id }).then(repo => {
      if (active) setBase(repo.repo ? [repo.branch ?? "分离的 HEAD", repo.head?.slice(0, 10) ?? "暂无提交"].join(" · ") : "无可用 Git 基线");
    }, () => { if (active) setBase("未能读取 Git 基线"); });
    return () => { active = false; };
  }, [link, plan]);
  const choices = (plan.candidates ?? []).filter(row => [row.title, row.project, row.taskId].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const groups = [...new Set(choices.map(row => row.workspaceId))];
  const card = plan.candidates?.find(row => row.taskId === original);
  return <Modal portal labelledBy={heading} busy={busy} onClose={onClose} className="bot-home-work-dialog">
    <h2 id={heading}>{title}</h2>
    <div className="bot-home-work-identity"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={30} /><strong>{bot.name}</strong>{model.content}</div>
    {plan.project && <div className="bot-home-project"><strong>{plan.kind === "existing" ? "所属项目" : "开工项目"} {plan.project.name}</strong>
      {plan.execution && <>
        <span>{plan.execution.path}</span>
        <small>{base ?? "正在核对项目版本"}</small>
        <span>{plan.execution.useWorktree ? "有 Git 提交时从当前提交创建独立工作树，不包含未提交改动。无提交时使用原目录。" : "使用项目原目录，包含当前未提交的改动。"}</span>
      </>}
    </div>}
    <blockquote>{visibleText.trim()}</blockquote>
    {plan.confirmation && <>
      <p>确认后立即创建任务，{plan.kind === "lead" ? "由它带队分工" : "由它独立执行"}。下次发送本项目的同类要求时，权限和执行位置一致才会直接开工。可在「工作范围」撤销授权。</p>
      <p className="side-note">接单不会扩大文件权限。{plan.fileAccess}取消会保留草稿，不建卡。</p>
    </>}
    {plan.kind === "project" && <p>项目不明确或超出工作范围，尚未开工。请核对项目名单，并在消息里写明已授权项目的完整名称或编号。</p>}
    {plan.kind === "existing" && (plan.candidates?.length ? <>
      <input className="field" type="search" aria-label="搜索原任务" placeholder="搜索项目或任务" value={query} disabled={busy} onChange={e => { setQuery(e.target.value); setOriginal(""); }}/>
      <div className="bot-home-targets" role="group" aria-label="原任务">
        {!choices.length && <p className="side-note">没有匹配的任务</p>}
        {groups.map(id => {
          const rows = choices.filter(row => row.workspaceId === id);
          return <section key={id ?? "project"}>
            {!plan.project && <small>{rows[0]?.project}</small>}
            {rows.map(row => <button type="button" key={row.taskId} title={row.title} disabled={busy} aria-pressed={row.taskId === original} onClick={() => setOriginal(row.taskId)}>
              <span>{row.title}{rows.some(r => r.title === row.title && r.taskId !== row.taskId) && " · " + row.taskId.slice(-6)}</span>
              <small>{row.canAppend ? "可追加" : "查看原卡"}</small>
            </button>)}
          </section>;
        })}
      </div>
      {card?.reason && <p className="side-note">{card.reason}</p>}
      {card && <div className="bot-home-work-actions">
        <button className="link-btn" type="button" disabled={busy || !onOriginal} onClick={() => onOriginal?.(card.taskId)}>打开原任务</button>
        <button className="btn-primary small" type="button" disabled={busy || !card.canAppend} onClick={() => confirm("append", card.taskId)}>发送到原任务</button>
      </div>}
    </> : <p>请补充原任务的标题或编号，或者先发消息查找原任务。</p>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-home-work-actions">
      <button className="btn-ghost small" type="button" disabled={busy} autoFocus onClick={onClose}>取消</button>
      {(plan.kind === "execute" || plan.kind === "lead") && <button className="btn-primary small" type="button" disabled={busy} onClick={() => confirm(plan.kind === "lead" ? "lead" : "execute")}>创建并开始</button>}
    </footer>
  </Modal>;
}
