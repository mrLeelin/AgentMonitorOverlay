import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { startIndependentTask } from "./AssignWork.js";
import { isCommon, TASK_DESCRIPTION_MAX, type BotLeadAppointmentInput, type BotLeadUserSource, type SessionForkOptions, type StudioBot } from "@amo-studio/protocol";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { ComposerToolIcon } from "../attach/ComposerToolIcon.js";
import { replaceResources, resourceMessage } from "../attach/inlineResources.js";
import { splitFileRefItems } from "../attach/refs.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { useAttachments } from "../attach/useAttachments.js";
import { IconSearch } from "../chat/icons.js";
import { call } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { readDialogOffset, saveDialogOffset } from "../lib/dialogPlacement.js";
import { BotAvatar } from "./BotAvatar.js";
import { type LeadDirectory } from "./LeadAppointment.js";
import "../teamtasks/plane-bot.css";
import "./local-bot-ticket.css";

const placementKey = "local-bot-ticket";

export interface LocalBotTicketSeed {
  text?: string;
  source?: BotLeadUserSource;
  target?: { workspaceId: string; topicId?: string; linkedProject?: boolean };
  lead?: boolean;
  readOnly?: boolean;
}

export function LocalBotTicket({ directory, bot, workspaceId, sessionId, seed, onClose, onCreated }: {
  directory: Pick<LeadDirectory, "link" | "workspaces" | "onTask">; bot: StudioBot; workspaceId: string | null; sessionId: string | null; seed: LocalBotTicketSeed;
  onClose(): void; onCreated(): void;
}) {
  const { link, workspaces } = directory;
  const heading = useId();
  const help = useId();
  const input = useRef<ResourceInputHandle>(null);
  const box = useRef<HTMLElement>(null);
  const [title, setTitle] = useState(() => replaceResources(seed.text ?? "", (resource) => resource.kind === "url" ? resource.title || "" : "").split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 100) ?? "");
  const [text, setText] = useState(seed.text ?? "");
  const attach = useAttachments(link, { text, insert: (tokens) => input.current?.insert(tokens) });
  const projects = workspaces.filter((project) => !isCommon(project) && !project.archivedAt && (!seed.target || project.id === seed.target.workspaceId));
  const [projectId, pickProject] = useState(() => seed.target?.workspaceId ?? projects.find((item) => item.id === workspaceId)?.id ?? projects.find((item) => item.id === bot.workspaceId)?.id ?? "");
  const [search, setSearch] = useState("");
  const [step, setStep] = useState<"content" | "project">(seed.target ? "project" : "content");
  const [branches, setBranches] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<{ id: string; git?: SessionForkOptions["git"]; error?: string }>();
  const [reload, setReload] = useState(0);
  const [tree, setUseWorktree] = useState<boolean>();
  const [lead, setLead] = useState(!!seed.lead);
  const [readOnly, setReadOnly] = useState(!!seed.readOnly);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<{ taskId: string; status?: string }>();
  const [started, setStarted] = useState(false);
  const attempt = useRef<{ body: string; id: string }>(null);
  const pending = useRef(false);
  const [offset, setOffset] = useState(() => readDialogOffset(placementKey));
  const drag = useRef<{ startX: number; startY: number; x: number; y: number; next?: typeof offset }>(null);
  const project = projects.find((item) => item.id === projectId);
  const useWorktree = tree ?? lead;
  const matches = projects.filter((item) => item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const metadata = loading?.id === projectId ? loading : undefined;
  const git = metadata?.git;
  const branch = branches[projectId] ?? git?.branch ?? "";
  const branchMissing = !!git && !!branch && !git.branches.includes(branch);
  const canStart = !busy && !!project && (!useWorktree || !!git?.head) && (!lead || !!metadata && !branchMissing);
  const editIssue = attach.uploading ? "图片上传中…" : attach.failed ? "请移除上传失败的图片后再继续。" : "";

  useEffect(() => {
    if (!projectId || step !== "project") return;
    let live = true;
    setLoading(undefined);
    void call(link, "GET /api/workspaces/:id/git-options", { id: projectId }).then(
      ({ git }) => { if (live) setLoading({ id: projectId, git }); },
      (err: unknown) => { if (live) setLoading({ id: projectId, error: err instanceof Error ? err.message : String(err) }); },
    );
    return () => { live = false; };
  }, [link.url, link.token, projectId, step, reload]);

  function move(x: number, y: number) {
    const rect = box.current?.getBoundingClientRect();
    if (!rect) return;
    const clamp = (value: number, min: number, max: number) => min <= max ? Math.max(min, Math.min(max, value)) : 0;
    const next = { x: clamp(x, offset.x + 8 - rect.left, offset.x + innerWidth - rect.right - 8),
      y: clamp(y, offset.y + 8 - rect.top, offset.y + innerHeight - rect.bottom - 8) };
    setOffset(next);
    return next;
  }
  function resetPosition() {
    const origin = { x: 0, y: 0 };
    setOffset(origin);
    saveDialogOffset(placementKey, origin);
  }

  useLayoutEffect(() => {
    if (offset.x || offset.y) move(offset.x, offset.y);
  }, [step, !!receipt]);
  useEffect(() => {
    const resize = () => { if (offset.x || offset.y) move(offset.x, offset.y); };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [offset.x, offset.y]);

  async function submit(start: boolean) {
    if (!canStart || !project || editIssue || !title.trim() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const message = resourceMessage(text.trim(), attach.images);
      const taskTitle = title.trim();
      if (!lead) {
        const result = await startIndependentTask(link, bot.id, {
          ...seed.target, workspaceId: project.id, sessionId: sessionId ?? undefined, title: taskTitle, text: message.text || taskTitle, attachments: message.ids, useWorktree, readOnly,
        });
        if (!result) { setError("已有同名任务。请回到原任务继续，或修改标题。"); return; }
        setStarted(true);
        setReceipt({ taskId: result.taskId, status: result.status ?? (result.startupFailed ? "任务已创建，启动未完成。请打开任务核对。" : undefined) });
        onCreated();
        return;
      }
      const description = splitFileRefItems(message.text).text.trim().slice(0, TASK_DESCRIPTION_MAX);
      const data = {
        intent: "create", botId: bot.id, workspaceId: project.id, source: seed.source ?? { kind: "manual" }, sourceUse: "new-goal", originChat: { botId: bot.id, sessionId },
        topic: seed.target?.topicId ? { topicId: seed.target.topicId } : { topicTitle: taskTitle.slice(0, 100) }, title: taskTitle, start, useWorktree, readOnly,
        ...(description ? { description } : {}), ...(message.text ? { firstMessage: message.text } : {}),
          ...(message.ids.length ? { firstMessageAttachments: message.ids } : {}), ...(git?.head && branch ? { startBranch: branch } : {}),
      } satisfies Omit<Extract<BotLeadAppointmentInput, { intent: "create" }>, "operationId">;
      const body = JSON.stringify(data);
      if (attempt.current?.body !== body) attempt.current = { body, id: crypto.randomUUID() };
      const result = await call(link, "POST /api/bot-leads/appointments", {}, { ...data, operationId: attempt.current.id });
      setStarted(start); setReceipt(result); onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false; setBusy(false);
    }
  }

  const showProject = () => { if (!busy && title.trim() && !editIssue) { setError(""); setStep("project"); } };
  return <Modal movable={false} portal labelledBy={heading} boxRef={box} testId="local-bot-ticket" busy={busy} closeOnBackdrop={false} onClose={onClose}
    className="team-return-modal plane-bot-intake-choosing local-bot-ticket" style={{ translate: `${offset.x}px ${offset.y}px` }}>
    <header className="local-bot-ticket-bar">
      <div className="local-bot-ticket-grip" tabIndex={0} aria-label="移动任务窗口" title="拖动移动，双击居中"
        onPointerDown={(event) => { if (event.button !== 0 || !event.isPrimary) return; event.currentTarget.setPointerCapture(event.pointerId); drag.current = { startX: event.clientX, startY: event.clientY, ...offset }; }}
        onPointerMove={(event) => { const from = drag.current; if (from) from.next = move(from.x + event.clientX - from.startX, from.y + event.clientY - from.startY); }}
        onLostPointerCapture={() => { if (drag.current?.next) saveDialogOffset(placementKey, drag.current.next); drag.current = null; }} onDoubleClick={resetPosition}
        onKeyDown={(event) => {
          const delta = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[event.key];
          if (delta) {
            event.preventDefault();
            const next = move(offset.x + delta[0]!, offset.y + delta[1]!);
            if (next) saveDialogOffset(placementKey, next);
          }
          if (event.key === "Home") { event.preventDefault(); resetPosition(); }
        }}>
        <span className="local-bot-ticket-dots" aria-hidden="true" /><h2 id={heading}>创建任务</h2>
      </div>
      <button className="btn-ghost small" type="button" disabled={busy} aria-label="关闭窗口" onClick={onClose}><ComposerToolIcon name="close" size={14} /></button>
    </header>
    {receipt ? <>
      <div className="plane-intake-main" role="status"><h3>{receipt.status ?? (started ? "任务已创建" : "已放进待办")}</h3><p>{title}</p><p className="side-note bot-identity"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={16}/>{bot.name} · {project?.name}{lead && branch && ` · ${branch}`}</p></div>
      <footer className="lead-actions plane-intake-footer"><button className="btn-ghost small" type="button" onClick={onClose}>返回聊天</button><button className="btn-primary small" type="button" onClick={() => { onClose(); directory.onTask(receipt.taskId); }}>打开任务</button></footer>
    </> : <>
      <div className="plane-intake-layout">
        <aside className="plane-intake-aside"><div className="plane-intake-ticket bot-identity"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={34} /><div><strong>{bot.name}</strong><div className="side-note">{lead ? "负责分工和验收" : "独立执行"}</div></div></div>
          <nav className="plane-intake-steps" aria-label="创建步骤">
            <button type="button" className="plane-intake-step" data-active={step === "content"} disabled={busy} onClick={() => setStep("content")}><span className="plane-intake-step-num" aria-hidden="true">01</span><span className="plane-intake-step-copy"><strong>任务内容</strong><small>{title.trim() || "待填写"}</small></span></button>
            <button type="button" className="plane-intake-step" data-active={step === "project"} disabled={busy || !title.trim() || !!editIssue} onClick={showProject}><span className="plane-intake-step-num" aria-hidden="true">02</span><span className="plane-intake-step-copy"><strong>项目与执行</strong><small>{project?.name ?? "待选择"}</small></span></button>
          </nav>
        </aside>
        <section className="plane-intake-main">
          {step === "content" ? <>
            <div className="plane-intake-head"><div><h3>填写任务内容</h3><p className="side-note">写清要做的事和验收条件。</p></div></div>
            <label className="stack-field">任务标题<input className="field" autoFocus value={title} onChange={(event) => setTitle(event.target.value)} maxLength={100} /></label>
            <div className="local-bot-ticket-editor"><p className="side-note">需求与验收条件</p>
              <div className="composer-card" onDragOver={attach.onDragOver} onDrop={(event) => { if (!event.defaultPrevented) attach.onDrop(event); }}>
                <div className="chat-input"><AttachmentInput ref={input} attach={attach} aria-label="需求与验收条件" rows={4} value={text} onChange={setText} placeholder="说明要改什么、怎样算做完" /></div>
                <div className="chat-bar"><ComposerAddMenu attach={attach} fileInputId="local-bot-ticket-attachments" attachmentsOnly /></div>
              </div>
            </div>
            {(editIssue || attach.notice) && <p className="side-note" role="status">{editIssue || attach.notice}</p>}
          </> : <>
            <div className="plane-intake-head"><div><h3>在哪个项目工作？</h3><p className="side-note">{lead ? "机器人将带队分工，请核对分支和工作目录。" : "机器人将在所选项目中独立执行。"}</p></div><span className="plane-intake-count">{matches.length} / {projects.length}</span></div>
            <div className="stack-field">
              <div className="plane-intake-search"><span className="plane-intake-search-icon" aria-hidden="true"><IconSearch /></span><input type="search" className="field" aria-label="搜索项目" placeholder="搜索项目名称…" value={search} disabled={busy} onChange={(event) => setSearch(event.target.value)} /></div>
              <div className="plane-project-picker" role="group" aria-label="本地 Git 项目">
                {matches.map((item) => <button key={item.id} type="button" className="plane-project-choice" aria-pressed={item.id === projectId} disabled={busy} title={item.path} onClick={() => { setError(""); pickProject(item.id); }}>
                  <span className="plane-project-icon" aria-hidden="true"><ComposerToolIcon name="folder" /></span><span className="plane-project-choice-copy"><strong>{item.name}</strong><small>{item.path}</small></span><span className="plane-bot-choice-check" aria-hidden="true">{item.id === projectId ? "✓" : ""}</span>
                </button>)}
                {!matches.length && <span className="side-note plane-project-empty">{projects.length ? "没有找到匹配的项目" : "没有可用的本地项目"}</span>}
              </div>
              {project && !matches.some((item) => item.id === project.id) && <p className="side-note">保留已选项目：{project.name}</p>}
            </div>
            {project && <div className="plane-intake-execution">
              <div className="bot-ticket-options">
                <label className="plane-intake-worktree"><input type="checkbox" checked={lead} disabled={busy} onChange={(event) => { setLead(event.target.checked); setError(""); }} /><span>由它带队分工</span></label>
                <label className="plane-intake-worktree" title="不勾选时沿用现有项目权限"><input type="checkbox" checked={readOnly} disabled={busy} onChange={(event) => setReadOnly(event.target.checked)} /><span>本次只读</span></label>
              </div>
              {lead && <label className="plane-intake-branch"><span>起始分支</span><select className="field" value={branch} disabled={busy || !git?.branches.length} onChange={(event) => setBranches({ ...branches, [projectId]: event.target.value })}>
                {!branch && <option value="">{metadata?.error ? "读取失败" : !metadata ? "正在读取分支…" : git?.head ? `当前提交 · ${git.head.slice(0, 7)}` : "项目没有 Git 提交"}</option>}
                {branchMissing && <option value={branch} disabled>{branch}（已不存在）</option>}
                {git?.branches.map((name) => <option key={name}>{name}</option>)}
              </select></label>}
              {metadata?.error && <p className="form-error" role="alert">{metadata.error} <button type="button" className="btn-ghost small" onClick={() => setReload(reload + 1)}>重试</button></p>}
              <label className="plane-intake-worktree"><input type="checkbox" checked={useWorktree} disabled={busy} aria-describedby={help} onChange={(event) => setUseWorktree(event.target.checked)} /><span>创建独立工作树（worktree）</span></label>
              <p className="side-note" id={help}>{useWorktree ? metadata && !git?.head ? "无可用 Git 提交，无法创建工作树。" : lead ? "从所选分支创建共享工作树，不含未提交改动。" : "从当前提交创建工作树，不含未提交改动。" : lead && branch && branch !== git?.branch ? `开工时把项目原目录切换到「${branch}」。` : "使用原项目目录，包含未提交的改动。"}</p>
            </div>}
          </>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </section>
      </div>
      <footer className="lead-actions plane-intake-footer">
        <span className="plane-intake-summary"><span className="plane-intake-summary-pill"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={16}/> {bot.name}</span>{project && <span className="plane-intake-summary-pill" data-filled="true">{project.name}</span>}{step === "project" && branch && <span className="plane-intake-summary-pill" title={branch}>{branch}</span>}</span>
        {step === "project" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setStep("content")}>上一步</button>}
        <button type="button" className="btn-ghost small" disabled={busy} onClick={onClose}>取消</button>
        {step === "content" ? <button type="button" className="btn-primary small" disabled={!title.trim() || !!editIssue} onClick={showProject}>下一步</button> : <>
          {lead && <button type="button" className="btn-ghost small" disabled={!canStart} onClick={() => void submit(false)}>放进待办</button>}
          <button type="button" className="btn-primary small" disabled={!canStart} onClick={() => void submit(true)}>{busy ? "正在创建…" : "创建并开始"}</button>
        </>}
      </footer>
    </>}
  </Modal>;
}
