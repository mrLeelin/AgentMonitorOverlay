import { acceptsBotMessages, groupProjectNames, groupSendDecision, type BotGroupPost, type GroupPostInput, type GroupWorkBoard, type GroupWorkDraft, type ModelProfile } from "@amo-studio/protocol";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import type { StudioBot, GroupPolicy, LibraryProject } from "@amo-studio/protocol";
import { ResourceInput, type ResourceInputHandle } from "../attach/ResourceInput.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { IconArrowUp, IconCheck, IconChevronDown, IconPeople } from "../chat/icons.js";
import { chatEnterAction, useEnterMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import type { HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { canDiscuss, coordinationLabels, EVERYONE, groupReplyRoute, inferCoordination, projectAllows, type GroupChoice, type GroupReplyChoice } from "./groupRouting.js";
import "./groupCoordination.css";

// Never send one project's instructions to another. Only split unambiguous, named lines of the same user message.
function splitProjects(text:string,projects:LibraryProject[]){
  const lines=text.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
  if(lines.length<2||lines.length>6)return;
  const entries:{project:LibraryProject;text:string}[]=[];
  for(const line of lines){
    const pair=/^([^:：]+)[:：]\s*(.+)$/u.exec(line);
    if(!pair)return;
    const selected=projects.filter(p=>p.name.toLowerCase()===pair[1]!.trim().toLowerCase());
    if(selected.length!==1||entries.some(e=>e.project.id===selected[0]!.id)||
       projects.some(p=>p.id!==selected[0]!.id&&pair[2]!.toLowerCase().includes(p.name.toLowerCase())))return;
    entries.push({project:selected[0]!,text:pair[2]!.trim()});
  }
  return entries;
}

type Attempt = { key: string; id: string };
const NO_OPTIONS: readonly never[] = [];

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

export function BotGroupComposer({ ref, link, groupId, members, ownerId, onSend, profiles, workEnabled, policy, projects, posts, startWork, loading, board }: {
  policy?:GroupPolicy; projects:LibraryProject[]; loading:boolean; board?:GroupWorkBoard; posts:BotGroupPost[]|null; startWork(draft:GroupWorkDraft):Promise<void>;
  ref: Ref<BotGroupComposerHandle>; link: HostLink; groupId: string; members: readonly StudioBot[]; ownerId?: string;
  onSend(payload: GroupPostInput): Promise<void>; profiles: readonly ModelProfile[]; workEnabled: boolean;
}) {
  const draftKey = `amo.botGroup.draft.${groupId}`;
  const contextKey = draftKey + ".context";
  const continuationKey = draftKey + ".discussion";
  const attemptKey = `amo.botGroup.send.${groupId}`;
  const [text, setText] = useState(() => readStored(draftKey) ?? "");
  const [draftContext, bindDraft] = useState(() => readStored(contextKey));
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
  const enabled = members.filter((bot) => acceptsBotMessages(bot));
  useEffect(() => {
    setMode("auto");
    setMethod("auto");
    setExplicitAuto(false);
    setMenu(undefined);
  }, [ownerId, groupId, !!policy]);
  const topic = posts?.find(p => !p.rootPostId && !p.author && !p.acknowledgement);
  const ordinaryThread = !policy && !explicitAuto && !topic?.scope && !topic?.coordination && topic?.replies.some(r=>!!r.sessionId);
  const { named, canOrganize, organize, plan, choice, targets, missing } = groupReplyRoute(text, members, { project: !!policy, workEnabled, profiles, ownerId, mode, method, ordinaryThread });
  const selected = enabled.find((bot) => choice === `bot:${bot.id}`);
  const selectedIsOwner = !!selected && selected.id === ownerId;
  const choiceLabel = choice === "auto" ? "自动组织" : choice === "all" ? "所有 Bots" : selected?.name ?? "仅在被提及时";
  const chair = targets.includes(ownerId ?? "") ? ownerId : targets[0];
  const continuing = continuation !== null;
  const names = policy && !continuing && !/^通用讨论\s*[：:]/u.test(text.trim()) ? groupProjectNames(text,projects) : [];
  const batch = names.length > 1 ? splitProjects(text,projects) : undefined;
  const decision = policy && !continuing && !batch && groupSendDecision(text,policy,projects,members,posts ?? []);
  const work = decision && decision.action === "work" ? decision : undefined;
  // Another window may introduce a different topic or change the rule after the user has typed approval.
  const context = JSON.stringify([policy?.mode, policy?.workspaceId, topic?.id]);
  const workspaceId = continuing ? continuation || undefined : decision && decision.action !== "clarify" ? decision.workspaceId : undefined;
  const project=projects.find(p=>p.id===workspaceId);
  const projectIssue = !policy ? (continuing ? "本群已切换为普通群聊，请清空原讨论草稿后重新输入。" : "") : !workEnabled ? "群聊交办已关闭，请在设置中恢复或切换到普通群聊。" : loading ? "正在核对项目…" :
    names.length>1 && !batch ? "识别到多个项目。分开讨论请每行写「项目名：内容」，开工请一次只交办一个项目。" :
    decision && decision.action === "clarify" ? decision.issue : workspaceId&&!project ? "本次项目不可用，请在消息中写明项目名。" : "";
  const participants = plan || policy ? enabled.filter(b => targets.includes(b.id)) : [];
  const scopes = batch ? batch.map(item => item.project) : project ? [project] : [];
  const autoLeads = work && board?.projects.find(p=>p.id===workspaceId)?.autoLeads;
  const lead = work?.nominee ?? autoLeads?.[0];
  const workIssue = !work ? "" : !board || !posts ? "正在核对团队与最新方案…" :
    draftContext!==context ? "本条草稿的讨论或开工规则已变化，请核对并编辑消息后再发。" :
    project?.permission==="read-only" ? "本次只允许查看，不能开工。" :
    !lead || !autoLeads?.includes(lead) ? (work.nominee ? "点名的成员暂时不能带队。去掉点名可由团队自动安排。" : "没有可自动带队的成员，请核对成员权限和渠道。") :
    work.source && board.cards.some(c=>c.sources.some(s=>s.postId===work.source!.postId)) ? "这份方案已经交办，请从原任务继续。" : "";
  const issue = projectIssue || workIssue || (work || !plan && !policy ? "" : missing ? "有被提及的成员已暂停或关闭消息，请检查提及名单。" :
    batch && named.length ? "跨项目点名请分开发送，以免把消息发给其他项目的成员。" :
    !targets.length && !organize ? "请指定至少 1 位可用成员。" : targets.length > 6 ? "一次讨论最多指定 6 位可用成员。" :
    project && participants.some(b => !projectAllows(b, project)) ? "有成员没有本次项目权限，请检查提及名单。" :
    !named.length && scopes.some(p => !enabled.some(b => projectAllows(b, p) && canDiscuss(b, profiles))) ? "没有可在本次项目讨论的成员，请检查成员权限和渠道。" :
    participants.some(b => b.preferences?.allowPeerCollaboration === false || b.preferences?.allowGroupAsk === false) ? "有成员关闭了主动协作或群内提问，请检查成员设置。" :
    participants.some(b => !canDiscuss(b, profiles)) ? "有成员的渠道不支持独立文本讨论，请检查渠道设置。" : "");
  const sendLabel = work ? "发送并开工" : "发送团队消息";
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();

  function draft(next: string) {
    const value = next.slice(0, 20_000);
    setError("");
    if (!value.trim()) {
      setContinuation(null);
      writeStored(continuationKey,null);
    }
    const bound = value ? context : null;
    bindDraft(bound);
    writeStored(contextKey, bound);
    setText(value);
    writeStored(draftKey, value || null);
  }

  function choose(value: GroupReplyChoice) {
    setMode(value);
    setExplicitAuto(value==="auto");
    if (value === "auto") setMethod("auto");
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
      if (!policy) choose(`bot:${bot.id}`);
      if (bot.name.normalize("NFKC").toLowerCase() === EVERYONE) input.current?.focus();
      else insertMention(bot.name);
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
    const content = text.trim();
    if (!content || inFlight.current || issue) return;
    const assign = !!work;
    const targetIds = assign?[]:targets;
    const coordination = !assign && !organize && plan && chair ? { mode: plan, hostId: chair, automatic: method === "auto" } : undefined;
    const scope=policy?{workspaceId}:undefined;
    const key = JSON.stringify([content, [...targetIds].sort(), ...(coordination ? [coordination] : []), ...(!assign && organize ? [organize] : []), ...(policy?[scope,work&&[policy.mode,lead,work.source],batch?.map(b=>b.project.id)]:[])]);
    const saved = readStoredJson(attemptKey) as Partial<Attempt> | null;
    const attempt = saved?.key === key && typeof saved.id === "string" ? { key, id: saved.id } : { key, id: crypto.randomUUID() };
    writeStoredJson(attemptKey, attempt);
    inFlight.current = true;
    setSending(true);
    setError("");
    mentions.track({ selectionStart: null });
    try {
      const payload: GroupPostInput = { id:attempt.id, text:content, targetIds, ...(!assign && organize ? { organize } : { coordination }), scope };
      if(work) {
        if(!lead || !policy || policy.mode==="review")throw new Error("本次不能开工，请核对团队设置。");
        await startWork({ operationId:attempt.id, autoStart:policy.mode, workspaceId:work.workspaceId, text:content,
          sources:[{postId:attempt.id}, ...(work.source?[work.source]:[])],
          target:{action:"lead",botId:lead,title:work.title,useWorktree:true} });
      }
      else if(batch) {
        for(const [index,line] of batch.entries()) await onSend({...payload,id:attempt.id+"-"+index,text:line.text,organize:inferCoordination(line.text)??"discuss",
          scope:{workspaceId:line.project.id,batch:{id:attempt.id,index,count:batch.length}}});
      }
      else await onSend(payload);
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
      {(policy || continuing) && text.trim() && issue && <div className="gp-send-info" role="alert">{issue}</div>}
      {!policy && organize && text.trim() && <div className="gc-intent" role="status">按需邀请成员 · 发送仅讨论</div>}
      {!policy && !organize && plan && <div className="gc-intent" role="status">
        <strong>{method === "auto" ? "自动 · " : ""}{coordinationLabels[plan]}</strong>
        {issue ? <span className="form-error">{issue}</span> : <>
          <span>{targets.length} 人参与 · 最多 {targets.length + (targets.length > 1 ? 2 : 1)} 次回复 · 确认前仅讨论</span>
          {participants.map(b => <span key={b.id}><BotAvatar botId={b.id} avatar={b.avatar} name={b.name} size={17}/>{b.name}{b.id === chair && "汇总"}</span>)}
        </>}
      </div>}
      <ResourceInput ref={input} value={text} resources={NO_OPTIONS} mentions={mentions.names} mentionKinds={mentions.kinds} disabled={sending}
        aria-label="团队消息" placeholder="给团队发消息，输入 @ 可选成员" rows={2} onChange={draft} onSelect={mentions.track}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || mentions.onKeyDown(event)) return;
          if (!chatEnterAction(event, enterMode, newline, text.includes("\n"))) return;
          event.preventDefault();
          void submit();
        }} />
      <MentionList mentions={mentions} />
      <div className="bot-group-composer-tools">
        <button className="bot-icon-button bot-group-at" type="button" aria-label="提及" title="提及成员" disabled={sending} onClick={() => insertMention("")}>@</button>
        {!policy && <button type="button" className="bot-group-reply-trigger" aria-label={`回复对象：${choiceLabel}`} aria-haspopup="menu" aria-expanded={!!menu} disabled={sending}
          onClick={(event) => { mentions.track({ selectionStart: null }); setMenu(menu ? undefined : event.currentTarget); }}>
          {choice !== "auto" && <span>回复</span>}{selected && <BotAvatar botId={selected.id} name={selected.name} avatar={selected.avatar} size={17} />}<span className="bot-group-recipient">{choiceLabel}</span>{selectedIsOwner && <span className="bot-owner-badge">群主</span>}<IconChevronDown />
        </button>}
        {!policy && workEnabled && <select className="gc-method" aria-label="本次协作方式" disabled={sending} value={method} onChange={e => setMethod(e.target.value as GroupChoice)}>
          <option value="auto">自动</option><option value="plain">普通消息</option>
          <option value="discuss">讨论</option><option value="collaborate">协作</option><option value="relay">接力</option>
        </select>}
        {!issue && batch && <span className="gp-scope" role="status">分别讨论 · {batch.map(row=>row.project.name).join("、")}</span>}
        {!issue && policy && text.trim() && (continuing || work || project && project.id!==policy.workspaceId) &&
          <span className="gp-scope" role="status">{continuing ? "继续讨论 · " : ""}{project?.name ?? "通用讨论"}</span>}
        <button type="submit" className="btn-primary bot-group-send" data-work={!!work||undefined} aria-label={sendLabel}
          title={work ? "在独立工作树中开工 · "+(project?.name??"") : sendLabel} disabled={sending || !!issue || !text.trim()}>
          {work && (sending ? "开工中…" : sendLabel)}<IconArrowUp />
        </button>
      </div>
    </div>
    {!policy && menu && <ReplyMenu trigger={menu} members={enabled} ownerId={ownerId} choice={choice} canOrganize={canOrganize} onPick={(value) => { choose(value); requestAnimationFrame(() => input.current?.focus()); }} onClose={() => { setMenu(undefined); menu.focus({ preventScroll: true }); }} />}
  </form>;
}
