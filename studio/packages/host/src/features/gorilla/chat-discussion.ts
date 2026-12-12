import { z } from "zod";
import type { ChatEvent } from "./chat-hub.js";

const maxRounds = 8;
const maxDuration = 30 * 60_000;

// Keep the discussion on its delivery receipt so a reconnect cannot renew the time or round budget.
export const discussionSchema = z.object({
  root: z.string(), starter: z.string(), peers: z.array(z.string()).nonempty(),
  started: z.number(), until: z.number(), remaining: z.number().int().nonnegative(),
  target: z.string().optional(), sentIds: z.array(z.string()).optional(),
});
export type Discussion = z.infer<typeof discussionSchema>;
type Turn = { discussion?: Discussion; messageId?: string; sent: boolean; question: string; reply: string; actor?: string };
export type DiscussionHistory = Pick<Turn, "actor" | "question" | "reply">[];

function duration(text: string): number {
  const times = [...text.matchAll(/(\d+(?:\.\d+)?|[一二两三四五六七八九十]+)\s*(分钟|分内|秒钟?|minutes?\b|mins?\b|seconds?\b|secs?\b)/giu)];
  const match = times.find(({ index, 0: value }) =>
    /(?:讨论|聊|商量|交流|限时|用时|给你们|用|时长)(?:一下|最多|只用|时间|为|[:：，,])*\s*$/u.test(text.slice(0, index)) ||
    /^\s*(?:内)?(?:讨论|聊|商量|交流)/u.test(text.slice(index + value.length))) ??
    times.filter(({ index }) => !/(?:超时|延迟|耗时|间隔|等待|倒计时)(?:是|为|[:：])?\s*$/u.test(text.slice(0, index))).at(-1);
  if (!match) return maxDuration;
  const number = match[1]!.replace("两", "二");
  const digit = (s: string) => "〇一二三四五六七八九".indexOf(s);
  const [tens, ones] = number.split("十");
  const amount = /^\d/u.test(number) ? Number(number) : ones === undefined ? digit(number) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0);
  return amount >= 0 ? Math.min(maxDuration, amount * (/^(秒|s)/iu.test(match[2]!) ? 1000 : 60_000)) : maxDuration;
}

export function discussionHistory(rows: Turn[], root: string): DiscussionHistory {
  return rows.filter((row) => row.sent && row.discussion?.root === root).reverse().map(({ actor, question, reply }) => ({ actor, question, reply }));
}

/** Called only after checking group scope and the human initiator's audience. Newest receipt first. */
export function nextDiscussion(event: ChatEvent, rows: Turn[], now: number) {
  const { message, wake, agent_id: self } = event;
  if (event.conversation.kind !== "group") return;
  const timestamp = message.time ?? event.time;
  const at = timestamp ? Date.parse(timestamp) : now;
  if (!Number.isFinite(at)) return;
  if (message.author.kind === "human") {
    const ids = new Set(message.mentions?.map((mention) => mention.agent_id).filter((id): id is string => !!id));
    if (!ids.delete(self) || !ids.size) return;
    const started = Math.min(at, now);
    const state: Discussion = { root: event.id, starter: message.author.id, peers: [...ids], started,
      until: started + duration(message.text ?? ""), remaining: maxRounds };
    return { state, history: [] };
  }
  const peer = message.author.agent_id;
  if (message.author.kind !== "agent" || !peer || peer === self) return;
  const hops = wake.hops ?? 0;
  if (!Number.isInteger(hops) || hops < 0 || hops > maxRounds) return;
  const hub = wake.discussion;
  const parent = message.reply_to;
  if (wake.reason === "reply" ? !parent : wake.reason !== "discuss" || !hub) return;
  // A discuss event can quote either our reply or the original human message.
  // Never fall back from a known old parent to a newer conversation.
  const roots = new Set<string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const turn = row.discussion;
    if (!turn || !turn.peers.includes(peer) || (hub && hub.started_by !== turn.starter)) continue;
    if (!parent && seen.has(turn.root)) continue;
    seen.add(turn.root);
    if (!row.sent || (!parent && !turn.target)) continue;
    if (parent ? turn.sentIds?.includes(parent) || (wake.reason === "discuss" && row.messageId === parent)
      : at >= turn.started && now < turn.until) roots.add(turn.root);
  }
  if (roots.size !== 1) return;
  const previous = rows.find((row) => row.discussion && roots.has(row.discussion.root));
  const last = previous?.discussion;
  if (!last?.target || !previous?.sent || at < last.started || now >= last.until || !last.remaining) return;
  const end = hub?.until;
  const hubUntil = typeof end === "number" ? (end < 1e12 ? end * 1000 : end) : end ? Date.parse(end) : last.until;
  const until = Math.min(last.until, hubUntil);
  if (!Number.isFinite(until) || until <= now) return;
  const remaining = isConclusion(message.text?.trim() ?? "") ? 0 : Math.min(last.remaining - 1, maxRounds - hops, hub?.rounds_left ?? maxRounds);
  const state: Discussion = { root: last.root, starter: last.starter, peers: last.peers, started: last.started, until, remaining };
  return { state, history: discussionHistory(rows, last.root) };
}

export function shouldSummarize(state: Discussion, now: number): boolean {
  const closingWindow = Math.min(20_000, (state.until - state.started) / 4);
  return state.remaining === 0 || state.until - now <= closingWindow;
}

function isConclusion(text: string): boolean {
  return /^(?:【结论】|\[结论\]|(?:结论|讨论小结)[：:])/u.test(text) ||
    /(?:就这么定了|就这样定了|已达成共识|大家意见一致|讨论结束)[。！!，,\s]*$/u.test(text);
}

export function discussionReply(state: Discussion, raw: string, now: number): string | undefined {
  // Hub interprets literal @names as real mentions. Only our chosen participant may be woken.
  const text = raw.trim().replaceAll("@", "＠");
  const more = /^(?:【继续】|\[继续\])/u.test(text);
  const done = isConclusion(text);
  const body = text.replace(/^(?:【继续】|\[继续\]|【结论】|\[结论\]|(?:结论|讨论小结)[：:])\s*/u, "").trim();
  if (!body) return;
  if (more && !done && !shouldSummarize(state, now)) {
    state.target = state.peers[(maxRounds - state.remaining) % state.peers.length];
    return body.slice(0, 1800);
  }
  // An unanswered question needs a separate summary pass, even if generation crossed the deadline.
  if (/[?？]/u.test(body) || (more && !done && shouldSummarize(state, now))) return;
  return ("讨论小结：" + body).slice(0, 1800);
}
