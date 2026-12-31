import { acceptsBotMessages, groupSendDecision, latestGroupTopic } from "@amo-studio/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotGroup, BotGroupPost, BotRequest, GroupPostInput, GroupWorkCard, GroupWorkDraft, GroupWorkReceipt, ModelProfile, StudioBot, Task } from "@amo-studio/protocol";
import { mentionSpans } from "../attach/mentions.js";
import { IconOpenWindow, IconPeople, IconReply, IconStop, IconX } from "../chat/icons.js";
import { ListChecks } from "lucide-react";
import { ReplyMenu, type ReplyContextMenu } from "../chat/ReplyMenu.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Markdown } from "../lib/markdown.js";
import { READ_HERE_EVENT } from "../lib/scrollPin.js";
import { GroupCard, GroupFollowUp, GroupWorkDialog, useGroupWork, type GroupSelection } from "./GroupWork.js";
import { showError, showToast } from "../lib/toast.js";
import { BotAvatar, BotGroupAvatar } from "./BotAvatar.js";
import { BotGroupComposer, type BotGroupComposerHandle } from "./BotGroupComposer.js";
import { GroupCoordination } from "./GroupCoordination.js";
import { ResponsibilityHub } from "../task/ResponsibilityHub.js";
import { useDeliveryTimeline } from "../task/DeliveryInbox.js";
import { CopyId } from "../lib/CopyId.js";
import { groupCardStatus } from "./groupCardStatus.js";
import { GroupPolicyPanel, PostTools, useGroupProjects } from "./GroupPolicy.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { BringBack } from "./GroupDiscussion.js";
import { attachmentUrl } from "../lib/attachments.js";
import { BOT_REQUEST_STATUS } from "./BotRequests.js";
import { groupMentionNames } from "./groupRouting.js";
import { groupMembers, useBotGroup, useBots } from "./roster.js";

type OpenChat = (taskId: string, sessionId?: string, botId?:string) => void;
const stillWorking = (reply: BotRequest) => reply.status === "queued" || reply.status === "running" || reply.status === "waiting";
const hours = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

type GroupContext = { link: HostLink; workEnabled: boolean; profiles: readonly ModelProfile[]; tasks: readonly Task[]; onOpen: OpenChat };
export function BotGroupPage({ id, onBack, ...ctx }: GroupContext & { id: string; onBack(): void }) {
  const { link } = ctx;
  const group = useBotGroup(link, id);
  const bots = useBots(link);
  return group
    ? <BotGroupChat key={id} {...ctx} group={group} bots={bots} />
    : <section className="bot-group-unavailable" aria-label="Bot 团队">{group === undefined ? <p>正在读取团队…</p> : <>
      <p>团队已删除或暂不可用。</p><button type="button" className="btn-ghost" onClick={onBack}>返回 Bots</button>
    </>}</section>;
}

function BotGroupChat({ link, workEnabled, group, bots, profiles, tasks, onOpen }: GroupContext & { group: BotGroup; bots: readonly StudioBot[] }) {
  const [overview, setOverview] = useState(() => !window.matchMedia("(max-width: 860px)").matches);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 860px)");
    const collapse = () => { if (narrow.matches) setOverview(false); };
    narrow.addEventListener("change", collapse);
    return () => narrow.removeEventListener("change", collapse);
  }, []);
  const [editing, setEditing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const composer = useRef<BotGroupComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const replySessions = useRef(new Set<string>());
  const members = groupMembers(group, bots);
  const owner = group.ownerId ? members.find((member) => member.id === group.ownerId) : undefined;
  const [ownerBusy, setOwnerBusy] = useState(false);
  async function setGroupOwner(nextOwnerId: string | null) {
    if (ownerBusy) return;
    setOwnerBusy(true);
    try {
      await call(link, "PATCH /api/bot-groups/:id", { id: group.id }, { ownerId: nextOwnerId });
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setOwnerBusy(false);
    }
  }
  const [selection, select] = useState<GroupSelection>();
  const [follow, setFollow] = useState<GroupWorkCard>();
  useEffect(() => { if (!workEnabled) { select(undefined); setFollow(undefined); } }, [workEnabled]);
  const loaded=useGroupProjects(link,!!group.policy || workEnabled && overview);
  const projects=loaded??[];
  const work = useGroupWork(link, group.id, !!group.policy && workEnabled);
  const cards = work.board?.cards ?? [];
  const deliveries = useDeliveryTimeline({ link, kind: "group", id: group.id, tasks, profiles, onOpen, historyError: loadError });
  const closeWork = () => { select(undefined); setFollow(undefined); };
  const onSent = (receipt: GroupWorkReceipt) => {
    closeWork();
    work.reload();
    const message = receipt.state === "failed" || receipt.state === "unknown" ? "请回原卡核对送达情况" :
      receipt.state === "delivered" ? (receipt.action === "execute" ? "已送达负责成员" : "已送达主控") :
      receipt.action === "append" ? "追加要求已排队" : receipt.action === "execute" ? "已建独立任务，正在安排启动" : "已建主控任务，正在安排启动";
    showToast({ text: message });
  };
  const common = { link, groupId: group.id, bots: members, onSent, onClose: closeWork, policy:group.policy, permissions:projects };
  const startFollowUp = (task: GroupWorkCard) => {
    if (window.matchMedia("(max-width: 860px)").matches) setOverview(false);
    setFollow(task);
  };
  const cardView = (card: GroupWorkCard) => <GroupCard link={link} onReload={work.reload} key={card.taskId} card={card} bots={bots} composing={!!follow} onOpen={onOpen} onAppend={workEnabled ? startFollowUp : undefined}/>;
  const presented = new Set(deliveries.cards.map(row => row.id));
  const original = (card: GroupWorkCard) => {
    const { work, receipt, steps } = card;
    // Only collapse an original commission with its own visible report. Keep pending operations and child work in view.
    if (!work.evidence || !presented.has(work.evidence.id) || work.decision || work.live || receipt.state !== "delivered" ||
        !["accepted", "done", "review"].includes(work.activity) || steps?.some(s => s.live || !["accepted", "done"].includes(s.activity))) return cardView(card);
    return <details key={work.evidence.id} className="gw-original" data-testid="group-original-commission">
      <summary>原委托 · {card.title}</summary>
      {cardView(card)}
    </details>;
  };
  const [posts, setPosts, reload] = useLiveResource<BotGroupPost[] | null>({
    initial: null,
    load: async () => {
      const rows = await call(link, "GET /api/bot-groups/:id/posts", { id: group.id });
      setLoadError("");
      return rows;
    },
    onError: (error) => setLoadError(error instanceof Error ? error.message : String(error)),
    reloadDelay: 80,
    reloadOn: (event) => event.type === "bot-group-posts.changed" ? event.groupId === group.id
      : event.type === "session.upserted" && replySessions.current.has(event.session.id),
  }, [link, group.id]);
  const replies = posts?.flatMap((post) => post.replies) ?? [];
  replySessions.current = new Set(replies.flatMap((reply) => reply.sessionId ? [reply.sessionId] : []));
  const dispatching = !!posts?.some((post) => post.dispatchComplete === false);
  const hasPending = dispatching || replies.some(stillWorking);
  const activeTasks = cards.filter(card => groupCardStatus(card).activity === "running").length;
  // Older stopped replies stay in the transcript. They must not keep the whole group in an error state.
  const latest = posts?.[0]?.replies;
  const replyState = loadError ? "读取失败" : !posts ? "读取中" :
    replies.some(r => r.status === "waiting") ? "等待你的回复" : replies.some(r => r.status === "running") ? "回复中" :
    dispatching ? "正在分派" : hasPending ? "排队中" : activeTasks ? activeTasks + " 项执行中" :
    latest?.some(r => r.status === "failed") ? "回复失败" : latest?.some(r => r.status === "stopped") ? "回复已停止" : "空闲";
  // Delivery cards are private UI, never group posts or input to the next round of discussion.
  const timeline = [
    ...[...(posts ?? [])].reverse().map(post => ({ at: post.createdAt, post })),
    ...deliveries.cards,
  ].sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  useEffect(() => {
    if (!hasPending) return;
    const interval = setInterval(reload, 1400);
    return () => clearInterval(interval);
  }, [hasPending, reload]);

  useLayoutEffect(() => {
    const area = scroller.current;
    if (area && stickToBottom.current) area.scrollTop = area.scrollHeight;
  }, [posts, overview, work.board, deliveries.cards]);

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    // A narrower window reflows expanded opinions even if the list of messages hasn't changed.
    const observer = new ResizeObserver(()=>{
      if (stickToBottom.current) area.scrollTop = area.scrollHeight;
    });
    observer.observe(area);
    const stay = () => { stickToBottom.current = false; };
    area.addEventListener(READ_HERE_EVENT, stay);
    return () => {
      area.removeEventListener(READ_HERE_EVENT, stay);
      observer.disconnect();
    };
  }, []);

  async function send(payload: GroupPostInput) {
    const post = await call(link, "POST /api/bot-groups/:id/posts", { id: group.id }, payload);
    stickToBottom.current = true;
    setPosts((current) => current?.some((item) => item.id === post.id) ? current : [post, ...(current ?? [])]);
    reload();
  }

  const [starting,setStarting] = useState(false);
  const topic = latestGroupTopic(posts ?? []);
  const targetProject = work.board?.projects.find(p=>p.id===topic?.scope?.workspaceId);
  const pending = group.policy && posts && targetProject && groupSendDecision(posts,group.policy,targetProject.autoLeads ?? []);
  async function startWork(draft:GroupWorkDraft){
    setStarting(true);
    try {
      const preview=await call(link,"POST /api/bot-groups/:id/work/preview",{id:group.id},draft);
      onSent(preview.receipt??await call(link,"POST /api/bot-groups/:id/work/dispatch",{id:group.id},{...draft,revision:preview.revision}));
      stickToBottom.current=true;
      reload();
    } catch(error) { showError(error instanceof Error ? error.message : String(error)); }
    finally { setStarting(false); }
  }
  const postTools={link,group,projects,bots,profiles,enabled:workEnabled,send,reload};

  return <section className="bot-group-page" aria-label="Bot 团队">
    <div className="bot-group-layout">
      <div className="bot-group-conversation">
        <header className="thread-head thread-head-islands bot-group-header" data-testid="group-thread-head">
          <div className="thread-island thread-island-left">
            <BotGroupAvatar members={members} size={20}/>
            <h2 title={group.name}>{group.name}</h2>
            <span className="bot-group-size">{members.length} 位成员</span>
            {owner && <span className="bot-group-owner">群主 <BotAvatar botId={owner.id} name={owner.name} avatar={owner.avatar} size={16}/><span title={owner.name}>{owner.name}</span></span>}
            <CopyId id={group.id} label="团队" className="thread-id" />
          </div>
          <div className="thread-island thread-island-right">
            <span className="capsule-session-state bot-group-active" role="status" data-active={hasPending || !!activeTasks}
              data-waiting={replyState === "等待你的回复"} data-error={replyState.endsWith("失败")}>{replyState}</span>
            <ResponsibilityHub link={link} tasks={tasks} profiles={profiles} kind="group" id={group.id} onOpen={onOpen} deliveries={deliveries.rows} deliveryInbox={deliveries.available} groupFollowUp={rootId => {
              const card = cards.find(c => c.taskId === rootId);
              if (workEnabled && !follow && card && !card.blocked) return () => startFollowUp(card);
            }}/>
            {deliveries.inbox}
            <span className="head-sep" aria-hidden="true"/>
            <button type="button" className="bar-btn labeled bot-group-overview-button" aria-label="团队信息" title="团队信息" aria-pressed={overview}
              onClick={() => setOverview(!overview)}><IconPeople /><span className="bar-label">团队信息</span></button>
          </div>
        </header>
        <div className="bot-group-scroll" ref={scroller} onScroll={(event) => {
          const area = event.currentTarget;
          stickToBottom.current = area.scrollHeight - area.clientHeight - area.scrollTop < 64;
        }}>
          {loadError && <div className="bot-group-load form-error" role="alert">{loadError} <button className="btn-ghost small" type="button" onClick={reload}>重新读取</button></div>}
          {work.error && <div className="bot-group-load form-error" role="alert">任务状态不可用。<button type="button" className="link-btn" onClick={work.reload}>重试</button></div>}
          {!posts && !loadError && <p className="bot-group-load">正在读取团队消息…</p>}
          {posts?.length === 0 && !timeline.length && <div className="bot-group-empty">
            <BotGroupAvatar members={members} size={42} />
            <h3>{group.name}</h3>
            <p>直接发消息即可。用 <kbd>@</kbd> 指定成员，或用 <kbd>@everyone</kbd> 提及全体。</p>
          </div>}
          {posts && timeline.length > 0 && <div className="bot-group-timeline" aria-label="团队聊天记录">
            {timeline.map((entry) => {
              if ("content" in entry) return <div key={"delivery:" + entry.id} className="bot-group-delivery">{entry.content}</div>;
              const { post } = entry;
              if (post.coordination) {
                const rootId = post.coordination.rootId;
                const stages = posts.filter(p => p.coordination?.rootId === rootId).reverse();
                if (post !== stages[0]) return null;
                const root = stages.find(p => p.id === rootId);
                const summary = stages.find(p => p.coordination?.stage === "summary");
                const linked = cards.filter(card => card.sources.some(s => s.postId === summary?.id || s.postId === rootId));
                const resolution = root?.coordination?.resolution;
                const assignment = resolution === "assign" || resolution === "approve";
                return <article key={rootId} id={"gp-"+rootId} className="bot-group-message" data-testid="bot-group-post">
                  {root && <div className="bot-group-user"><div className="bot-group-bubble">{root.text}</div>
                    <time dateTime={root.createdAt}>{hours.format(new Date(root.createdAt))}</time></div>}
                  {!(assignment && linked.length) && <GroupCoordination link={link} groupId={group.id} root={root ?? post} members={root?.scope?.invite?bots:members} stages={stages} reload={reload}
                    projectTools={root?.scope && !resolution ? {...postTools,root,original:posts.find(p=>p.id===root.scope?.invite?.postId)} : undefined}
                    onAdopt={root && !root.scope?.invite && !linked.length && workEnabled && !follow ? select : undefined}
                    onContinue={root && !root.scope?.invite && workEnabled && !follow ? (text, ids) => composer.current?.continueDiscussion(text, ids,root.scope?.workspaceId) : undefined}/>}
                  {assignment && root === topic && !root?.coordination?.stopped && workEnabled && !linked.length && summary?.replies.some(r=>r.status==="completed") &&
                    (pending ? <button className="btn-primary small" type="button" disabled={starting} onClick={()=>void startWork(pending)}>
                      {starting ? "正在开工…" : "确认开工 · " + targetProject?.name}</button> :
                      <span role="status">未开工，请核对带队成员权限、项目和开工规则。</span>)}
                  {linked.filter(c => [rootId,summary?.id].includes(c.sources.find(s => posts.some(p => p.id === s.postId))?.postId)).map(original)}
                </article>;
              }
              const mentions = groupMentionNames(post.text, members);
              const byBot = new Map(post.replies.map((reply) => [reply.botId, reply]));
              const author = post.author;
              const linked = cards.filter(card => card.sources.some(s => s.postId === post.id));
              const nominated = !author && /带队|牵头|统筹/.test(post.text) && post.targetIds.length === 1 && mentions.length === 1 &&
                mentions[0] !== "everyone" ? post.targetIds[0] : undefined;
              const targetName = post.targetIds.map((id) => byBot.get(id)?.botName ?? bots.find((bot) => bot.id === id)?.name)
                .filter(Boolean).join("、");
              const alreadyShown = post.kind === "mention" && posts.some((entry) => entry.id === post.mentionFromPostId);
              return <article key={post.id} id={"gp-"+post.id} className="bot-group-message" data-testid="bot-group-post">
                <div className={author ? "bot-group-user bot-group-forward" : "bot-group-user"}>
                  {author && <span className="bot-group-forward-label"><BotAvatar botId={author.botId} name={author.botName} avatar={bots.find((bot) => bot.id === author.botId)?.avatar} size={18} />
                    {post.kind === "mention" ? `${author.botName} 提及 ${targetName || "群成员"}`
                      : targetName ? `${author.botName} 向 ${targetName} ${post.kind === "handoff" ? "交接" : "提问"}`
                      : `${author.botName} 发出${post.kind === "handoff" ? "交接" : "提问"}`}</span>}
                  {!alreadyShown && <div className="bot-group-bubble">{mentionSpans(post.text, mentions).map((span, i) => span.mention ? <mark key={i}>{span.text}</mark> : span.text)}</div>}
                  {post.discussion?.image && <img className="gw-image" src={attachmentUrl(link,post.discussion.image)} alt="已分享的讨论快照"/>}
                  <time dateTime={post.createdAt} title={new Date(post.createdAt).toLocaleString()}>{hours.format(new Date(post.createdAt))}</time>
                  {workEnabled && !post.acknowledgement && !post.discussion && !follow && !author && !linked.some(c => c.sources.some(s => s.postId === post.id && !s.replyId)) &&
                    (!!post.scope || /带队|开工|开.{0,2}主控|就做|交办/.test(post.text)) && !/暂不|不开工|先别|先不|只讨论|不要/.test(post.text) &&
                    <button type="button" className="link-btn gw-adopt" onClick={() => select({ postId: post.id, text: post.text, nominated })}>从这条消息交办</button>}
                </div>
                {post.scope && !post.acknowledgement && <PostTools {...postTools} root={post}/>}
                {post.targetIds.map((id) => {
                  const reply = byBot.get(id);
                  const bot = bots.find((entry) => entry.id === id);
                  if (!reply) return <div className="bot-group-reply-hold" key={id}><BotAvatar botId={id} name={bot?.name ?? "Bot"} avatar={bot?.avatar} size={24} />
                    <strong>{bot?.name ?? "Bot"}</strong><span>{post.dispatchComplete === false ? "正在分派" : "未分派"}</span></div>;
                  return <div key={id}><GroupReply reply={reply} bot={bot} onOpen={onOpen}
                    onWork={workEnabled && !post.discussion && !follow && reply.status === "completed" && reply.result?.trim() && members.some(b => b.id === id) && !linked.some(c => c.sources.some(s => s.replyId === reply.id))
                      ? () => select({ postId: post.id, replyId: reply.id, botId: id, botName: reply.botName, text: reply.result!, nominated }) : undefined}
                    onReply={!follow && bot && acceptsBotMessages(bot) && group.memberIds.includes(id) ? () => composer.current?.replyTo(bot) : undefined}
                    onStop={async () => {
                      await call(link, "POST /api/bot-groups/:id/posts/:postId/replies/:botId/stop", { id: group.id, postId: post.id, botId: id });
                      reload();
                    }} />
                    {workEnabled && post.discussion && reply.status === "completed" && reply.result &&
                      <BringBack link={link} groupId={group.id} post={post} reply={reply} open={onOpen}/>}
                  </div>;
                })}
                {linked.filter(c => c.sources.find(s => posts.some(p => p.id === s.postId))?.postId === post.id).map(original)}
              </article>;
            })}
          </div>}
        </div>
        {follow ? <GroupFollowUp key={follow.taskId} {...common} card={follow} current={cards.find(c => c.taskId === follow.taskId)}/> :
          <BotGroupComposer ref={composer} link={link} groupId={group.id} members={members} ownerId={owner?.id} onSend={send} profiles={profiles} workEnabled={workEnabled}
            projects={projects} loading={!loaded} policy={group.policy} posts={posts}/>}
      </div>
      {overview && <aside className="bot-group-overview" aria-label="团队信息">
        <header className="bot-overview-head">
          <h3>团队信息</h3>
          <button className="bot-icon-button" type="button" aria-label="关闭团队信息" onClick={() => setOverview(false)}><IconX /></button>
        </header>
        <div className="bot-overview-body">
          {!!cards.length && <dl className="bot-group-stats" aria-label="群内工作概况">
            <div><dt>关联任务</dt><dd>{cards.length}</dd></div>
            <div><dt>待验收</dt><dd data-attention={deliveries.pendingCount > 0}>{deliveries.pendingCount}</dd></div>
            <div><dt>已验收</dt><dd>{deliveries.acceptedCount}</dd></div>
          </dl>}
          <GroupPolicyPanel {...{link,group,projects}} loading={!loaded} enabled={workEnabled}/>
          <section className="bot-overview-section" aria-label="团队成员">
            <div className="bot-overview-section-head">
              <h3>团队成员<span className="bot-overview-count">{members.length}</span></h3>
              <button type="button" className="link-btn bot-overview-manage" onClick={() => setEditing(true)}>管理成员</button>
            </div>
            <ul>{members.map((member) => {
              const isOwner = owner?.id === member.id;
              const disabledStatus = !member.enabled ? "已暂停" : !acceptsBotMessages(member) ? "消息已关闭" : "";
              const subText = disabledStatus || member.purpose || "";
              return <li key={member.id} className={disabledStatus ? "is-muted" : undefined}>
                <BotAvatar botId={member.id} name={member.name} avatar={member.avatar} size={28} />
                <span className="bot-group-member-copy">
                  <span className="bot-group-member-name">
                    <strong>{member.name}</strong>
                    {isOwner && <span className="bot-owner-badge">群主</span>}
                  </span>
                  {subText && <small className={disabledStatus ? "is-status" : undefined} title={subText}>{subText}</small>}
                </span>
                {!isOwner && <button type="button" className="bot-owner-btn bot-owner-hover" disabled={ownerBusy} title={`将「${member.name}」设为群主`} onClick={() => void setGroupOwner(member.id)}>设为群主</button>}
              </li>;
            })}</ul>
            {!members.length && <p className="bot-overview-empty">团队还没有成员。</p>}
          </section>
          {cards.length > 0 && <section className="gw-related bot-overview-section" aria-label="关联任务">
            <div className="bot-overview-section-head">
              <h3>关联任务<span className="bot-overview-count">{cards.length}</span></h3>
            </div>
            <div className="gw-related-list">{cards.map(cardView)}</div>
          </section>}
        </div>
      </aside>}
    </div>
    {selection && <GroupWorkDialog {...common} ownerId={owner?.id} source={selection} posts={posts ?? []} profiles={profiles}/>}
    {editing && <BotGroupDialog link={link} bots={bots} group={group} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
  </section>;
}

function GroupReply({ reply, bot, onOpen, onReply, onWork, onStop }: { reply: BotRequest; bot?: StudioBot; onOpen: OpenChat; onReply?: () => void; onWork?: () => void; onStop(): Promise<void> }) {
  const [stopping, setStopping] = useState(false);
  const replyMenu = useRef<ReplyContextMenu>(null);
  const name = reply.botName;
  const pending = stillWorking(reply);
  async function stop() {
    if (stopping) return;
    setStopping(true);
    try { await onStop(); }
    catch (error) { showError(error instanceof Error ? error.message : String(error)); }
    finally { setStopping(false); }
  }
  return <section className="bot-group-reply" data-testid="bot-request" data-status={reply.status} aria-label={`${name}的回复`}>
    <header>
      <BotAvatar botId={reply.botId} name={name} avatar={bot?.avatar} size={24} /><strong>{name}</strong>
      <span className="bot-group-reply-status"><i aria-hidden="true" />{stopping ? "正在停止" : BOT_REQUEST_STATUS[reply.status]}</span>
      <div className="bot-group-reply-actions">
        {pending && <button type="button" className="bot-icon-button" aria-label={`停止 ${name} 的回复`} title="停止此回复" disabled={stopping} onClick={() => void stop()}><IconStop /></button>}
        {onReply && <button type="button" className="bot-icon-button" aria-label={`回复 ${name}`} title={`回复 ${name}`} onClick={onReply}><IconReply /></button>}
        {reply.taskId && reply.sessionId && <button type="button" className="bot-icon-button" aria-label={`打开 ${name} 的会话`} title="打开 Bot 会话" onClick={() => onOpen(reply.taskId!, reply.sessionId!)}><IconOpenWindow /></button>}
        {onWork && reply.result && <ReplyMenu contextMenu={replyMenu} className="bot-icon-button" text={reply.result} alignEnd
          secondary={onReply && { label: "回复", icon: <IconReply/>, run: onReply }}
          action={{ label: "按这个方案开工", icon: <ListChecks size={15}/>, run: onWork }}/>}
      </div>
    </header>
    {reply.result && <div className="bot-group-reply-body" onContextMenu={event => replyMenu.current?.(event)}><Markdown source={reply.result} /></div>}
  </section>;
}
