import type { GroupWorkDraft, GroupWorkSource } from "./bot-group-work.js";
import type { BotGroupPost, GroupPolicy } from "./bots.js";

type Named = { id: string; name: string };
const normalized = (text: string) => text.normalize("NFKC").toLowerCase();

export function groupProjectNames<P extends Named>(text: string, projects: readonly P[]): P[] {
  const input = normalized(text);
  return projects.filter(p => {
    const name = normalized(p.name.trim());
    if (!name) return false;
    let index = input.indexOf(name);
    while (index !== -1) {
      const end = index + name.length;
      const embedded = /^[a-z0-9]/.test(name) && /[a-z0-9_-]/.test(input[index - 1] ?? "") ||
        /[a-z0-9]$/.test(name) && /[a-z0-9_-]/.test(input[end] ?? "");
      if (!embedded && (name.length > 1 || input[end] === ":")) return true;
      index = input.indexOf(name, index + 1);
    }
    return false;
  });
}

export function latestGroupTopic(posts: readonly BotGroupPost[]) {
  return posts.find(p => !p.rootPostId && !p.author && !p.acknowledgement);
}

/** Do not skip past a different project, incomplete round, guest or private source to find an older plan. */
export function completedGroupRound(posts: readonly BotGroupPost[], root: BotGroupPost, workspaceId: string) {
  const c = root.coordination;
  if (root.author || root.rootPostId || root.scope?.workspaceId !== workspaceId || root.scope.invite || root.scope.batch || root.scope.references?.length ||
    root.discussion || c?.stage !== "input" || c.rootId !== root.id || c.stopped || c.issue) return;
  const summary = posts.find(p => p.rootPostId === root.id && p.coordination?.stage === "summary");
  if (!summary?.coordination || summary.coordination.rootId !== root.id || summary.coordination.hostId !== c.hostId ||
    summary.coordination.stopped || summary.coordination.issue) return;
  const result = summary.replies.find(r => r.botId === c.hostId && r.status === "completed" && r.result?.trim());
  if (!result?.result) return;
  return { question: root.text, answer: result.result, source: {postId: summary.id, replyId: result.id} };
}

export function groupTopicHistory(posts: readonly BotGroupPost[], workspaceId: string) {
  const rounds = [];
  for (const root of posts) {
    if (root.rootPostId || root.author || root.acknowledgement) continue;
    const round = completedGroupRound(posts, root, workspaceId);
    if (!round) break;
    rounds.push({...round, rootId:root.id, resolution:root.coordination?.resolution, proposalId:root.coordination?.proposalId});
    if (rounds.length === 3 || root.coordination?.resolution === "assign") break;
  }
  return rounds.reverse();
}

/** Rebuild a clarified follow-up from contiguous personal messages. Do not forward the chair's question. */
export function groupSupplement(posts:readonly BotGroupPost[],post:BotGroupPost) {
  const {supplementStartId,priorId,defaultWorkspaceId}=post.coordination??{};
  const workspaceId=post.scope?.workspaceId;
  const index=posts.indexOf(post);
  if (index<0 || !workspaceId) return;
  let chain=[post];
  if (supplementStartId) {
    const rounds=groupTopicHistory(posts.slice(index+1),workspaceId);
    const start=rounds.findIndex(r=>r.rootId===supplementStartId);
    if (start<0 || rounds.at(-1)?.rootId!==priorId) return;
    const prior=rounds.slice(start).map(r=>posts.find(p=>p.id===r.rootId)!);
    if (prior.some(p=>!p.coordination?.clarification || p.coordination.resolution!=="blocked" || p.coordination.rule!=="direct" ||
        p.coordination.defaultWorkspaceId!==defaultWorkspaceId)) return;
    chain=[...prior,post];
  }
  const attachments=[...new Set(chain.flatMap(p=>p.images?.map(i=>i.id??"")??[]))];
  const text=chain.map(p=>p.text).join("\n\n");
  if (attachments.length>10 || attachments.includes("") || text.length>6000) return;
  return {chain,text,attachments};
}

/** Reconstruct the same contiguous conversation at confirmation, including intervening user constraints. */
export function groupApprovalRounds(posts:readonly BotGroupPost[],root:BotGroupPost,workspaceId:string) {
  const prior = groupTopicHistory(posts.slice(posts.indexOf(root)+1),workspaceId);
  const c = root.coordination;
  if (!prior.length || prior.at(-1)?.rootId !== c?.priorId) return [];
  const index = prior.findIndex(row=>row.rootId === (c?.proposalId ?? c?.priorId));
  if (index < 0 || prior[index]?.resolution && prior[index]?.resolution !== "assign") return [];
  return prior.slice(index);
}

/** No free-text classification here. Rebuild the exact draft from the host's completed decision at preview and dispatch. */
export function groupSendDecision(posts: readonly BotGroupPost[], policy: GroupPolicy, leads: readonly string[]): GroupWorkDraft | undefined {
  const root = latestGroupTopic(posts);
  const c = root?.coordination;
  const workspaceId = root?.scope?.workspaceId;
  if (!root || !workspaceId || !c || c.rule !== policy.mode || policy.mode === "review" || !c.organized ||
    (c.resolution !== "approve" && (c.resolution !== "assign" || policy.mode !== "direct")) ||
    !completedGroupRound(posts, root, workspaceId) || root.text.length > 6000) return;
  if (c.defaultWorkspaceId !== undefined && c.defaultWorkspaceId !== (policy.workspaceId ?? null)) return;
  // A multi-mention is a recipient constraint too. A later "yes" must not silently delegate to a different person.
  const recipients = (post: BotGroupPost) => post.coordination?.directReply || post.targetIds.length > 1 ? post.targetIds : undefined;
  const current = recipients(root);
  let eligible = current ? leads.filter(id=>current.includes(id)) : leads;
  const sources: GroupWorkSource[] = [{postId: root.id}];
  let title = root.text;
  if (c.resolution === "approve") {
    const [plan] = groupApprovalRounds(posts,root,workspaceId);
    if (!plan) return;
    if (plan.resolution === "assign") {
      const original = posts.find(p=>p.id===plan.rootId);
      if (!original) return;
      const requested = recipients(original);
      if (requested) eligible = eligible.filter(id=>requested.includes(id));
    }
    sources.push(plan.source);
    title = plan.question;
  }
  const botId = current && eligible.includes(c.hostId) ? c.hostId : eligible[0];
  if (!botId) return;
  return { autoStart:policy.mode, operationId:root.id, workspaceId, text:root.text, sources,
    target:{action:"lead", botId, title:title.replace(/\s+/gu," ").slice(0,40).trim(), useWorktree:true} };
}
