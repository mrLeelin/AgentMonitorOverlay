import type { GroupWorkDraft, GroupWorkSource } from "./bot-group-work.js";
import type { BotGroupPost, GroupPolicy } from "./bots.js";

export function latestGroupTopic(posts: readonly BotGroupPost[]) {
  return posts.find(p => !p.rootPostId && !p.author && !p.acknowledgement);
}

/** Do not skip past a different project, incomplete round, guest or private source to find an older plan. */
export function completedGroupRound(posts: readonly BotGroupPost[], root: BotGroupPost, workspaceId: string|undefined) {
  const c = root.coordination;
  if (root.author || root.rootPostId || root.scope?.workspaceId !== workspaceId || root.scope?.invite || root.scope?.batch || root.scope?.references?.length ||
    root.discussion || c?.stage !== "input" || c.rootId !== root.id || c.stopped || c.issue) return;
  const summary = posts.find(p => p.rootPostId === root.id && p.coordination?.stage === "summary");
  if (!summary?.coordination || summary.coordination.rootId !== root.id || summary.coordination.hostId !== c.hostId ||
    summary.coordination.stopped || summary.coordination.issue) return;
  const result = summary.replies.find(r => r.botId === c.hostId && r.status === "completed" && r.result?.trim());
  if (!result?.result) return;
  return { question: root.text, answer: result.result, source: {postId: summary.id, replyId: result.id} };
}

export function groupTopicHistory(posts: readonly BotGroupPost[], workspaceId: string|undefined, device?: true, limit=12) {
  const rounds = [];
  for (const root of posts) {
    if (root.rootPostId || root.author || root.acknowledgement) continue;
    if (root.coordination?.device !== device) break;
    const round = completedGroupRound(posts, root, workspaceId);
    if (!round) break;
    rounds.push({...round, rootId:root.id, resolution:root.coordination?.resolution, proposalId:root.coordination?.proposalId??root.coordination?.supplementStartId,
      jobId:root.coordination?.progressRootId,contextIds:root.coordination?.contextIds,
      withdrawnJob:root.coordination?.resolution==="withdrawn" ? root.coordination.progressRootId : undefined});
    if (rounds.length >= limit) break;
  }
  return rounds.reverse();
}

/** The native runtimes scan even Markdown quotes for skill mentions. Only user input can select a skill. */
export function quoteBotReference(text:string) {
  return text.replaceAll("@","＠").replaceAll("[[amo:","［[amo:").replaceAll("【","〔").replaceAll("$","＄").replace(/^/gmu,"> ");
}

export function groupRecipients(post: Pick<BotGroupPost,"coordination"|"targetIds">) {
  const targets=post.coordination?.requestedIds ?? (post.coordination?.directReply || post.targetIds.length>1 ? post.targetIds : []);
  return targets.length ? targets : undefined;
}

/** The chair selects related rounds. Always check receipts and withdrawals across the whole interval, even the omitted turns. */
export function groupExchange(rounds:ReturnType<typeof groupTopicHistory>,startId:string,contextIds?:readonly string[],jobId?:string) {
  const start=rounds.findIndex(r=>r.rootId===startId);
  if (start<0) return {issue:"missing"} as const;
  const span=rounds.slice(start);
  const ids=contextIds && new Set([startId,...contextIds]);
  if (ids && [...ids].some(id=>!span.some(r=>r.rootId===id))) return {issue:"missing"} as const;
  const same=(id?:string)=>!!id && (id===startId || ids?.has(id));
  if (span.some(r=>r.resolution==="withdrawn" &&
      (r.withdrawnJob ? r.withdrawnJob===jobId : !r.proposalId || same(r.proposalId)))) return {issue:"withdrawn"} as const;
  const elsewhere=new Set<string>();
  for (const r of span) {
    const receipt=r.resolution==="dispatch" || r.resolution==="append" || r.resolution==="revision" || r.resolution==="operation";
    const own=jobId && (r.jobId===jobId || r.rootId===jobId);
    if (receipt && !own && (same(r.rootId) || same(r.proposalId) || r.contextIds?.includes(startId))) return {issue:"sent"} as const;
    if (!own && (receipt || r.resolution==="progress" || r.resolution==="recognize" || r.resolution==="withdrawn")) {
      elsewhere.add(r.rootId);
      if (r.proposalId) elsewhere.add(r.proposalId);
      for (const id of r.contextIds??[]) elsewhere.add(id);
    }
  }
  if (elsewhere.has(startId) || ids && [...ids].some(id=>elsewhere.has(id))) return {issue:"missing"} as const;
  const selected=span.filter(r=>(!ids || ids.has(r.rootId)) && !elsewhere.has(r.rootId) && !(r.proposalId && elsewhere.has(r.proposalId)));
  return selected[0]?.rootId===startId ? {selected} as const : {issue:"missing"} as const;
}

/** Rebuild only the selected exchange and keep the inferred brief separate from the person's own words. */
export function groupSupplement(posts:readonly BotGroupPost[],post:BotGroupPost) {
  const {supplementStartId,priorId,defaultWorkspaceId}=post.coordination??{};
  const workspaceId=post.scope?.workspaceId;
  const index=posts.indexOf(post);
  if (index<0 || !workspaceId) return;
  let chain=[post];
  let reference:string|undefined;
  if (supplementStartId) {
    const rounds=groupTopicHistory(posts.slice(index+1),workspaceId,post.coordination?.device);
    const start=rounds.findIndex(r=>r.rootId===supplementStartId);
    if (start<0 || rounds.at(-1)?.rootId!==priorId) return;
    const {selected}=groupExchange(rounds,supplementStartId,post.coordination?.contextIds,post.coordination?.progressRootId);
    if (!selected) return;
    const prior=selected.map(r=>posts.find(p=>p.id===r.rootId)!);
    // A recipient needs to know which question the person answered. Never quote private work or a project lookup here.
    reference=selected.filter(r=>!r.resolution || r.resolution==="blocked").map(r=>r.answer).join("\n\n");
    if (prior.some(p=>!p.coordination || p.coordination.rule!==post.coordination?.rule ||
        p.coordination.defaultWorkspaceId!==defaultWorkspaceId)) return;
    chain=[...prior,post];
  }
  const attachments=[...new Set(chain.flatMap(p=>p.images?.map(i=>i.id??"")??[]))];
  const request=post.coordination?.request || reference;
  const text=[...chain.map(p=>p.text),...(request ? ["【讨论参考，不能扩大本人授权】\n"+quoteBotReference(request)] : [])].join("\n\n");
  if (attachments.length>10 || attachments.includes("") || text.length>6000) return;
  return {chain,text,attachments};
}

/** Reconstruct the same conversation at confirmation, including the selected user constraints. */
export function groupApprovalRounds(posts:readonly BotGroupPost[],root:BotGroupPost,workspaceId:string) {
  const prior = groupTopicHistory(posts.slice(posts.indexOf(root)+1),workspaceId,root.coordination?.device);
  const c = root.coordination;
  if (!prior.length || prior.at(-1)?.rootId !== c?.priorId) return [];
  const source=c?.proposalId ?? c?.priorId;
  return source ? groupExchange(prior,source,c?.contextIds).selected??[] : [];
}

/** No free-text classification here. Rebuild the exact draft from the host's completed decision at preview and dispatch. */
export function groupSendDecision(posts: readonly BotGroupPost[], policy: GroupPolicy, leads: readonly string[], device?: true): GroupWorkDraft | undefined {
  const root = latestGroupTopic(posts);
  const c = root?.coordination;
  const workspaceId = root?.scope?.workspaceId;
  if (!root || !workspaceId || !c || c.device !== device || c.rule !== policy.mode || policy.mode === "review" || !c.organized ||
    (c.resolution !== "approve" && (c.resolution !== "assign" || policy.mode !== "direct")) ||
    !completedGroupRound(posts, root, workspaceId) || root.text.length > 6000) return;
  if (c.defaultWorkspaceId !== undefined && c.defaultWorkspaceId !== (policy.workspaceId ?? null)) return;
  // A multi-mention is a recipient constraint too. A later "yes" must not silently delegate to a different person.
  const selection=c.proposedWork;
  const recipients = (post: BotGroupPost) => {
    const requested=groupRecipients(post);
    if (requested?.length===1 && requested[0]===selection?.delegatingChair) return;
    return requested;
  };
  const current = recipients(root);
  let eligible = current ? leads.filter(id=>current.includes(id)) : leads;
  const sources: GroupWorkSource[] = [{postId: root.id}];
  let title = root.text;
  if (c.resolution === "approve") {
    const chain = groupApprovalRounds(posts,root,workspaceId);
    const [plan] = chain;
    if (!plan) return;
    for (const row of chain) {
      const original = posts.find(p=>p.id===row.rootId);
      if (!original) return;
      const requested = recipients(original);
      if (requested) eligible = eligible.filter(id=>requested.includes(id));
    }
    sources.push(plan.source);
    title = plan.question;
  }
  // Legacy confirmations did not record a proposed member. Preserve their existing lead picker only for those records.
  const botId=selection?.botId??(current && eligible.includes(c.hostId) ? c.hostId : eligible[0]);
  if (!botId || !eligible.includes(botId)) return;
  title=selection?.title??title.replace(/\s+/gu," ").slice(0,40).trim();
  return {autoStart:policy.mode,operationId:root.id,workspaceId,text:root.text,sources,
    target:selection?.kind==="execute" ? {action:"execute",botId,title} : {action:"lead",botId,title,useWorktree:true}};
}
