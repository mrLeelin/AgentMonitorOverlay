import { coordinatedMessage } from "@amo-studio/protocol";
import { useContext, useEffect, useRef, useState } from "react";
import { Search, SlidersHorizontal } from "lucide-react";
import { openWorkAccess } from "./botSurface.js";
import { DispatchActions, DispatchBar, useAssignWork } from "./AssignWork.js";
import { AssignmentPreview, useAssignmentPreview } from "./AssignmentPreview.js";
import { WorkThread } from "./WorkThread.js";
import { isCommon, projectWorkspaces, type BotRecipient, type Session, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { discussionOnly, RecipientNotice, sendBotRequests, useBotRecipients } from "../attach/useBotRecipients.js";
import type { MentionPick } from "../attach/mentions.js";
import { resourceMessage } from "../attach/inlineResources.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { useAttachments } from "../attach/useAttachments.js";
import { IconChevronDown } from "../chat/icons.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import { chatEnterAction, useEnterMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { modelBadge } from "../lib/task-models.js";
import { TaskModelPill } from "../lib/TaskModels.js";
import { ResponsibilityHub } from "../task/ResponsibilityHub.js";
import { useDeliveryTimeline } from "../task/DeliveryInbox.js";
import { BotChatHeader } from "./BotChatHeader.js";
import { markFileMessage } from "../marks/open.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { isLongPurpose, summarizePurpose } from "./purpose.js";
import { LocalBotTicket, ticketDraftText, type LocalBotTicketSeed } from "./LocalBotTicket.js";
import "./BotWorkspaceChat.css";

interface SendAttempt { id: string; text: string; attachments?: string[]; recipients?: BotRecipient[] }
const draftSent = "amo:bot-draft-sent";

function readPicks(key: string): ReadonlyMap<string, MentionPick> {
  const saved = readStoredJson(key);
  const picks = new Map<string, MentionPick>();
  if (saved && typeof saved === "object") {
    for (const [name, pick] of Object.entries(saved)) {
      if (typeof pick?.id !== "string") continue;
      if (pick.kind === "task" || pick.kind === "bot" || pick.kind === "session" || (pick.kind === "project" && typeof pick.path === "string")) picks.set(name, pick);
    }
  }
  return picks;
}

export function BotChatEmpty({ bot, temporary = false }: { bot: StudioBot; temporary?: boolean }) {
  const work = useContext(WorkThread);
  const [expanded, setExpanded] = useState(false);
  const purpose = bot.purpose.trim();
  const long = isLongPurpose(purpose);
  const showFull = long && expanded;
  return <div className="bot-chat-empty" data-testid="bot-chat-empty">
    <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={56} />
    <h3>开始与 {bot.name} 聊天</h3>
    {purpose && !showFull && <p className="bot-chat-summary">{long ? summarizePurpose(purpose, bot.name) : purpose}</p>}
    {long && <button type="button" className="bot-chat-purpose-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起职责" : "查看完整职责"}<IconChevronDown />
    </button>}
    {showFull && <section className="bot-chat-purpose" aria-label="完整职责说明"><Markdown source={purpose} /></section>}
    {temporary && <p className="bot-chat-summary">临时聊天闲置 7 天后自动归档，归档后按「数据管理」设置清理。右键聊天可设为长期保留。</p>}
    {!temporary && work?.enabled && work.projects && work.sessionId === bot.homeSessionId && <section className="bot-welcome-work" aria-label="主聊天工作入口">
      {work.projects.length ? <>
        <p>直接说想问什么，或把工作交给我。继续之前的工作时，可以提到原任务的名字。</p>
        <div>
          <button type="button" onClick={() => work.start("find")}><Search/>查找任务</button>
        </div>
      </> : <p>还没有可见项目。可以先聊天，或设置我能参与的项目。</p>}
      <button type="button" className="welcome-scope" onClick={() => openWorkAccess(bot.id)}><SlidersHorizontal/>查看工作范围</button>
    </section>}
  </div>;
}

export function BotDraftHeader({ link, bot, state, onOpen, home = false, opening = false }: {
  link: HostLink; bot: StudioBot; state: StateSnapshot; home?: boolean; opening?: boolean;
  onOpen(taskId: string, sessionId?: string): void;
}) {
  const target = { link, kind: "bot" as const, id: bot.id, tasks: state.tasks, profiles: state.profiles, onOpen };
  const deliveries = useDeliveryTimeline({ ...target, disabled: opening });
  const badge = modelBadge({ profileId: bot.profileId, options: {
    model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined,
  } }, state.profiles);
  return <BotChatHeader bot={bot} label={home ? "主聊天" : "临时聊天"} model={<TaskModelPill model={badge} />}>
    {/* A navigation request to the home chat must be consumed by the mounted session, not this loading page. */}
    {!opening && <><ResponsibilityHub {...target} deliveries={deliveries.rows} deliveryInbox={deliveries.available} />{deliveries.inbox}</>}
  </BotChatHeader>;
}

export function BotWorkspaceChat({ link, bot, bots, onOpen, online = true, initialText = "", state, onOpenTask }: {
  link: HostLink; bot: StudioBot; bots: readonly StudioBot[]; onOpen(bot: StudioBot, session: Session): void; online?: boolean; initialText?: string;
  state: StateSnapshot; onOpenTask(taskId: string, sessionId?: string): void;
}) {
  const { tasks, sessions, workspaces } = state;
  const projects = projectWorkspaces(workspaces);
  const workspaceId = bot.workspaceId ?? workspaces.find(isCommon)?.id ?? null;
  const scope = JSON.stringify([bot.id, initialText]);
  const draftKey = `amo.botChat.draft.${scope}`;
  const attemptKey = `amo.botChat.send.${scope}`;
  const [text, setText] = useState(() => readStored(draftKey) ?? initialText);
  const picksKey = draftKey + ".mentions";
  const destinationsKey = draftKey + ".destinations";
  const [picks, setPicks] = useState(() => readPicks(picksKey));
  const [finding, setFinding] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [ticket, setTicket] = useState<LocalBotTicketSeed & { clearDraft?: string }>();
  const field = useRef<ResourceInputHandle>(null);
  const attach = useAttachments(link, { text, insert: (tokens) => field.current?.insert(tokens) });
  const active = useRef(false);
  const inFlight = useRef(false);
  const currentAttempt = useRef<SendAttempt>(null);
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();
  const blocked = !bot.enabled ? "这个 Bot 已暂停" : !online ? "Host 已断开连接" : "";
  const assignment = useAssignWork(() => field.current?.focus(), text);
  const disabled = sending || !!blocked || assignment.busy;
  const assignWork = assignment.action;
  const canSend = !disabled && !assignment.blocked && !!text.trim() && !attach.uploading && !attach.failed;
  function savePicks(next: ReadonlyMap<string, MentionPick>) {
    setPicks(next);
    if (next.size) writeStoredJson(picksKey, Object.fromEntries(next));
    else writeStored(picksKey, null);
  }
  function writeDraft(value: string) {
    setText(value);
    writeStored(draftKey, value === initialText ? null : value);
    if (error) setError("");
    if (picks.size) {
      const remaining = new Map([...picks].filter(([name]) => value.includes("@" + name)));
      if (remaining.size !== picks.size) savePicks(remaining);
    }
  }
  const availableBots = bots.filter((other) => other.enabled && other.id !== bot.id);
  const mentions = useComposerMentions({
    link, text, setText: writeDraft, tasks, sessions, projects, projectsAlways: true, workspaceId, current: null,
    bots: availableBots, picks: { value: picks, set: savePicks },
    onFile: (path) => attach.addFiles([path]), onMark: (ref) => attach.addRefs([ref]), onFind: setFinding, inlineFiles: true,
  });
  const consult = !assignment.active && discussionOnly(text);
  const chain=!assignment.active && !consult && coordinatedMessage(text);
  const targets = useBotRecipients(link, availableBots, mentions.bots(text), sending, { destinationsKey, draft: text });
  const dispatchCount = targets.recipients.length && !chain && !consult && (assignment.active || !ticketDraftText(text)) ? targets.recipients.length : 0;
  const preview = useAssignmentPreview(scope, targets, text, attach.images, mentions.preview, setError, [assignment.active, assignment.target, workspaceId]);
  const slash = useSlashCommands({ link, session: null, draft: { profileId: bot.profileId, workspaceId: bot.workspaceId }, text, setText: writeDraft,
    actions: disabled ? [] : [...(assignWork ? [assignWork] : []), ...mentions.actions],
    onComplete: (caret) => requestAnimationFrame(() => field.current?.setSelectionRange(caret, caret)) });

  useEffect(() => {
    active.current = true;
    const clearDraft = (event: Event) => {
      const sent = (event as CustomEvent<{ key: string; text: string }>).detail;
      if (sent.key === draftKey && sent.text === field.current?.value) {
        setText("");
        setPicks(new Map());
      }
    };
    window.addEventListener(draftSent, clearDraft);
    field.current?.focus();
    return () => {
      active.current = false;
      window.removeEventListener(draftSent, clearDraft);
    };
  }, [draftKey]);

  async function send() {
    if (!canSend || inFlight.current) return;
    if (preview.prepared) return preview.dispatch();
    if (assignment.active) {
      if (targets.recipients.length) return preview.open();
      const message = resourceMessage(mentions.preview(text.trim()), attach.images);
      try {
        if (await assignment.send(message.text, message.ids, title => preview.duplicate(bot, message, title), target => setTicket({ text: mentions.preview(text.trim()), target, clearDraft: text }))) {
          writeDraft("");
          attach.reset();
        }
      } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
      return;
    }
    const converted = ticketDraftText(text);
    if (converted) { setTicket({ text: converted, clearDraft: text }); return; }
    const recipients = chain ? [] : targets.recipients;
    if (recipients.length && !attach.empty && consult) { setError("多人咨询暂不支持附件，请移除后发送。没有创建任务。"); return; }
    if (recipients.length && !attach.empty) return preview.open();
    const request = targets.requestText(text);
    if (recipients.length && !request) { setError("请输入要交给 Bot 的事。"); return; }
    if (targets.recipients.length !== targets.input.botMentions.length) { setError("提及的 Bot 已不可用，请移除后重试。"); return; }
    inFlight.current = true;
    setSending(true);
    setError("");
    try {
      const body = recipients.length === 1 || consult && recipients.length ? request : text.trim();
      const { text: content, ids } = resourceMessage(mentions.preview(body), attach.images);
      const saved = currentAttempt.current ?? (readStoredJson(attemptKey) as Partial<SendAttempt> | undefined);
      const id = saved?.text === content && typeof saved.id === "string" && JSON.stringify(saved.attachments ?? []) === JSON.stringify(ids)
        && JSON.stringify(saved.recipients ?? []) === JSON.stringify(recipients) ? saved.id : crypto.randomUUID();
      const attempt: SendAttempt = { id, text: content, ...(ids.length ? { attachments: ids } : {}), ...(recipients.length ? { recipients } : {}) };
      currentAttempt.current = attempt;
      writeStoredJson(attemptKey, attempt);
      // A direct @ request belongs to the recipient. Opening a draft must never create a blank source session.
      let owner = bot;
      let session: Session;
      if (recipients.length) {
        const first = await sendBotRequests(link, id, recipients, content);
        const target = bots.find((item) => item.id === first?.botId);
        if (!target || !first?.sessionId) throw new Error(first?.result || "Bot 请求未送达。");
        const chats = await call(link, "GET /api/bots/:id/chats", { id: target.id });
        const chat = chats.find((item) => item.id === first.sessionId);
        if (!chat) throw new Error("已发送，暂时无法打开目标聊天。");
        owner = target;
        session = chat;
      } else {
        session = await call(link, "POST /api/bots/:id/chat", { id: bot.id }, attempt);
      }
      if ((readStored(draftKey) ?? initialText) === text) {
        writeStored(draftKey, null);
        writeStored(picksKey, null);
        writeStored(destinationsKey, null);
        window.dispatchEvent(new CustomEvent(draftSent, { detail: { key: draftKey, text } }));
      }
      currentAttempt.current = null;
      if ((readStoredJson(attemptKey) as Partial<SendAttempt> | undefined)?.id === attempt.id) writeStored(attemptKey, null);
      if (active.current) onOpen(owner, session);
    } catch (reason) {
      if (active.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      inFlight.current = false;
      if (active.current) {
        setSending(false);
        requestAnimationFrame(() => field.current?.focus());
      }
    }
  }

  return <section className="bot-chat-start" aria-label={`${bot.name}的新聊天`}>
    <BotDraftHeader link={link} bot={bot} state={state} onOpen={onOpenTask} />
    <div className="bot-chat-start-content"><BotChatEmpty bot={bot} temporary /></div>
    <form className="composer-dock bot-chat-start-form" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className={`composer-card bot-chat-start-composer${dragging && !disabled ? " dropping" : ""}`}
        onDragOver={(event) => { if (!disabled && attach.onDragOver(event)) setDragging(true); }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={(event) => {
          setDragging(false);
          if (!disabled && !event.defaultPrevented) attach.onDrop(event);
        }}>
        {preview.notice()}
        {!chain && !preview.prepared && !targets.recipients.length && <DispatchBar bot={bot} assignment={assignment} />}
        <div className="chat-input">
          {!chain && <RecipientNotice text={text} bots={availableBots} bound={targets.input.botMentions} pick={mentions.dropBot?.pick} disabled={!canSend} plain={() => void send()} />}
          {targets.menu}
          <AttachmentInput ref={field} attach={attach} aria-label="聊天消息" placeholder={blocked || (assignment.active ? "输入任务要求，发送后创建任务" : `给 ${bot.name} 发消息`)} rows={2}
            disabled={disabled} value={text} onChange={writeDraft} onSelect={(selection) => { mentions.track(selection); slash.track(selection); }}
            mentions={mentions.names} mentionKinds={mentions.kinds} {...targets.input} skills={slash.skills} onOpenSkill={slash.openSkill} onKeyDown={(event) => {
              if (slash.onKeyDown(event) || mentions.onKeyDown(event)) return;
              if (workspaceId && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
                event.preventDefault();
                setFinding("");
                return;
              }
              if (event.nativeEvent.isComposing || !chatEnterAction(event, enterMode, newline, text.includes("\n"))) return;
              event.preventDefault();
              if (!event.repeat) void send();
            }} />
        </div>
        <MentionList mentions={mentions} />
        <SlashMenu slash={slash} />
        <div className="chat-bar">
          <div className="status-line">
            <ComposerAddMenu attach={attach} fileInputId="bot-chat-attach-input" disabled={disabled} goal={{ detail: "当前会话暂不支持" }} assignWork={assignWork}
              references={{ field, mentions, ...(workspaceId ? { find: () => setFinding("") } : {}) }} />
            {assignment.tag}
          </div>
          <div className="chat-send-actions">
            <span className="composer-hint">{sending ? "正在发送…" : attach.uploading ? "图片上传中…" : attach.failed ? "请移除上传失败的图片" : ""}</span>
            {chain && <small className="bot-relay-label" role="status" title="前一步验收后再启动下一步">顺序接力</small>}
            <DispatchActions recipients={dispatchCount} requiresPreview={assignment.active || !attach.empty} prepared={preview.prepared}
              onPreview={preview.open} disabled={!canSend || preview.changed || (dispatchCount > 0 && !targets.requestText(text))}
              label={assignment.active ? "发送并创建任务" : "发送消息"} title={assignment.blocked ? "请先选择专题或项目" : assignment.active ? "发送并创建任务" : "发送消息"} />
          </div>
        </div>
      </div>
    </form>
    {assignment.dialog}
    {preview.recipients && <AssignmentPreview key={preview.key} prepared={preview.prepared} onPrepare={preview.prepare} scope={scope} link={link} tasks={tasks} topics={state.topics} workspaces={workspaces}
      workspaceId={assignment.target?.workspaceId ?? workspaceId ?? undefined} topicId={assignment.target?.topicId}
      recipients={preview.recipients} onTask={onOpenTask} onClose={preview.close}
      onDone={() => { preview.close(); assignment.clear(); writeDraft(""); attach.reset(); }} />}
    {finding !== null && workspaceId && <FileSelector link={link} workspaceId={workspaceId} initialQuery={finding}
      onPick={(path) => attach.addFiles([path])} onMark={(path) => markFileMessage(link, path)}
      onClose={() => { setFinding(null); requestAnimationFrame(() => field.current?.focus()); }} />}
    {mentions.askingTemplate && <PromptTemplateDialog link={link} workspaceId={workspaceId} projects={projects} onDone={(body) => {
      const caret = mentions.finishTemplate(body);
      requestAnimationFrame(() => {
        field.current?.focus();
        if (caret !== null) field.current?.setSelectionRange(caret, caret);
      });
    }} />}
    {ticket && <LocalBotTicket directory={{ link, workspaces, onTask: onOpenTask }} bot={bot} workspaceId={bot.workspaceId} sessionId={null} seed={ticket}
      onClose={() => setTicket(undefined)} onCreated={() => {
        if (ticket.clearDraft !== undefined && (readStored(draftKey) ?? initialText) === ticket.clearDraft) {
          setText(""); writeStored(draftKey, null); savePicks(new Map());
          attach.reset();
          if (ticket.target) assignment.clear();
        }
      }} />}
  </section>;
}
