import { useEffect, useRef, useState } from "react";
import type { Session, StudioBot, Workspace } from "@amo-studio/protocol";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { resourceMessage } from "../attach/inlineResources.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { useAttachments } from "../attach/useAttachments.js";
import { IconArrowUp } from "../chat/icons.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import { chatEnterAction, useEnterMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import { call, type HostLink } from "../host/client.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { LocalBotTicket, ticketDraftText } from "./LocalBotTicket.js";
import "./BotWorkspaceChat.css";

interface SendAttempt { id: string; text: string; attachments?: string[] }
const draftSent = "amo:bot-draft-sent";

export function BotChatEmpty({ bot }: { bot: StudioBot }) {
  return <div className="bot-chat-empty" data-testid="bot-chat-empty">
    <BotAvatar name={bot.name} avatar={bot.avatar} size={48} />
    <h3>开始与 {bot.name} 聊天</h3>
    {bot.purpose && <p>{bot.purpose}</p>}
  </div>;
}

export function BotWorkspaceChat({ link, bot, onOpen, online = true, initialText = "", workspaces, onOpenTask }: {
  link: HostLink; bot: StudioBot; onOpen(session: Session): void; online?: boolean; initialText?: string;
  workspaces: readonly Workspace[]; onOpenTask(taskId: string): void;
}) {
  const scope = JSON.stringify([bot.id, initialText]);
  const draftKey = `amo.botChat.draft.${scope}`;
  const attemptKey = `amo.botChat.send.${scope}`;
  const [text, setText] = useState(() => readStored(draftKey) ?? initialText);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [ticket, setTicket] = useState<{ text?: string; clearDraft?: string }>();
  const field = useRef<ResourceInputHandle>(null);
  const attach = useAttachments(link, { text, insert: (tokens) => field.current?.insert(tokens) });
  const active = useRef(false);
  const inFlight = useRef(false);
  const currentAttempt = useRef<SendAttempt>(null);
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();
  const blocked = !bot.enabled ? "这个 Bot 已暂停" : !online ? "Host 已断开连接" : "";
  const disabled = sending || !!blocked;
  const canSend = !disabled && !!text.trim() && !attach.uploading && !attach.failed;
  function writeDraft(value: string) {
    setText(value);
    writeStored(draftKey, value === initialText ? null : value);
  }
  const slash = useSlashCommands({ link, session: null, draft: { profileId: bot.profileId, workspaceId: bot.workspaceId }, text, setText: writeDraft,
    actions: disabled ? [] : [{ name: "开工单", description: "创建本地工单", select: () => setTicket({ clearDraft: /^\s*\/开?工?单?\s*$/u.test(text) ? text : undefined }) }],
    onComplete: (caret) => requestAnimationFrame(() => field.current?.setSelectionRange(caret, caret)) });

  useEffect(() => {
    active.current = true;
    const clearDraft = (event: Event) => {
      const sent = (event as CustomEvent<{ key: string; text: string }>).detail;
      if (sent.key === draftKey) setText((current) => current === sent.text ? "" : current);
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
    const converted = ticketDraftText(text);
    if (converted) { setTicket({ text: converted, clearDraft: text }); return; }
    inFlight.current = true;
    setSending(true);
    setError("");
    try {
      const { text: content, ids } = resourceMessage(text.trim(), attach.images);
      const saved = currentAttempt.current ?? (readStoredJson(attemptKey) as Partial<SendAttempt> | undefined);
      const id = saved?.text === content && typeof saved.id === "string" && JSON.stringify(saved.attachments ?? []) === JSON.stringify(ids)
        ? saved.id : crypto.randomUUID();
      const attempt: SendAttempt = { id, text: content, ...(ids.length ? { attachments: ids } : {}) };
      currentAttempt.current = attempt;
      writeStoredJson(attemptKey, attempt);
      const session = await call(link, "POST /api/bots/:id/chat", { id: bot.id }, attempt);
      if ((readStored(draftKey) ?? initialText) === text) {
        writeStored(draftKey, null);
        window.dispatchEvent(new CustomEvent(draftSent, { detail: { key: draftKey, text } }));
      }
      currentAttempt.current = null;
      if ((readStoredJson(attemptKey) as Partial<SendAttempt> | undefined)?.id === attempt.id) writeStored(attemptKey, null);
      if (active.current) onOpen(session);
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
    <div className="bot-chat-start-content"><BotChatEmpty bot={bot} /></div>
    <form className="bot-chat-start-form" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className={`composer-card bot-chat-start-composer${dragging && !disabled ? " dropping" : ""}`}
        onDragOver={(event) => { if (!disabled && attach.onDragOver(event)) setDragging(true); }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={(event) => {
          setDragging(false);
          if (!disabled && !event.defaultPrevented) attach.onDrop(event);
        }}>
        <div className="chat-input">
          <AttachmentInput ref={field} attach={attach} aria-label="聊天消息" placeholder={blocked || `给 ${bot.name} 发消息`} rows={2}
            disabled={disabled} value={text} onChange={writeDraft} onSelect={slash.track} skills={slash.skills} onOpenSkill={slash.openSkill} onKeyDown={(event) => {
              if (slash.onKeyDown(event)) return;
              if (event.nativeEvent.isComposing || !chatEnterAction(event, enterMode, newline, text.includes("\n"))) return;
              event.preventDefault();
              if (!event.repeat) void send();
            }} />
        </div>
        <SlashMenu slash={slash} />
        <div className="bot-chat-start-tools">
          <ComposerAddMenu attach={attach} fileInputId="bot-chat-attach-input" disabled={disabled} goal={{ detail: "进入聊天后开启" }} onOpenTicket={() => setTicket({})} />
          <button type="submit" className="btn-primary bot-chat-start-send" aria-label="发送消息" title="发送消息"
            disabled={!canSend}><IconArrowUp /></button>
        </div>
      </div>
    </form>
    {ticket && <LocalBotTicket directory={{ link, workspaces, onTask: onOpenTask }} bot={bot} workspaceId={bot.workspaceId} seed={ticket}
      onClose={() => setTicket(undefined)} onCreated={() => {
        if (ticket.clearDraft !== undefined && (readStored(draftKey) ?? initialText) === ticket.clearDraft) {
          setText(""); writeStored(draftKey, null);
        }
      }} />}
  </section>;
}
