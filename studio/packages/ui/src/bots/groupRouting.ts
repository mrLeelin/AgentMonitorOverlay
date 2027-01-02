import { acceptsBotMessages, botMentionNames, supportsIsolatedReply, type GroupCoordinationMode, type GroupPolicy, type GroupProject, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { mentionSpans, type MentionPick } from "../attach/mentions.js";

export const coordinationLabels = { discuss: "讨论", collaborate: "协作", relay: "接力" };
export type GroupChoice = "auto" | "plain" | GroupCoordinationMode;

export type GroupReplyChoice = "auto" | "all" | "mentions" | `bot:${string}`;
export const EVERYONE = "everyone";
type Picks = ReadonlyMap<string, MentionPick>;

/** 展示和引用标签防重名使用整段提及，发送只使用下方收件地址。 */
export function groupMentionNames(text: string, members: readonly StudioBot[]): string[] {
  return botMentionNames(text, [EVERYONE, ...members.map(bot => bot.name)]);
}

// 粘贴替换了原标签时，即使新正文里有同名的 @ 示例，也不能复用之前的收件授权。
export function retainedAddress(before: string, after: string) {
  let left = 0, right = 0;
  const length = Math.min(before.length, after.length);
  while (left < length && before[left] === after[left]) left++;
  while (right < length - left && before[before.length - right - 1] === after[after.length - right - 1]) right++;
  const retained = before.slice(0, left) + "\n" + before.slice(before.length - right);
  return (name: string) => {
    const token = "@" + name;
    // 标签按名称保存在草稿里；删掉同名多处中的一处时，不能把另一个引用当作原来的点选。
    return retained.includes(token) && before.split(token).length === retained.split(token).length;
  };
}

// 保留正文原样。手写地址限消息开头的本群成员，正文中的收件人和全体广播以明确选择的对象为准。
export function groupAddresses(text: string, members: readonly StudioBot[], picks?: Picks) {
  const names = [EVERYONE, ...members.map(bot => bot.name), ...picks?.keys() ?? []];
  const header = botMentionNames(text, names, "address");
  const named = (picks?.size ? botMentionNames(text, names) : header).filter(name => {
    const pick = picks?.get(name);
    if (name === EVERYONE) return pick?.kind === "bot" && pick.id === EVERYONE;
    return pick ? pick.kind === "bot" || pick.kind === "team" : header.includes(name);
  });
  return { named, unpickedEveryone: header.includes(EVERYONE) && !named.includes(EVERYONE) };
}

function recipients(mentioned: readonly string[], members: readonly StudioBot[], choice: GroupReplyChoice, picks?: Picks): string[] {
  const enabled = members.filter((bot) => acceptsBotMessages(bot));
  if (mentioned.includes(EVERYONE)) return enabled.map((bot) => bot.id);
  if (mentioned.length) return enabled.filter(bot => {
    const pick = picks?.get(bot.name);
    return mentioned.includes(bot.name) && (!pick || pick.kind === "bot" && pick.id === bot.id && !pick.guest);
  }).map(bot => bot.id);
  if (choice === "all") return enabled.map((bot) => bot.id);
  return enabled.filter((bot) => choice === `bot:${bot.id}`).map((bot) => bot.id);
}

export function groupReplyTargets(text: string, members: readonly StudioBot[], choice: GroupReplyChoice, picks?: Picks): string[] {
  return recipients(groupAddresses(text, members, picks).named, members, choice, picks);
}

export function canDiscuss(bot: StudioBot, profiles: readonly ModelProfile[]) {
  return acceptsBotMessages(bot) && bot.preferences?.allowPeerCollaboration !== false && bot.preferences?.allowGroupAsk !== false &&
    supportsIsolatedReply(profiles.find(p => p.id === bot.profileId && !p.unavailable && !p.hidden)?.runtime);
}

export function projectAllows(bot: StudioBot, project: GroupProject) {
  return (!project.allowedBotIds?.length || project.allowedBotIds.includes(bot.id)) &&
    (!bot.preferences?.workProjectIds || bot.preferences.workProjectIds.includes(project.id));
}

type ProjectLine = { project: GroupProject; text: string };
type ProjectRoute = { workspaceId?: string; batch?: ProjectLine[]; issue?: string };

function pickedProjects(text: string, picks: ReadonlyMap<string, MentionPick>) {
  if (!picks.size) return [];
  return [...new Set(mentionSpans(text, [...picks.keys()]).flatMap(part => {
    const pick = part.mention ? picks.get(part.text.slice(1)) : undefined;
    return pick?.kind === "project" ? [pick.id] : [];
  }))];
}

// 仅解析群里已有的「项目名：内容」地址格式。正文里提及、对比其他项目，不会切换项目或拆成多条。
export function groupProjectRoute(text: string, projects: readonly GroupProject[], picks: ReadonlyMap<string, MentionPick>,
  options: { policy?: GroupPolicy; continuation?: string | null; previousProject?: string }): ProjectRoute {
  const { policy, continuation, previousProject } = options;
  const refs = pickedProjects(text, picks);
  if (refs.some(id => !projects.some(project => project.id === id))) return { issue: "引用的项目已不可用，请重新选择。" };
  const conflict = { issue: "这条消息引用了其他项目的文件夹，请核对项目引用或分开发送。" };
  if (continuation != null) return refs.some(id => id !== continuation) ? conflict : { workspaceId: continuation || undefined };
  if (policy) {
    const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
    const rows: ProjectLine[] = [];
    let first: GroupProject | undefined;
    for (const [i, line] of lines.entries()) {
      const separator = line.replace("：", ":").indexOf(":");
      if (separator <= 0) continue;
      const header = line.slice(0, separator).trim().toLowerCase();
      if (!i && header === "通用讨论") return refs.length ? conflict : {};
      const hits = projects.filter(p => p.name.trim().toLowerCase() === header);
      if (!hits.length) continue;
      const project = hits.length === 1 ? hits[0] : hits.find(p => refs.length === 1 && refs[0] === p.id);
      if (!project) return { issue: "项目重名，请用 @ 选择具体项目。" };
      if (!i) first = project;
      rows.push({ project, text: line.slice(separator + 1).trim() });
    }
    const count = new Set(rows.map(row => row.project.id)).size;
    if (rows.length === lines.length && count > 1) {
      if (rows.length > 6 || rows.some(row => !row.text) || count !== rows.length)
        return { issue: "分别讨论时请每个项目写一行内容，一次最多 6 个项目。" };
      if (rows.some(row => pickedProjects(row.text, picks).some(id => id !== row.project.id))) return conflict;
      return { batch: rows };
    }
    if (first && count === 1) return refs.some(id => id !== first.id) ? conflict : { workspaceId: first.id };
  }
  if (refs.length > 1) return conflict;
  return { workspaceId: refs[0] ?? previousProject ?? policy?.workspaceId };
}

export function groupReplyRoute(text: string, members: readonly StudioBot[], options: {
  project: boolean; workEnabled: boolean; profiles: readonly ModelProfile[]; ownerId?: string;
  mode?: GroupReplyChoice; method?: GroupChoice; ordinaryThread?: boolean; picks?: Picks;
}) {
  const { project, workEnabled, profiles, ownerId, mode = "auto", method = "auto" } = options;
  const enabled = members.filter(acceptsBotMessages);
  const { named, unpickedEveryone } = groupAddresses(text, members, options.picks);
  const canOrganize = workEnabled && enabled.some(bot => canDiscuss(bot, profiles));
  const plan = !project && workEnabled && method !== "auto" && method !== "plain" ? method : undefined;
  // Keep a follow-up in the ordinary group session that can see its peers. Project groups
  // must never inherit these tool-enabled sessions, even if they previously used ordinary chat.
  const automatic = project || (canOrganize && mode === "auto" && method === "auto" && !named.length && !options.ordinaryThread);
  const organize = automatic ? "discuss" as const : undefined;
  const fallback = enabled.find(bot => bot.id === ownerId) ?? enabled[0];
  const choice: GroupReplyChoice = automatic ? "auto" : mode !== "auto" ? mode : fallback ? `bot:${fallback.id}` : "mentions";
  const targets = recipients(named, members, choice, options.picks);
  // Empty targets in automatic mode delegate selection to Host. Never broaden a failed explicit mention.
  const missing = named.length ? (named.includes(EVERYONE) ? !targets.length : named.length > targets.length)
    : !automatic && mode !== "mentions" && !targets.length;
  return { named, canOrganize, organize, plan, choice, targets, missing, unpickedEveryone };
}
