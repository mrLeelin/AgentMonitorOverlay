import { NEW_BOT_CONVERSATION, type BotHomeWorkDraft, type BotHomeWorkPreview, type BotWorkStartReceipt, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { ChevronDown, ClipboardList, FilePenLine, FolderOpen, GitBranch, Maximize2, Minimize2, Repeat2, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { call, type HostLink } from "../host/client.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { dismissToast, showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDialogResize } from "./BotDialogResize.js";
import { useModelSummary } from "./BotSettingsSections.js";
import "./HomeWorkComposer.css";

type Action = "execute" | "lead" | "append" | "reply";
type Attempt = { request: BotHomeWorkDraft; preview: BotHomeWorkPreview; override?: BotHomeWorkDraft };

export function useHomeWorkComposer({ link, bot, sessionId, text, visibleText, attachments, eligible, disabled, profiles, onError, onOriginal, onSent }: {
  link: HostLink;
  bot?: StudioBot;
  sessionId: string | null;
  text: string;
  visibleText: string;
  attachments?: string[];
  eligible: boolean;
  disabled: boolean;
  profiles: readonly ModelProfile[];
  onError?(message: string): void;
  onOriginal?(taskId: string): void;
  onSent(receipt:BotWorkStartReceipt): void;
}) {
  const active = !!bot && !!sessionId && !disabled;
  const main=bot?.homeSessionId===sessionId;
  const images=JSON.stringify(attachments??[]);
  const storageKey = "amo.botHomeWork." + sessionId + (sessionId===NEW_BOT_CONVERSATION ? "."+bot?.id : "");
  const request = useMemo((): BotHomeWorkDraft | undefined => {
    if (!active || !eligible || !sessionId || !text.trim() || text.length > 20_000) return;
    const draft = { sessionId, text: text.trim(),...(attachments?.length ? {attachments} : {}) };
    const saved = readStoredJson(storageKey) as BotHomeWorkDraft | undefined;
    const operationId = saved?.sessionId === sessionId && saved.text === draft.text && !saved.workspaceId && JSON.stringify(saved.attachments??[])===images ? saved.operationId : crypto.randomUUID();
    return { ...draft, operationId, ...(saved?.operationId === operationId && typeof saved.useWorktree === "boolean" && { useWorktree: saved.useWorktree }) };
  }, [active, eligible, sessionId, storageKey, text, images, bot?.id]);
  const [latest, setLatest] = useState<Attempt>();
  const [pending, setPending] = useState<Attempt>();
  const [busy, setBusy] = useState(false);
  const [checking,setChecking]=useState<string>();
  const attemptId=useRef<string>(undefined);
  const cancellable=useRef(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  const current = useRef(request);
  current.current = request;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const botId = bot?.id;
  const cancelCheck=(requestId:string)=>{
    if (!botId || attemptId.current!==requestId || !cancellable.current) return;
    attemptId.current=undefined;
    locked.current=false;
    setBusy(false); setChecking(undefined);
    // This key cancels inference only. No work request can have been sent at this point.
    void call(link,"POST /api/bots/:id/home-work/cancel",{id:botId},{requestId}).catch(()=>{});
  };
  useEffect(() => {
    if (!request || !botId || !main || request.attachments) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, request).then(preview => {
        if (!cancelled) setLatest({ request, preview });
      }).catch(() => { if (!cancelled) setLatest(undefined); });
    }, 220);
    return () => { clearTimeout(timer); cancelled = true; };
  }, [botId, main, link, request, bot?.preferences, bot?.workspaceId, bot?.assignmentPolicy, bot?.profileId, bot?.permission]);

  function finish(attempt: Attempt, receipt: NonNullable<BotHomeWorkPreview["receipt"]>) {
    if ((readStoredJson(storageKey) as BotHomeWorkDraft | undefined)?.operationId === attempt.request.operationId) writeStored(storageKey, null);
    if (!mounted.current || current.current !== attempt.request) return;
    setPending(undefined);
    onSent(receipt);
    if (receipt.status) showToast({ text: receipt.status, error: receipt.state === "failed" || receipt.state === "unknown" });
  }

  async function dispatch(attempt: Attempt, action: Action, taskId?: string) {
    if (!botId || !attempt.preview.revision) return;
    const payload = attempt.override ?? attempt.request;
    writeStoredJson(storageKey, payload);
    const selected = action === "append" && attempt.preview.candidates?.find(row => row.taskId === taskId);
    if (selected && selected.reopenResultId) {
      const scope = { kind: "bot", id: botId };
      const [fresh, view] = await Promise.all([
        call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, payload),
        call(link, "GET /api/responsibility/:kind/:id", scope),
      ]);
      const chain = view.chains.find(c => c.rootId === selected.taskId && c.contact.kind === "bot" && c.contact.id === botId && c.contact.sessionId === payload.sessionId);
      if (fresh.revision !== attempt.preview.revision || chain?.outcome?.id !== selected.reopenResultId || !chain.followUp?.reopen ||
          !mounted.current || current.current !== attempt.request) throw new Error("原任务已变化或暂不能重开，草稿已保留。请核对原任务。");
      const response = await call(link, "POST /api/responsibility/:kind/:id/follow-up", scope, {
        rootId: selected.taskId, revision: chain.followUp.revision, reopen: true, operationId: payload.operationId, text: fresh.context??payload.text,
      });
      finish(attempt, { taskId: selected.taskId, repeated: false, state: "started", status: response.queued ? "追加要求已排队" : "已发给原任务负责人" });
      return;
    }
    const receipt = await call(link, "POST /api/bots/:id/home-work/dispatch", { id: botId }, {
      ...payload, revision: attempt.preview.revision, action, ...(taskId ? { taskId } : {}),
      ...(attempt.preview.confirmation ? { confirm: true } : {}),
    });
    if (action === "append" && !receipt.status && !attempt.preview.conversationId && mounted.current && current.current === attempt.request) {
      const title = attempt.preview.candidates?.find(row => row.taskId === receipt.taskId)?.title;
      showToast({ key: "bot-append:" + attempt.request.sessionId, text: (receipt.state === "started" ? "已在原任务排队" : "已发送到原任务") + (title ? " · " + title : "") });
    }
    finish(attempt, receipt);
  }

  async function changeLocation(attempt: Attempt, useWorktree: boolean) {
    if (!botId || locked.current || attempt.request !== current.current || !attempt.preview.execution) return;
    locked.current = true;
    setBusy(true); setError("");
    const override = { ...(attempt.override??attempt.request), useWorktree };
    // Show the choice immediately, but never send it with the previous location's revision.
    setPending({ ...attempt, preview: { ...attempt.preview, revision: undefined, execution: { ...attempt.preview.execution, useWorktree } } });
    try {
      const preview = await call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, override);
      if (!mounted.current || current.current !== attempt.request) return;
      if (preview.kind !== attempt.preview.kind || preview.project?.id !== attempt.preview.project?.id ||
          preview.execution?.useWorktree !== useWorktree || !preview.revision)
        throw new Error("任务或工作目录已变化，请取消后重新核对。");
      setPending({ request: attempt.request, override, preview });
    } catch (err) {
      if (mounted.current && current.current === attempt.request) {
        setPending(attempt);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  async function intercept(): Promise<boolean> {
    if (locked.current) return true;
    if (!request || !botId) return false;
    locked.current = true;
    const requestId=crypto.randomUUID();
    attemptId.current=requestId;
    cancellable.current=true;
    setChecking(requestId);
    setBusy(true); setError("");
    writeStoredJson(storageKey, request);
    try {
      const preview = await call(link, "POST /api/bots/:id/home-work/resolve", { id: botId }, {...request,requestId});
      if (!mounted.current || current.current !== request || attemptId.current!==requestId) return true;
      cancellable.current=false;
      setChecking(undefined);
      const attempt = { request, preview, ...(preview.conversationId ? {override:{...request,conversationId:preview.conversationId}} : {}) };
      setLatest(attempt);
      if (preview.receipt) { finish(attempt, preview.receipt); return true; }
      // A stale destination must never turn a follow-up into a newly authorised task.
      if (latest?.request === request && latest.preview.kind === "existing" && (preview.kind==="lead" || preview.kind==="execute"))
        throw new Error("原任务状态已变化，消息尚未发送。请核对原任务后再发送。");
      if (preview.kind === "chat") { writeStored(storageKey, null); return false; }
      if (preview.kind==="reply") await dispatch(attempt,"reply");
      else if (preview.kind === "existing" && preview.appendTaskId && (preview.conversationId ?
        (!latest?.preview.appendTaskId || latest.request!==request || latest.preview.appendTaskId===preview.appendTaskId) :
        latest?.request === request && latest.preview.revision === preview.revision))
        await dispatch(attempt, "append", preview.appendTaskId);
      else if (!preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")) await dispatch(attempt, preview.kind);
      else {
        dismissToast("bot-append:" + attempt.request.sessionId);
        setPending(attempt);
      }
    } catch (err) {
      if (mounted.current && current.current === request && attemptId.current===requestId) onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      if (attemptId.current===requestId) {
        attemptId.current=undefined;
        locked.current=false;
        if (mounted.current) { setBusy(false); setChecking(undefined); }
      }
    }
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
        const preview = await call(link, "POST /api/bots/:id/home-work/preview", { id: botId }, attempt.override??attempt.request);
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
  const hint = busy && !pending ? <small className="bot-home-work-hint" role="status">{checking ? <>正在核对这条消息和前面的工作… <button type="button" className="link-btn" onClick={()=>cancelCheck(checking)}>取消发送</button></> : "正在发送…"}</small>
    : original ? <small className="bot-home-work-hint" role="status">{original.project} · 发送到原任务「{original.title}」</small>
    : preview?.project && !preview.receipt && !preview.confirmation && (preview.kind === "execute" || preview.kind === "lead")
    ? <small className="bot-home-work-hint" role="status"><b>{preview.project.name}</b> · 发送后创建任务，{preview.kind === "lead" ? "由它带队分工" : "由它独立执行"}{preview.execution && (preview.execution.useWorktree ? " · 按当前提交开工作树（Git 项目）" : " · 原目录，含未提交改动")}{preview.fileAccess && " · " + preview.fileAccess}
      <button type="button" className="link-btn" disabled={busy} onClick={() => { setError(""); setPending(latest); }}>更改工作目录</button></small>
    : preview?.kind === "existing" ? <small className="bot-home-work-hint" role="status">发送前选择原任务，核对接收人后再追加</small> : null;
  const dialog = prepared && bot ? <HomeWorkDialog key={prepared.preview.kind === "existing" ? prepared.preview.revision : prepared.request.operationId} link={link} bot={bot} profile={profiles.find(p => p.id === bot.profileId)} attempt={prepared} visibleText={visibleText}
    changeLocation={use => void changeLocation(prepared, use)}
    busy={busy} error={error} onClose={() => setPending(undefined)} confirm={(action, taskId) => void confirm(prepared, action, taskId)}
    onOriginal={onOriginal} /> : null;
  return { intercept, hint, dialog, busy };
}

function HomeWorkDialog({ link, bot, profile, attempt, visibleText, busy, error, onClose, confirm, onOriginal, changeLocation }: {
  changeLocation(use: boolean): void;
  link: HostLink; bot: StudioBot; profile?: ModelProfile; attempt: Attempt; visibleText: string; busy: boolean; error: string;
  onClose(): void; confirm(action: Action, taskId?: string): void; onOriginal?(taskId: string): void;
}) {
  const heading = useId();
  const model = useModelSummary(link, bot, profile);
  const plan = attempt.preview;
  const [base, setBase] = useState<{ label: string; available: boolean }>();
  useEffect(() => {
    if (!plan.project || !plan.execution) return;
    let active = true;
    void call(link, "GET /api/workspaces/:id/git/status", { id: plan.project.id }).then(repo => {
      if (active) setBase({ available: !!(repo.repo && repo.head), label: repo.repo ? [repo.branch ?? "分离的 HEAD", repo.head?.slice(0, 10) ?? "暂无提交"].join(" · ") : "无可用 Git 基线" });
    }, () => { if (active) setBase({ label: "未能读取 Git 基线", available: false }); });
    return () => { active = false; };
  }, [link, plan.project?.id, !!plan.execution]);
  const title = plan.kind === "existing" ? (plan.candidates && plan.candidates.length > 1 ? "继续哪个任务？" : "核对原任务") :
    plan.kind === "project" ? "请确认开工项目" : "确认创建任务？";
  const size = useDialogSize("amo.botHomeWorkDialog.size.v1", 360, 280, true);
  const [full, setFull] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  // 等 Modal 记住打开前的焦点，再把回车留给安全的取消操作。
  useEffect(() => { cancel.current?.focus({ preventScroll: true }); }, []);
  const single = plan.candidates?.length===1 ? plan.candidates[0] : undefined;
  const [original, setOriginal] = useState(plan.appendTaskId ?? (single && !plan.duplicateTitle && !error ? single.taskId : ""));
  const [query, setQuery] = useState("");
  const choices = (plan.candidates ?? []).filter(row => [row.title, row.project, row.taskId].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const groups = [...new Set(choices.map(row => row.workspaceId))];
  const card = plan.candidates?.find(row => row.taskId === original);
  return <Modal movable={!full} portal labelledBy={heading} busy={busy} onClose={onClose} backdropClassName="bot-home-work-layer"
    className={`bot-action bot-home-work-dialog${size.resizing ? " is-resizing" : ""}${size.customized || full ? " is-resized" : ""}`}
    style={full ? { width: "100%", height: "100%" } : single && !size.customized ? { height: "auto", containerType:"inline-size" } : size.style}
    onKeyDown={e => {
      if (e.key !== "Tab" || e.defaultPrevented) return;
      const controls = e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, [tabindex='0']");
      const first = controls[0], last = controls[controls.length - 1];
      if (e.target !== (e.shiftKey ? first : last)) return;
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }}>
    <header className="bot-home-work-head">
      <ClipboardList aria-hidden="true" size={20} />
      <h2 id={heading}>{title}</h2>
      {size.customized && <button type="button" className="bot-icon-button" aria-label="恢复默认大小" title="恢复默认大小"
        onClick={() => { setFull(false); size.reset(); expand.current?.focus(); }}><RotateCcw aria-hidden="true" size={16} /></button>}
      <button type="button" ref={expand} className="bot-icon-button" aria-label={full ? "还原" : "最大化"} title={full ? "还原" : "最大化"} onClick={() => setFull(!full)}>
        {full ? <Minimize2 aria-hidden="true" size={16} /> : <Maximize2 aria-hidden="true" size={16} />}
      </button>
      <button type="button" className="bot-icon-button" aria-label="关闭" title="关闭" disabled={busy} onClick={onClose}><X aria-hidden="true" size={18} /></button>
    </header>
    <div className="bot-home-work-body">
      <div className="bot-home-work-identity">
        <div><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={32} /><strong>{bot.name}</strong>
          {plan.execution && <span className="bot-home-work-mode">{plan.kind === "lead" ? "由它带队分工" : "由它独立执行"}</span>}
        </div>
        {model.content}
      </div>
      <div className="bot-home-work-message">
        <span>{plan.kind === "existing" ? "追加内容" : "任务内容"}</span>
        <blockquote>{visibleText.trim()}</blockquote>
        {plan.context && <details open><summary>这次沿用的要求</summary><p className="bot-home-context">{plan.context}</p></details>}
      </div>
      {plan.project && <HomeWorkDetails base={base} plan={plan} busy={busy} changeLocation={changeLocation} />}
      {plan.kind === "project" && <p>项目不明确或超出工作范围，尚未开工。请核对项目名单，并在消息里写明已授权项目的完整名称或编号。</p>}
      {plan.kind === "existing" && (plan.candidates?.length ? <>
        {!single && <input className="field" type="search" aria-label="搜索原任务" placeholder="搜索项目或任务" value={query} disabled={busy} onChange={e => { setQuery(e.target.value); setOriginal(""); }}/>}
        <div className="bot-home-targets" role="group" aria-label="原任务">
          {!choices.length && <p className="side-note">没有匹配的任务</p>}
          {groups.map(id => {
            const rows = choices.filter(row => row.workspaceId === id);
            return <section key={id ?? "project"}>
              {!plan.project && <small>{rows[0]?.project}</small>}
              {rows.map(row => <button type="button" key={row.taskId} title={row.title} disabled={busy} aria-pressed={row.taskId === original} onClick={() => setOriginal(row.taskId)}>
                <span>{row.title}{rows.some(r => r.title === row.title && r.taskId !== row.taskId) && " · " + row.taskId.slice(-6)}</span>
                <small>{row.reopenResultId ? "已交付 · 可重开" : row.canAppend ? "可追加" : "查看原卡"}</small>
              </button>)}
            </section>;
          })}
        </div>
        {card?.reason && <p className="side-note">{card.reason}</p>}
      </> : <p>请补充原任务的标题或编号，或者先发消息查找原任务。</p>)}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-home-work-actions">
      {card ? <button className="link-btn" type="button" disabled={busy || !onOriginal} onClick={() => onOriginal?.(card.taskId)}>打开原任务</button>
        : <span><FilePenLine size={14} aria-hidden="true" />取消会保留草稿</span>}
      <button className="btn-ghost" type="button" disabled={busy} ref={cancel} onClick={onClose}>取消</button>
      {card && <button className="btn-primary" type="button" disabled={busy || !card.canAppend && !card.reopenResultId} onClick={() => confirm("append", card.taskId)}>{busy ? "发送中…" : card.reopenResultId ? "确认重开并发送" : "发送到原任务"}</button>}
      {(plan.kind === "execute" || plan.kind === "lead") && <button className="btn-primary" type="button" disabled={busy || (plan.execution?.useWorktree && !base?.available)} onClick={() => confirm(plan.kind === "lead" ? "lead" : "execute")}>{busy ? "创建中…" : "创建并开始"}</button>}
    </footer>
    {!full && <BotDialogResize size={size} label="调整任务确认弹窗大小" />}
  </Modal>;
}

function HomeWorkDetails({ base, plan, busy, changeLocation }: { base?: { label: string; available: boolean }; plan: BotHomeWorkPreview; busy: boolean; changeLocation(use: boolean): void }) {
  const [showPath, setShowPath] = useState(false);
  const pathId = useId();
  return <dl className="bot-home-work-details">
    <div className="bot-home-project">
      <dt><FolderOpen size={16} aria-hidden="true" />{plan.kind === "existing" ? "所属项目" : "开工项目"}</dt>{" "}
      <dd>
        <div><strong>{plan.project?.name}</strong>
          {plan.execution && <span className="bot-home-work-branch"><GitBranch size={14} aria-hidden="true" />{base?.label ?? "正在核对项目版本"}</span>}
          {plan.execution && <button type="button" className="link-btn bot-home-path-toggle" aria-controls={pathId} aria-expanded={showPath} onClick={() => setShowPath(!showPath)}>
            {showPath ? "收起路径" : "完整路径"}<ChevronDown size={14} aria-hidden="true" />
          </button>}
        </div>
        {plan.execution && <code id={pathId} hidden={!showPath}>{plan.execution.path}</code>}
        {plan.execution && <div className="bot-home-tree">
          <label className="bot-tree-choice">创建独立工作树<input className="worktree-switch" type="checkbox" checked={plan.execution.useWorktree} disabled={busy || (!plan.execution.useWorktree && !base?.available)}
            aria-describedby={pathId + "-location"} onChange={e => changeLocation(e.currentTarget.checked)}/></label>
          <p id={pathId + "-location"}>{plan.execution.useWorktree ? base && !base.available ? "无法创建工作树，请取消勾选以使用原项目目录。" : "从当前 Git 提交创建独立工作树，不包含未提交改动。" : "使用项目原目录，包含当前未提交的改动。"}</p>
        </div>}
      </dd>
    </div>
    {plan.execution && <>
      <div>
        <dt><ShieldCheck size={16} aria-hidden="true" />文件权限</dt>
        <dd>{plan.fileAccess}<span>接单不会扩大文件权限。</span></dd>
      </div>
      <div>
        <dt><Repeat2 size={16} aria-hidden="true" />后续授权</dt>
        <dd>{plan.once ? "只授权本次工作，不改变后续开工设置。" : <>{plan.confirmation ? "确认后，若权限和执行位置不变，本项目的同类任务将直接开工。" : "此权限和执行位置已获授权。"}<span>可在「工作范围」撤销授权。</span></>}</dd>
      </div>
    </>}
  </dl>;
}
