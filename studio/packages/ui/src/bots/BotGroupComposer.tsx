import { acceptsBotMessages, isCommon, latestGroupTopic, projectWorkspaces, type BotGroupPost, type GroupPostInput, type StateSnapshot } from "@amo-studio/protocol";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import type { StudioBot, GroupPolicy, GroupProject } from "@amo-studio/protocol";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { replaceResources, resourceMessage } from "../attach/inlineResources.js";
import { useAttachments } from "../attach/useAttachments.js";
import { MentionList } from "../attach/useMentions.js";
import { moveMentions } from "../attach/mentions.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import { useBotComposerReferences } from "./useBotComposerReferences.js";
import { useBotGroups } from "./roster.js";
import { groupInvitation, invitationOptions, teamOptions } from "./groupInvitations.js";
import { IconArrowUp, IconCheck, IconChevronDown, IconPeople } from "../chat/icons.js";
import { chatEnterAction, ENTER_MODES, NEWLINE_SHORTCUTS, sendChord, useEnterMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import type { HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { canDiscuss, coordinationLabels, EVERYONE, groupMentionNames, groupProjectRoute, groupReplyRoute, projectAllows, retainedAddress, type GroupChoice, type GroupReplyChoice } from "./groupRouting.js";
import "./groupCoordination.css";

type Attempt = { key: string; id: string };

function ReplyMenu({ trigger, members, ownerId, choice, canOrganize, onPick, onClose }: { trigger: HTMLButtonElement; members: readonly StudioBot[]; ownerId?: string; choice: GroupReplyChoice; canOrganize: boolean; onPick(choice: GroupReplyChoice): void; onClose(): void }) {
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
    {canOrganize && item("auto", "自动组织")}
    {members.map((bot) => item(`bot:${bot.id}`, bot.name, bot))}
    {!!members.length && <hr className="menu-rule" />}
    {item("all", "所有 Bots")}
    {item("mentions", "仅在被提及时")}
  </ContextMenu>, document.body);
}

export interface BotGroupComposerHandle {
  replyTo(bot: StudioBot): void;
  continueDiscussion(summary: string, ids: string[], workspaceId?:string): void;
}

export function BotGroupComposer({ ref, link, groupId, members, bots, ownerId, onSend, state, workEnabled, policy, projects, posts, loading }: {
  bots: readonly StudioBot[];
  policy?:GroupPolicy; projects:GroupProject[]; loading:boolean; posts:BotGroupPost[]|null;
  ref: Ref<BotGroupComposerHandle>; link: HostLink; groupId: string; members: readonly StudioBot[]; ownerId?: string;
  onSend(payload: GroupPostInput): Promise<void>; state: StateSnapshot; workEnabled: boolean;
}) {
  const draftKey = `amo.botGroup.draft.${groupId}`;
  const contextKey = draftKey + ".context";
  const rosterKey = draftKey + ".roster";
  const continuationKey = draftKey + ".discussion";
  const attemptKey = `amo.botGroup.send.${groupId}`;
  const [text, setText] = useState(() => readStored(draftKey) ?? "");
  const [draftContext, bindDraft] = useState(() => readStored(contextKey));
  const [draftRoster, bindRoster] = useState(() => readStored(rosterKey));
  // A previous default owner was also stored as an explicit choice. Do not pin new discussions to that cache.
  const [mode, setMode] = useState<GroupReplyChoice>("auto");
  const [method, setMethod] = useState<GroupChoice>("auto");
  const [explicitAuto, setExplicitAuto] = useState(false);
  // Editing or restoring a follow-up must not move a quoted discussion to the team's default project.
  const [continuation, setContinuation] = useState(() => text ? readStored(continuationKey) : null);
  const [menu, setMenu] = useState<HTMLButtonElement>();
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const input = useRef<ResourceInputHandle>(null);
  const { profiles, workspaces } = state;
  const [dragging, setDragging] = useState(false);
  const attach = useAttachments(link, { text, insert: tokens => input.current?.insert(tokens) });
  // A filename in a draft token must never select a project or a recipient.
  const prose = replaceResources(text, () => " \ufffc ");
  const otherTeams = useBotGroups(link).filter(team => team.id !== groupId);
  const guests = bots.filter(bot => !members.some(member => member.id === bot.id) && bot.name.normalize("NFKC").toLowerCase() !== EVERYONE);
  const enabled = members.filter((bot) => acceptsBotMessages(bot));
  const roster = JSON.stringify(enabled.map(bot=>[bot.id,bot.name]).sort());
  useEffect(() => {
    setMode("auto");
    setMethod("auto");
    setExplicitAuto(false);
    setMenu(undefined);
  }, [ownerId, groupId, !!policy]);
  const topic = latestGroupTopic(posts ?? []);
  const ordinaryThread = !policy && !explicitAuto && !topic?.scope && !topic?.coordination && topic?.replies.some(r=>!!r.sessionId);
  const continuing = continuation !== null;
  const context = JSON.stringify([policy?.mode, policy?.workspaceId, topic?.id]);
  const previousProject = policy && topic?.coordination && topic.coordination.defaultWorkspaceId === (policy.workspaceId ?? null) &&
    !topic.scope?.batch && !topic.scope?.invite && !topic.coordination.stopped && !topic.coordination.issue
    ? topic.scope?.workspaceId : undefined;
  const sendLabel = "发送团队消息";
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();

  function rememberRoster(value: string | null) {
    if (draftRoster === value) return;
    bindRoster(value);
    writeStored(rosterKey, value);
  }

  function draft(value: string) {
    const retained = picks.size ? retainedAddress(text, value) : undefined;
    prunePicks(value, retained);
    setError("");
    if (!value.trim()) {
      setContinuation(null);
      writeStored(continuationKey,null);
    }
    const bound = value ? context : null;
    // 选择全体后即固定名单。编辑正文不能把新入群的人自动加进来。
    const keepAll = all && (choice === "all" || retained?.(EVERYONE));
    if (!keepAll || !draftRoster || !value) rememberRoster(value ? roster : null);
    bindDraft(bound);
    writeStored(contextKey, bound);
    setText(value);
    writeStored(draftKey, value || null);
  }

  function choose(value: GroupReplyChoice) {
    if (value === "all") rememberRoster(roster);
    setMode(value);
    setExplicitAuto(value==="auto");
    if (value === "auto") setMethod("auto");
  }

  const mentionable = enabled.filter((bot) => bot.name.normalize("NFKC").toLowerCase() !== EVERYONE);
  const { mentions, references, dialogs, picks, prunePicks, scope: draftScope } = useBotComposerReferences({
    field: input, picksKey: draftKey + ".mentions", state, workspaceId: workspaces.find(isCommon)?.id ?? null, attach,
    scopeForPicks: picks => {
      const available = policy ? projects : projectWorkspaces(workspaces);
      const route = groupProjectRoute(text, available, picks, { policy, continuation, previousProject });
      const project = available.find(p => p.id === route.workspaceId);
      const invitations = workEnabled && !route.batch ? { guests: invitationOptions(guests, otherTeams, profiles, project), teams: teamOptions(bots, otherTeams) } : undefined;
      return { ...route, project, invitations };
    },
    referenceName: ({ kind, name: title }) => {
      // A session title can start with the first message followed by a truncated reference block.
      const name = title.trim().split(/\r?\n/u, 1)[0]!.trim();
      if (!groupMentionNames("@" + name, bots).length && !name.startsWith("团队·")) return name;
      const label = kind === "project" ? "项目" : kind === "topic" ? "专题" : kind === "task" ? "任务" : "会话";
      return label + "·" + name.replace(/[@＠﹫]/gu, "·");
    },
    link, text, setText: draft, bots: [...mentionable, { id: EVERYONE, name: EVERYONE, purpose: "提及所有接收消息的成员" }],
  });
  const slash = useSlashCommands({ link, session: null, text, setText: draft, actions: mentions.actions,
    onComplete: caret => requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret)) });
  const { project, batch, invitations, issue: referenceIssue, workspaceId: referencedId } = draftScope!;
  const { named, canOrganize, organize, plan, choice, targets, missing, unpickedEveryone } = groupReplyRoute(prose, members,
    { project: !!policy, workEnabled, profiles, ownerId, mode, method, ordinaryThread, picks });
  const selected = enabled.find(bot => choice === `bot:${bot.id}`);
  const selectedIsOwner = !!selected && selected.id === ownerId;
  const choiceLabel = choice === "auto" ? "自动组织" : choice === "all" ? "所有 Bots" : selected?.name ?? "仅在被提及时";
  const chair = targets.includes(ownerId ?? "") ? ownerId : targets[0];
  const all = named.includes(EVERYONE) || choice === "all" && !named.length;
  const workspaceId = policy ? referencedId : undefined;
  const projectIssue = !policy ? (continuing ? "本群已切换为普通群聊，请清空原讨论草稿后重新输入。" : "") : !workEnabled ? "群聊交办已关闭，请在设置中恢复或切换到普通群聊。" : loading ? "正在核对项目…" :
    !posts ? "正在读取群消息…" : text.trim() && draftContext !== context ? "本条草稿的讨论或开工规则已变化，请核对并编辑消息后再发。" : workspaceId&&!project ? "本次项目不可用，请用 @ 重新选择项目。" : "";
  const participants = enabled.filter(b => targets.includes(b.id));
  const scopes = batch ? batch.map(item => item.project) : project ? [project] : [];
  const invitation = groupInvitation(prose, picks, members, bots, otherTeams, profiles, project);
  const invited = batch ? undefined : invitation;
  const rosterChanged = draftRoster && draftRoster !== roster && (all || named.length || prose.trimStart().startsWith("@"));
  const rosterIssue = rosterChanged ? all ? "本群收件人已变化，请重新选择全体成员。" : "本群收件人已变化，请核对名单并编辑消息后再发。" : "";
  const issue = projectIssue || referenceIssue || invited?.issue || rosterIssue ||
    (batch && (named.length || invitation) ? "跨项目点名请分开发送，以免把消息发给其他项目的成员。" :
    invited ? (!workEnabled ? "临时讨论已关闭，请在设置中开启群聊交办。" : "") :
    missing ? "收件人已暂停或关闭消息，请检查名单。" :
    project && participants.some(b => !projectAllows(b, project)) ? "有成员没有本次项目权限，请检查提及名单。" :
    !plan && !policy ? "" : !targets.length && !organize ? "请指定至少 1 位可用成员。" : targets.length > 6 ? "一次讨论最多指定 6 位可用成员。" :
    !named.length && scopes.some(p => !enabled.some(b => projectAllows(b, p) && canDiscuss(b, profiles))) ? "没有可在本次项目讨论的成员，请检查成员权限和渠道。" :
    participants.some(b => b.preferences?.allowPeerCollaboration === false || b.preferences?.allowGroupAsk === false) ? "有成员关闭了主动协作或群内提问，请检查成员设置。" :
    participants.some(b => !canDiscuss(b, profiles)) ? "有成员的渠道不支持独立文本讨论，请检查渠道设置。" : "");
  const blocked = sending || !!issue || !text.trim() || attach.uploading || attach.failed;

  function insertMention(name: string) {
    const field = input.current;
    if (!field || sending) return;
    const at = field.selectionStart;
    const space = at > 0 && !/\s/u.test(field.value[at - 1]!) ? " " : "";
    field.focus();
    const inserted = `${space}@${name}${name ? " " : ""}`;
    const offsets = moveMentions(mentions.offsets, at, field.selectionEnd, inserted.length);
    field.insert(inserted);
    mentions.track(field);
    return { at: at + space.length, text: field.value, offsets };
  }

  useImperativeHandle(ref, () => ({ replyTo(bot) {
    if (acceptsBotMessages(bot)) {
      if (!policy) choose(`bot:${bot.id}`);
      if (bot.name.normalize("NFKC").toLowerCase() === EVERYONE) input.current?.focus();
      else {
        const inserted = insertMention(bot.name);
        if (inserted) mentions.dropBot?.pick(bot.id, bot.name, inserted);
      }
    }
  }, continueDiscussion(summary, ids, workspaceId) {
    if (sending || text.trim()) { setError("请先处理当前草稿，再继续讨论。"); input.current?.focus(); return; }
    const names = enabled.filter(b => ids.includes(b.id)).map(b => "@" + b.name);
    if (names.length !== ids.length) { setError("参与成员已变化，请重新发起讨论。"); return; }
    setError("");
    setMethod("discuss");
    const message = names.join(" ") + " 继续讨论下面的方案，请重点核对分歧和遗漏。\n\n" + summary.slice(0, 3000).replace(/[@＠﹫]/g, "〔提及〕");
    if (policy) {
      setContinuation(workspaceId ?? "");
      writeStored(continuationKey,workspaceId ?? "");
    }
    draft(message);
    input.current?.focus();
  } }));
  useEffect(() => { input.current?.focus(); }, []);

  async function submit() {
    if (blocked || inFlight.current) return;
    // Number each project's resources separately before sending the first line.
    let messages: ReturnType<typeof resourceMessage>[];
    try {
      messages = (batch ?? [{ text: text.trim() }]).map(line => resourceMessage(mentions.preview(line.text), attach.images));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (messages.some(message => message.text.length > 20_000)) { setError("消息和引用合计超过 20000 字，请精简后再发。"); return; }
    const targetIds = invited?.invite.botIds ?? targets;
    const coordination = invited ? { mode: "discuss" as const, hostId: targetIds[0]! }
      : plan && chair ? { mode: plan, hostId: chair } : undefined;
    const scope = invited ? { workspaceId, invite: invited.invite } : policy ? { workspaceId } : undefined;
    const natural = !invited && policy && !continuing && workspaceId && !batch ? {mode:policy.mode, topicId:topic?.id ?? null, defaultWorkspaceId:policy.workspaceId ?? null,
      ...(policy.mode==="direct" ? {autoDispatch:true as const} : {})} : undefined;
    const key = JSON.stringify([messages, [...targetIds].sort(), coordination, invited ? undefined : organize, scope, natural, batch?.map(b=>b.project.id)]);
    const saved = readStoredJson(attemptKey) as Partial<Attempt> | null;
    const attempt = saved?.key === key && typeof saved.id === "string" ? { key, id: saved.id } : { key, id: crypto.randomUUID() };
    writeStoredJson(attemptKey, attempt);
    inFlight.current = true;
    setSending(true);
    setError("");
    mentions.track({ selectionStart: null });
    try {
      for (const [index, message] of messages.entries()) {
        const line = batch?.[index];
        const payload: GroupPostInput = { id: attempt.id, text: message.text, ...(message.ids.length ? { attachments: message.ids } : {}),
          targetIds, ...(!invited && organize ? { organize } : { coordination }), scope, natural };
        if (line) await onSend({ ...payload, id: attempt.id + "-" + index, organize: "discuss",
          scope: { workspaceId: line.project.id, batch: { id: attempt.id, index, count: messages.length } } });
        else await onSend(payload);
      }
      setMethod("auto");
      const savedDraft = readStored(draftKey);
      if (savedDraft === null || savedDraft === text) { draft(""); attach.reset(); }
      const currentAttempt = readStoredJson(attemptKey) as Partial<Attempt> | null;
      if (currentAttempt?.id === attempt.id) writeStored(attemptKey, null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message === "Failed to fetch" ? "连接中断，草稿已保留。请检查连接后重新发送。" : message);
    } finally {
      inFlight.current = false;
      setSending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  return <form className="bot-group-compose-wrap" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className={`composer-card bot-group-composer${dragging && !sending ? " dropping" : ""}`}
      onDragOver={event => { if (!sending && attach.onDragOver(event)) setDragging(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={event => { setDragging(false); if (!sending && !event.defaultPrevented) attach.onDrop(event); }}>
      {text.trim() && issue && <div className="gp-send-info" role="alert">{issue}</div>}
      {invited && !issue && <div className="gc-intent" role="status" aria-label="本次邀请">
        <strong>临时邀请 · {invited.people.length} 人</strong>
        {invited.people.map(bot => <span key={bot.id}><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={17} />{bot.name}</span>)}
        <span>仅分享本条消息和附件，讨论后结束</span>
      </div>}
      {!issue && !invited && !plan && text.trim() && (all || !!named.length) && <div className="gc-intent" role="status" aria-label="本次收件人">
        <strong>{all ? "发送给全体" : "本次点名"} · {participants.length} 人</strong>
        {participants.slice(0,6).map(bot=><span key={bot.id}><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={17}/>{bot.name}</span>)}
        {participants.length > 6 && <span>另有 {participants.length - 6} 人</span>}
      </div>}
      {!issue && unpickedEveryone && !all && <div className="gc-intent" role="status">手写 @everyone 只作文字，通知全体请在「提及」中选择 everyone</div>}
      {!issue && !unpickedEveryone && !invited && !policy && organize && text.trim() && <div className="gc-intent" role="status">按需邀请成员 · 发送仅讨论</div>}
      {!issue && !invited && !policy && plan && <div className="gc-intent" role="status">
        <strong>{coordinationLabels[plan]}</strong>
        <span>{targets.length} 人参与 · 最多 {targets.length + (targets.length > 1 ? 2 : 1)} 次回复 · 确认前仅讨论</span>
        {participants.map(b => <span key={b.id}><BotAvatar botId={b.id} avatar={b.avatar} name={b.name} size={17}/>{b.name}{b.id === chair && "汇总"}</span>)}
      </div>}
      <AttachmentInput ref={input} value={text} attach={attach} mentions={mentions.names} mentionKinds={mentions.kinds} mentionOffsets={mentions.offsets} disabled={sending}
        botMentions={bots.filter(bot => picks.get(bot.name)?.kind === "bot" && mentions.kinds[bot.name] === "bot").map(({ id, name, avatar }) => ({ id, name, avatar }))}
        dropBot={{ bots: [...mentionable, ...invitations?.guests ?? []], pick: (id, name, insertion) => {
          if (!policy && mentionable.some(bot => bot.id === id)) choose(`bot:${id}`);
          mentions.dropBot?.pick(id, name, insertion);
          mentions.track({ selectionStart: null });
        } }}
        aria-label="团队消息" placeholder="给团队发消息，@ 成员或引用项目、任务，支持粘贴图片" rows={2} onChange={mentions.change} onSelect={selection => { mentions.track(selection); slash.track(selection); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || slash.onKeyDown(event) || mentions.onKeyDown(event)) return;
          if (references.find && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
            event.preventDefault();
            references.find();
            return;
          }
          if (!chatEnterAction(event, enterMode, newline, text.includes("\n"))) return;
          event.preventDefault();
          if (!event.repeat) void submit();
        }} />
      <MentionList mentions={mentions} />
      <SlashMenu slash={slash} />
      <div className="bot-group-composer-tools">
        <ComposerAddMenu attach={attach} fileInputId="bot-group-attach-input" disabled={sending} references={references} attachmentsOnly />
        {!invited && !policy && <button type="button" className="bot-group-reply-trigger" aria-label={`回复对象：${choiceLabel}`} aria-haspopup="menu" aria-expanded={!!menu} disabled={sending}
          onClick={(event) => { mentions.track({ selectionStart: null }); setMenu(menu ? undefined : event.currentTarget); }}>
          {choice !== "auto" && <span>{named.length ? "未点名时" : "回复"}</span>}{selected && <BotAvatar botId={selected.id} name={selected.name} avatar={selected.avatar} size={17} />}<span className="bot-group-recipient">{choiceLabel}</span>{selectedIsOwner && <span className="bot-owner-badge">群主</span>}<IconChevronDown />
        </button>}
        {!invited && !policy && workEnabled && <select className="gc-method" aria-label="本次协作方式" disabled={sending} value={method} onChange={e => setMethod(e.target.value as GroupChoice)}>
          <option value="auto">自动</option><option value="plain">普通消息</option>
          <option value="discuss">讨论</option><option value="collaborate">协作</option><option value="relay">接力</option>
        </select>}
        {!issue && batch && <span className="gp-scope" role="status">分别讨论 · {batch.map(row=>row.project.name).join("、")}</span>}
        {!issue && policy && text.trim() && (continuing || project && project.id!==policy.workspaceId) &&
          <span className="gp-scope" role="status">{continuing ? "继续讨论 · " : ""}{project?.name ?? "通用讨论"}</span>}
        {(attach.uploading || attach.failed) && <span className="composer-hint" role="status">{attach.failed ? "请移除上传失败的图片" : "图片上传中…"}</span>}
        {policy && !attach.uploading && !attach.failed && !batch && !continuing && !invited && (!project || project.id === policy.workspaceId) &&
          <span className="group-keys">{ENTER_MODES[enterMode](NEWLINE_SHORTCUTS[sendChord(newline)], NEWLINE_SHORTCUTS[newline])}</span>}
        <button type="submit" className="btn-primary bot-group-send" aria-label={sendLabel}
          title={sendLabel} disabled={blocked}>
          <IconArrowUp />
        </button>
      </div>
    </div>
    {!policy && menu && <ReplyMenu trigger={menu} members={enabled} ownerId={ownerId} choice={choice} canOrganize={canOrganize} onPick={(value) => { choose(value); requestAnimationFrame(() => input.current?.focus()); }} onClose={() => { setMenu(undefined); menu.focus({ preventScroll: true }); }} />}
    {dialogs}
  </form>;
}
