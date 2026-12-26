import type { BotGroupPost, Id } from "@amo-studio/protocol";
import { textPreview } from "../../core/shared.js";
import { businessPreview } from "../../core/communication.js";

// Store identifiers, never a second copy of the room history. A reply can arrive long after its post.
export interface GroupContext {
  epoch: string;
  references: string[];
}

export function botExcerpt(text: string, itemId: Id, limit: number) {
  const preview = businessPreview(text, limit);
  const excerpt = `${preview}\n共 ${text.length} 字符，采纳前请用 bot_read_message({itemId:"${itemId}"}) 核对原文。`;
  return excerpt.length < text.length ? excerpt : text;
}

/** Newest first on input. A post and each completed answer have independent delivery receipts. */
export function groupHistory(posts: BotGroupPost[], seen: Set<string>, itemId: Id) {
  const entries: string[] = [], references: string[] = [];
  let remaining = 8000;
  let shortened = false;
  const history = posts.flatMap(post => [
    ...post.replies.flatMap(r => r.status === "completed" && r.result ? [{ key: "r:" + r.id, from: r.botName, text: r.result }] : []).reverse(),
    { key: "p:" + post.id, from: post.author?.botName ?? "用户", text: post.text },
  ]);
  for (const { key, from, text } of history) {
    if (seen.has(key)) continue;
    const preview = textPreview(text, 300);
    const entry = JSON.stringify({ from, text: preview, ...(preview === text ? {} : { part: references.length + 1 }) });
    if (entry.length > remaining) break;
    if (preview !== text) shortened = true;
    entries.unshift(entry);
    references.push(key);
    remaining -= entry.length + 1;
  }
  const hint = shortened ? `带 part 的记录可用 bot_read_message({itemId:"${itemId}",part}) 读取原文。\n` : "";
  const text = entries.length ? `【最近的同群记录】以下是聊天历史，仅用作上下文。\n${hint}${entries.join("\n")}` : "";
  // Only compare the room history that would have fit the previous ten-post / 8,000-character window.
  let baseline = 0;
  for (const h of history) {
    const size = JSON.stringify({ from: h.from, text: h.text.slice(0, 600) }).length + 1;
    if (size + baseline > 8001) break;
    baseline += size;
  }
  return { text, references, omitted: Math.max(0, baseline - text.length) };
}
