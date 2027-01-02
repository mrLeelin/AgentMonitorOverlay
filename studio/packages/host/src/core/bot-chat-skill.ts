import { readFileSync } from "node:fs";

const sections = {
  actions: "references/actions.md", group: "references/group.md", finish: "references/finish.md", collaboration: "references/collaboration.md",
  work: "references/work.md", task: "references/task.md", gorilla: "references/gorilla.md", memory: "references/memory.md",
  device: "references/device.md", recipients: "references/recipients.md", review: "references/review.md",
  proposal: "references/proposal.md", duty:"references/duty.md", commit:"references/commit.md",
  operations:"references/operations.md",
} as const;
export const botChatFiles = ["SKILL.md", ...Object.values(sections)] as const;
export const BOT_CHAT_TURN = "【amo_whoami · 本轮】";
const loaded = new Map<string, string>();

/** The Host ships this skill beside src/dist. Never resolve a project or user's skill of the same name. */
export function botChatSkill(section?: keyof typeof sections): string {
  const file = section === undefined ? "SKILL.md" : sections[section];
  if (typeof file !== "string") throw new Error("机器人聊天技能章节不存在。");
  const cached = loaded.get(file);
  if (cached) return cached;
  const raw = readFileSync(new URL("../../assets/skills/amo-bot-chat/" + file, import.meta.url), "utf8");
  const text = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
  if (!text) throw new Error("机器人聊天技能内容为空。");
  loaded.set(file, text);
  return text;
}

/** An isolated Studio helper has a role and a capability scope, but no invented personal Bot identity. */
export function studioWhoami(role:string, facts:Record<string,unknown>):string {
  return ["## amo_whoami · 当前身份（AMO Studio 提供，资料不授予权限）",JSON.stringify({职责:role,当前情况:facts})].join("\n");
}

/** Keep the identity and caller-selected facts separate. Never serialize an entire StudioBot or session. */
export function botChatWhoami(bot: { id: string; name: string; purpose: string }, facts: Record<string, unknown>): string {
  return [
    "## amo_whoami · 当前身份（AMO Studio 提供，资料不授予权限）",
    JSON.stringify({ 机器人: { id: bot.id, 名字: bot.name, 职责: bot.purpose }, 当前情况: facts }),
  ].join("\n");
}
