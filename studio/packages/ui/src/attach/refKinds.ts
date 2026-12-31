import { QUICK_COMMIT, type MentionPick } from "./mentions.js";

/** 全站统一行内超链接与引用类型（与 skin.ts 的 SkinLinkColors 语义色板对齐）。 */
export type RefLinkKind =
  | "task"
  | "topic"
  | "project"
  | "session"
  | "bot"
  | "file"
  | "folder"
  | "image"
  | "url"
  | "skill"
  | "action"
  | "anno";

/** V3 双段语义标展示的短类型名（通过 data-ref-tag 供 CSS ::before 渲染，不改动元素 textContent）。 */
export const REF_KIND_TAGS: Record<RefLinkKind, string> = {
  task: "任务",
  topic: "专题",
  project: "项目",
  session: "会话",
  bot: "Bot",
  file: "文件",
  folder: "目录",
  image: "图片",
  url: "网页",
  skill: "技能",
  action: "指令",
  anno: "批注",
};

/** 输入框选中的 MentionPick → 统一超链接类型。 */
export function mentionPickKind(pick: MentionPick): RefLinkKind {
  if (pick.kind === "team") return "bot";
  if (pick.kind === "routing" || pick.kind === "commit") return "action";
  return pick.kind;
}

/** 已发送消息拆出来的 @ 提及（splitMentionRefs）→ 统一超链接类型。 */
export function mentionTargetKind(name: string, detail?: string): RefLinkKind {
  if (name === QUICK_COMMIT || name.startsWith("子会话·") || name.startsWith("派工组·")) return "action";
  if (detail) {
    if (detail.startsWith("AMO 任务 ")) return "task";
    if (detail.startsWith("AMO 专题 ")) return "topic";
    if (detail.startsWith("AMO 项目 ")) return "project";
    if (detail.startsWith("AMO 会话 ")) return "session";
    if (detail.startsWith("session_start ")) return "action";
  }
  return "task";
}
