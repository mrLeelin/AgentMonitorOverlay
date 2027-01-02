import { acceptsBotMessages, type BotGroup, type DirectGroupInvite, type GroupProject, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import type { MentionOption, MentionPick } from "../attach/mentions.js";
import { canDiscuss, EVERYONE, groupAddresses, projectAllows } from "./groupRouting.js";

export function invitationOptions(bots: readonly StudioBot[], groups: readonly BotGroup[], profiles: readonly ModelProfile[], project?: GroupProject) {
  const available = (bot: StudioBot) => canDiscuss(bot, profiles) && (!project || projectAllows(bot, project));
  const guests: MentionOption[] = bots.filter(available).map(bot => ({
    kind: "bot", id: bot.id, name: bot.name, avatar: bot.avatar,
    hint: groups.filter(group => group.memberIds.includes(bot.id)).map(group => group.name).join("、") || "单独邀请",
  }));
  return guests;
}

export function teamOptions(bots: readonly StudioBot[], groups: readonly BotGroup[]): MentionOption[] {
  return groups.map(group => {
    const team = bots.filter(bot => group.memberIds.includes(bot.id));
    return { kind: "team", id: group.id, name: group.name, team, hint: group.memberIds.length + " 人 · 仅本次讨论" };
  });
}

export function groupInvitation(text: string, picks: ReadonlyMap<string, MentionPick>, members: readonly StudioBot[], bots: readonly StudioBot[], groups: readonly BotGroup[],
  profiles: readonly ModelProfile[], project?: GroupProject) {
  const { named: names } = groupAddresses(text, members, picks);
  const teams: DirectGroupInvite["teams"] = [];
  const ids = new Set<string>();
  let external = false;
  let issue = "";
  for (const name of names) {
    const pick = picks.get(name);
    if (pick?.kind === "team") {
      const team = groups.find(group => group.id === pick.id);
      if (!team || "团队·" + team.name !== name || pick.botIds.length !== team.memberIds.length ||
          !team.memberIds.every(id => pick.botIds.includes(id))) {
        issue = "受邀团队成员已变化，请重新选择团队。";
        continue;
      }
      teams.push({ id: team.id, name: team.name, botIds: pick.botIds });
      for (const id of pick.botIds) ids.add(id);
    } else if (name === EVERYONE) {
      for (const bot of members.filter(acceptsBotMessages)) ids.add(bot.id);
    } else if (!pick || pick.kind === "bot") {
      const bot = bots.find(b => b.name === name);
      if (!bot || pick && pick.id !== bot.id) {
        issue = "被提及的机器人已变化，请重新选择。";
        continue;
      }
      // 群外共享须有用户在菜单中选中或拖入的对象。转述里的 @ 名字不会扩大收件范围。
      if (!members.some(member => member.id === bot.id) && !pick?.guest) {
        if (pick) issue = "选中的成员已离开本群，请重新选择收件人。";
        continue;
      }
      ids.add(bot.id);
      if (pick?.guest) external = true;
    }
  }
  if (!teams.length && !external && !issue) return;
  const botIds = [...ids];
  const people = botIds.flatMap(id => bots.find(bot => bot.id === id) ?? []);
  if (!issue) {
    if (botIds.length > 6) issue = "一次讨论最多邀请 6 人，请改为单独提及成员。";
    else if (!botIds.length || people.length !== botIds.length || people.some(bot => !canDiscuss(bot, profiles)))
      issue = "有成员已停用或不支持临时讨论，请重新选择。";
    else if (project && people.some(bot => !projectAllows(bot, project))) issue = "有成员无权访问本次项目，请重新选择。";
  }
  const invite: DirectGroupInvite = { direct: true, teams, botIds };
  return { invite, people, issue };
}
