import { acceptsBotMessages, supportsIsolatedReply, type GroupPostInput, type ModelProfile } from "@amo-studio/protocol";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import type { StudioBot } from "@amo-studio/protocol";
import { ResourceInput, type ResourceInputHandle } from "../attach/ResourceInput.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { IconArrowUp, IconCheck, IconChevronDown, IconPeople } from "../chat/icons.js";
import { chatEnterAction, useEnterMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import type { HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { coordinationLabels, EVERYONE, groupMentionNames, groupReplyTargets, inferCoordination, type GroupChoice, type GroupReplyChoice } from "./groupRouting.js";
import "./groupCoordination.css";

type Attempt = { key: string; id: string };
const NO_OPTIONS: readonly never[] = [];

function ReplyMenu({ trigger, members, ownerId, choice, onPick, onClose }: { trigger: HTMLButtonElement; members: readonly StudioBot[]; ownerId?: string; choice: GroupReplyChoice; onPick(choice: GroupReplyChoice): void; onClose(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const bounds = trigger.getBoundingClientRect();
  useLayoutEffect(() => {
    const menu = box.current;
    if (menu) setHeight(menu.offsetHeight);
  }, [members.length]);
  useLayoutEffect(() => box.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus(), []);
  function item(value: GroupReplyChoice, label: string, member?: StudioBot) {
    return <button key={value} type="button" role="menuitemradio" aria-label={member?.name} aria-checked={choice === value} onClick={() => { onPick(value); onClose(); }}>
      {member ? <BotAvatar botId={member.id} name={member.name} avatar={member.avatar} size={21} /> : <IconPeople />}
      <span>{label}</span>{member && member.id === ownerId && <span className="bot-owner-badge">群主</span>}{choice === value && <IconCheck />}
    </button>;
  }
  return createPortal(<ContextMenu label="谁来回复" trigger={trigger} at={{ x: bounds.left, y: bounds.top - height - 6 }} className="bot-group-reply-menu" boxRef={box} onClose={onClose} onKeyDown={(event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  }}>
    <div className="bot-menu-title">谁来回复你的消息</div>
    {members.map((bot) => item(`bot:${bot.id}`, bot.name, bot))}
    {!!members.length && <hr className="menu-rule" />}
    {item("all", "所有 Bots")}
    {item("mentions", "仅在被提及时")}
  </ContextMenu>, document.body);
}

export interface BotGroupComposerHandle {
  replyTo(bot: StudioBot): void;
  continueDiscussion(summary: string, ids: string[]): void;
}

export function BotGroupComposer({ ref, link, groupId, members, ownerId, onSend, profiles, workEnabled }: {
  ref: Ref<BotGroupComposerHandle>; link: HostLink; groupId: string; members: readonly StudioBot[]; ownerId?: string;
  onSend(payload: GroupPostInput): Promise<void>; profiles: readonly ModelProfile[]; workEnabled: boolean;
}) {
  const draftKey = `amo.botGroup.draft.${groupId}`;
  const modeKey = `amo.botGroup.reply.${groupId}`;
  const attemptKey = `amo.botGroup.send.${groupId}`;
  const [text, setText] = useState(() => readStored(draftKey) ?? "");
  const [mode, setMode] = useState(() => readStored(modeKey));
  const [method, setMethod] = useState<GroupChoice>("auto");
  const [menu, setMenu] = useState<HTMLButtonElement>();
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const input = useRef<ResourceInputHandle>(null);
  const enabled = members.filter((bot) => acceptsBotMessages(bot));
  const prevOwnerRef = useRef(ownerId);
  useEffect(() => {
    if (prevOwnerRef.current === ownerId) return;
    prevOwnerRef.current = ownerId;
    if (ownerId && enabled.some((bot) => bot.id === ownerId)) {
      const next: GroupReplyChoice = `bot:${ownerId}`;
      setMode(next);
      writeStored(modeKey, next);
    }
  }, [ownerId, enabled, modeKey]);
  const defaultBot = (ownerId ? enabled.find((bot) => bot.id === ownerId) : undefined) ?? enabled[0];
  const selected = enabled.find((bot) => mode ? mode === `bot:${bot.id}` : bot.id === defaultBot?.id);
  const selectedIsOwner = !!selected && selected.id === ownerId;
  const plan = !workEnabled || method === "plain" ? undefined : method === "auto" ? inferCoordination(text) : method;
  const useTeam = plan && !mode && !groupMentionNames(text, members).length && enabled.length <= 6;
  const choice: GroupReplyChoice = useTeam ? "all" : selected ? `bot:${selected.id}` : mode === "all" ? "all" : "mentions";
  const choiceLabel = choice === "all" ? "所有 Bots" : selected?.name ?? "仅在被提及时";
  const targets = groupReplyTargets(text.trim(), members, choice);
  const chair = targets.includes(ownerId ?? "") ? ownerId : targets[0];
  const participants = plan ? enabled.filter(b => targets.includes(b.id)) : [];
  const issue = !plan ? "" : !targets.length || targets.length > 6 ? "请选择 1 至 6 位成员，或切回普通消息。" :
    participants.some(b => b.preferences?.allowPeerCollaboration === false || b.preferences?.allowGroupAsk === false) ? "有成员关闭了主动协作或群内提问，请调整回复对象。" :
    participants.some(b => !supportsIsolatedReply(profiles.find(p => p.id === b.profileId && !p.unavailable && !p.hidden)?.runtime)) ? "有成员的渠道不支持独立文本讨论，请调整回复对象或切回普通消息。" : "";
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();

  function draft(next: string) {
    const value = next.slice(0, 20_000);
    setText(value);
    writeStored(draftKey, value || null);
  }

  function choose(value: GroupReplyChoice) {
    setMode(value);
    writeStored(modeKey, value);
  }

  const mentions = useComposerMentions({
    link, text, setText: draft, bots: [...enabled.filter((bot) => bot.name.normalize("NFKC").toLowerCase() !== EVERYONE), { id: EVERYONE, name: EVERYONE, purpose: "提及所有接收消息的成员" }],
    tasks: NO_OPTIONS, sessions: NO_OPTIONS, current: null, workspaceId: null, templates: false, onFile: () => {}, onFind: () => {},
  });

  function insertMention(name: string) {
    const field = input.current;
    if (!field || sending) return;
    const at = field.selectionStart;
    const space = at > 0 && !/\s/u.test(field.value[at - 1]!) ? " " : "";
    field.focus();
    field.insert(`${space}@${name}${name ? " " : ""}`);
    mentions.track(field);
  }

  useImperativeHandle(ref, () => ({ replyTo(bot) {
    if (acceptsBotMessages(bot)) {
      choose(`bot:${bot.id}`);
      if (bot.name.normalize("NFKC").toLowerCase() === EVERYONE) input.current?.focus();
      else insertMention(bot.name);
    }
  }, continueDiscussion(summary, ids) {
    if (sending || text.trim()) { setError("请先处理当前草稿，再继续讨论。"); input.current?.focus(); return; }
    const names = enabled.filter(b => ids.includes(b.id)).map(b => "@" + b.name);
    if (names.length !== ids.length) { setError("参与成员已变化，请重新选择回复对象。"); return; }
    setError("");
    setMethod("discuss");
    draft(names.join(" ") + " 继续讨论下面的方案，请重点核对分歧和遗漏。\n\n" + summary.slice(0, 3000).replace(/[@＠﹫]/g, "〔提及〕"));
    input.current?.focus();
  } }));
  useEffect(() => { input.current?.focus(); }, []);

  async function submit() {
    const content = text.trim();
    if (!content || inFlight.current || issue) return;
    const targetIds = targets;
    const coordination = plan && chair ? { mode: plan, hostId: chair, automatic: method === "auto" } : undefined;
    const key = JSON.stringify([content, [...targetIds].sort(), ...(coordination ? [coordination] : [])]);
    const saved = readStoredJson(attemptKey) as Partial<Attempt> | null;
    const attempt = saved?.key === key && typeof saved.id === "string" ? { key, id: saved.id } : { key, id: crypto.randomUUID() };
    writeStoredJson(attemptKey, attempt);
    inFlight.current = true;
    setSending(true);
    setError("");
    mentions.track({ selectionStart: null });
    try {
      await onSend({ id: attempt.id, text: content, targetIds, coordination });
      setMethod("auto");
      const savedDraft = readStored(draftKey);
      if (savedDraft === null || savedDraft === text) draft("");
      const currentAttempt = readStoredJson(attemptKey) as Partial<Attempt> | null;
      if (currentAttempt?.id === attempt.id) writeStored(attemptKey, null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setSending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  return <form className="bot-group-compose-wrap" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="composer-card bot-group-composer">
      {plan && <div className="gc-intent" role="status">
        <strong>{method === "auto" ? "自动 · " : ""}{coordinationLabels[plan]}</strong>
        {issue ? <span className="form-error">{issue}</span> : <>
          <span>{targets.length} 人参与 · 最多 {targets.length + (targets.length > 1 ? 2 : 1)} 次回复 · 确认前仅讨论</span>
          {participants.map(b => <span key={b.id}><BotAvatar botId={b.id} avatar={b.avatar} name={b.name} size={17}/>{b.name}{b.id === chair && "汇总"}</span>)}
        </>}
      </div>}
      <ResourceInput ref={input} value={text} resources={NO_OPTIONS} mentions={mentions.names} mentionKinds={mentions.kinds} disabled={sending}
        aria-label="群组消息" placeholder="给群组发消息，输入 @ 可选成员" rows={2} onChange={draft} onSelect={mentions.track}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || mentions.onKeyDown(event)) return;
          if (!chatEnterAction(event, enterMode, newline, text.includes("\n"))) return;
          event.preventDefault();
          void submit();
        }} />
      <MentionList mentions={mentions} />
      <div className="bot-group-composer-tools">
        <button className="bot-icon-button bot-group-at" type="button" aria-label="提及" title="提及成员" disabled={sending} onClick={() => insertMention("")}>@</button>
        <button type="button" className="bot-group-reply-trigger" aria-label={`回复对象：${choiceLabel}`} aria-haspopup="menu" aria-expanded={!!menu} disabled={sending}
          onClick={(event) => { mentions.track({ selectionStart: null }); setMenu(menu ? undefined : event.currentTarget); }}>
          <span>回复</span>{!useTeam && selected && <BotAvatar botId={selected.id} name={selected.name} avatar={selected.avatar} size={17} />}<span className="bot-group-recipient">{choiceLabel}</span>{!useTeam && selectedIsOwner && <span className="bot-owner-badge">群主</span>}<IconChevronDown />
        </button>
        {workEnabled && <select className="gc-method" aria-label="本次协作方式" disabled={sending} value={method} onChange={e => setMethod(e.target.value as GroupChoice)}>
          <option value="auto">自动</option><option value="plain">普通消息</option>
          <option value="discuss">讨论</option><option value="collaborate">协作</option><option value="relay">接力</option>
        </select>}
        <button type="submit" className="btn-primary bot-group-send" aria-label="发送群组消息" title="发送群组消息" disabled={sending || !!issue || !text.trim()}><IconArrowUp /></button>
      </div>
    </div>
    {menu && <ReplyMenu trigger={menu} members={enabled} ownerId={ownerId} choice={choice} onPick={(value) => { choose(value); requestAnimationFrame(() => input.current?.focus()); }} onClose={() => { setMenu(undefined); menu.focus({ preventScroll: true }); }} />}
  </form>;
}
