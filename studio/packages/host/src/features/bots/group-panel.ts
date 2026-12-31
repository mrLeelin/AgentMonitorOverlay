import { completedGroupRound, type BotGroupPost, type StudioBot } from "@amo-studio/protocol";
import { z } from "zod";
import type { GroupPanel } from "./group-intent.js";

/** The roster is a snapshot, not permission. The coordinator rechecks the selected members before sharing anything. */
export function panelMembers(panel:GroupPanel, roster:StudioBot[], addressed:string[], owner:string|undefined, previous:string[]) {
  const chair = roster[panel.chair - 1];
  const speakers = panel.speakers === "previous" ? previous.map(id=>roster.find(b=>b.id===id)) : panel.speakers.map(n=>roster[n-1]);
  if (!chair || !speakers.length || speakers.length > 5 || !speakers.every(b=>b!==undefined)) return;
  const people = [chair,...speakers];
  const ids = new Set(people.map(b=>b.id));
  if (ids.size !== people.length || addressed.some(id=>!ids.has(id))) return;
  if (addressed.length) {
    // A chair can be asked to organize alone. A list of speakers cannot be widened to unrelated specialists.
    if (!addressed.includes(chair.id) && chair.id!==owner) return;
    if (!(addressed.length===1 && addressed[0]===chair.id) && speakers.some(b=>!addressed.includes(b.id))) return;
  }
  return people;
}

/** Look up an older public observation independently of the three-turn assignment window. Never include invites, other projects or private sources. */
export function directoryRecord(posts:BotGroupPost[], workspaceId:string) {
  for (const root of posts) {
    if (root.rootPostId || root.author || root.acknowledgement) continue;
    if (root.scope?.workspaceId !== workspaceId || root.scope.batch || root.scope.invite || root.discussion || !root.coordination) break;
    if (root.coordination.resolution !== "directories") continue;
    const result = completedGroupRound(posts,root,workspaceId);
    if (result) return {时间:root.createdAt,当时的结果:result.answer};
    break;
  }
}

export const panelSummaryPrompt = [
  '依据实际收到的意见归纳共同方向、差异与未核实项。只输出 JSON 如 {"summary":"归纳","note":"主持人自己的补充，可省略"}。',
  "系统单独展示成员原文。不要代写成员发言、点名归因或按成员重新列名单，不补全个人未给出的路径或事实。保留不确定性，无证据不得宣称一致同意。",
  "在 summary 中只用本轮成员明确表达的内容。个人推断、建议、根据目录名进行的补充仅写入 note。不要重复提问或要求开工。",
].join("\n");

const summarySchema = z.object({summary:z.string().trim().min(1).max(2200),note:z.string().trim().max(800).optional()}).strict();

// Only the actual per-member replies can be attributed to a speaker. Reject synthetic rosters, even in a well-formed response.
export function panelSummary(raw:string, people:StudioBot[]) {
  const fallback = "已收到成员的独立意见。主持人未能给出可核对的归纳，请查看讨论过程中的原文。";
  try {
    const result = summarySchema.safeParse(JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i,"$1")));
    if (!result.success) return fallback;
    const {summary,note} = result.data;
    const text = [summary,note].join("\n").normalize("NFKC").toLowerCase();
    if (people.some(b=>text.includes(b.name.normalize("NFKC").toLowerCase()))) return fallback;
    return "**主持人归纳**\n\n"+summary+(note ? "\n\n**主持人补充**\n\n"+note : "");
  } catch { return fallback; }
}
