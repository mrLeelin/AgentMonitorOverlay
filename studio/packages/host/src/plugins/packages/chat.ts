import type { Discussion, DiscussionEvent, DiscussionHistory, DiscussionTurn } from "../chat.js";
import type { InternalPlugin } from "../sdk.js";

const maxRounds = 8;
const maxDuration = 30 * 60_000;

function cappedEnd(end: string | number | undefined, maximum: number) {
  const expiry = typeof end === "number" ? (end < 1e12 ? end * 1000 : end) : end ? Date.parse(end) : maximum;
  return Math.min(maximum, expiry);
}

export function discussionHistory(rows: DiscussionTurn[], root: string): DiscussionHistory {
  return rows.filter((row) => row.sent && row.discussion?.root === root).reverse().map(({ actor, question, reply }) => ({ actor, question, reply }));
}

/** Called only after checking group scope and the human initiator's audience. Newest receipt first. */
export function nextDiscussion(event: DiscussionEvent, rows: DiscussionTurn[], now: number) {
  const { message, wake, agent_id: self } = event;
  if (event.conversation.kind !== "group") return;
  const timestamp = message.time ?? event.time;
  const at = timestamp ? Date.parse(timestamp) : now;
  if (!Number.isFinite(at)) return;
  const hub = wake.discussion;
  if (message.author.kind === "human") {
    if (!message.author.id || message.author.agent_id || (hub && hub.started_by !== message.author.id)) return;
    const ids = new Set(message.mentions?.map((mention) => mention.agent_id).filter((id): id is string => !!id));
    if (!ids.delete(self) || !ids.size) return;
    const started = Math.min(at, now);
    const peers = [...ids];
    const peerNames = peers.map((id) => message.mentions?.find((mention) => mention.agent_id === id)?.name?.slice(0, 100) ?? "");
    const until = cappedEnd(hub?.until, started + maxDuration);
    if (!Number.isFinite(until) || until <= now) return;
    const state: Discussion = { root: event.id, starter: message.author.id, peers, peerNames, started, until, remaining: Math.min(maxRounds, hub?.rounds_left ?? maxRounds) };
    return { state, history: [] };
  }
  const peer = message.author.agent_id;
  if (message.author.kind !== "agent" || !peer || peer === self) return;
  const hops = wake.hops ?? 0;
  if (!Number.isInteger(hops) || hops < 0 || hops > maxRounds) return;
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
  const until = cappedEnd(hub?.until, last.until);
  if (!Number.isFinite(until) || until <= now) return;
  const remaining = Math.min(last.remaining - 1, maxRounds - hops, hub?.rounds_left ?? maxRounds);
  const state: Discussion = { root: last.root, starter: last.starter, peers: last.peers, peerNames: last.peerNames, started: last.started, until, remaining };
  return { state, history: discussionHistory(rows, last.root) };
}

export function shouldSummarize(state: Pick<Discussion, "started" | "until" | "remaining">, now: number): boolean {
  return state.remaining === 0 || state.until <= now;
}

function discussionDecision(raw: string, single: boolean) {
  const text = raw.trim();
  // Older deployed models used these exact transport markers with an implicit sole recipient.
  const legacy = /^(【继续】|\[继续\]|【结论】|\[结论\])\s*([\s\S]+)$/u.exec(text);
  if (legacy) return { kind: ["【继续】", "[继续]"].includes(legacy[1]!) ? "continue" : "summary", reply: legacy[2]!, peer: single ? 1 : undefined };
  try {
    const value: unknown = JSON.parse(/^`{3}(?:json)?\s*([\s\S]+?)\s*`{3}$/iu.exec(text)?.[1] ?? text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { kind, reply, peer, seconds } = value as Record<string, unknown>;
    if (typeof reply !== "string" || !reply.trim() || (seconds !== undefined && (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0))) return;
    if (kind === "continue") {
      if (typeof peer !== "number" || !Number.isSafeInteger(peer)) return;
    } else if ((kind !== "summary" && kind !== "answer") || peer !== undefined) return;
    if (Object.keys(value).some((key) => !["kind", "reply", "peer", "seconds"].includes(key))) return;
    return { kind, reply, peer, seconds };
  } catch { return; }
}

export function discussionReply(state: Discussion, raw: string, now: number): string | undefined {
  const result = discussionDecision(raw, state.peers.length === 1);
  if (!result) return;
  if (typeof result.seconds === "number") state.until = Math.min(state.until, state.started + result.seconds * 1000);
  // Hub interprets literal @names as real mentions. Only a validated participant may be woken.
  const body = result.reply.trim().replaceAll("@", "＠");
  if (!body) return;
  if (result.kind === "continue") {
    const target = typeof result.peer === "number" ? state.peers[result.peer - 1] : undefined;
    if (!target || shouldSummarize(state, now)) return;
    state.target = target;
  }
  return ((result.kind === "summary" ? "讨论小结：" : "") + body).slice(0, 1800);
}

const plugin: InternalPlugin<"chat.incoming" | "chat.discussion-history" | "chat.discussion-prompt" | "chat.discussion-reply" | "chat.reply-prompt"> = {
  id: "chat", apiVersion: 1, version: "1.0.0",
  handlers: {
    "chat.incoming"({ event, rows, now, discuss, robotName }) {
      const question = event.message.text?.trim().slice(0, 5000) || "请查看这条消息里的附件。";
      const mentionedName = event.wake.reason === "mention" ? event.message.mentions?.find((mention) => mention.agent_id === event.agent_id)?.name ?? robotName : undefined;
      const mention = mentionedName ? `@${mentionedName}` : "";
      const request = mention && question.startsWith(mention) && /^[\s，,：:]/u.test(question.slice(mention.length)) ? question.slice(mention.length).replace(/^[\s，,：:]+/u, "") : question;
      const discussion = discuss && event.message.text?.trim() ? nextDiscussion(event, rows, now) : undefined;
      return { question, request, discussion };
    },
    "chat.discussion-history"({ rows, root }) {
      return { history: discussionHistory(rows, root) };
    },
    "chat.discussion-prompt"({ history, incoming, state, now }) {
      const peers = state.peers.map((_, index) => ({ peer: index + 1, name: state.peerNames?.[index] || undefined }));
      const text = JSON.stringify({ history, actor: incoming?.actor, question: incoming?.question, peers, remaining: state.remaining,
        elapsedSeconds: (now - state.started) / 1000, remainingSeconds: Math.max(0, (state.until - now) / 1000) });
      const continuation = incoming && !shouldSummarize(state, now) ? {
        instructions: "阶段：群讨论。只输出讨论协议指定的一项 JSON 决定。",
        timeout: Math.max(1, Math.min(100_000, state.until - now)),
      } : undefined;
      return { continuation, summary: "阶段：群讨论收尾。讨论已结束，按讨论协议只返回 summary。", text, fallback: "讨论小结：未能生成完整小结，请以群内已有发言为准。" };
    },
    "chat.discussion-reply"({ state, raw, now }) {
      const reply = discussionReply(state, raw, now);
      return { reply, target: state.target, until: state.until };
    },
    "chat.reply-prompt"() {
      return { instructions: "阶段：查询答复。根据本次获准的查询结果，仅输出发给来信者的答复正文。" };
    },
  },
};
export default plugin;
