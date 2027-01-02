import { expect, it } from "vitest";
import { discussionReply, nextDiscussion } from "../../plugins/packages/chat.js";
import { chatEvent, type ChatEvent } from "./chat-hub.js";

const now = Date.parse("2026-12-12T03:40:41Z");
const start: ChatEvent = {
  id: "start", type: "message.created", agent_id: "self", conversation: { id: "group", kind: "group" },
  message: { id: "msg", author: { kind: "human", id: "owner" }, text: "@甲 @乙 讨论三分钟", mentions: [{ agent_id: "self" }, { agent_id: "peer" }] },
  wake: { reason: "mention", hops: 0 },
};
const peer = chatEvent.parse({
  ...start, id: "next", message: { id: "next-msg", author: { kind: "agent", id: "user", agent_id: "peer" }, text: "我选米线" },
  wake: { reason: "discuss", hops: 1, discussion: { started_by: { id: "owner" }, rounds_left: 7, until: new Date(now + 1800000).toISOString() } },
});

function opened() {
  const discussion = nextDiscussion(start, [], now)!.state;
  const reply = discussionReply(discussion, JSON.stringify({ kind: "continue", peer: 1, seconds: 180, reply: "牛腩饭怎么样？" }), now)!;
  discussion.sentIds = ["posted"];
  return { discussion, sent: true, question: start.message.text!, reply };
}

it("requires real multi-agent mentions and a matching human-initiated discussion", () => {
  expect(nextDiscussion({ ...start, message: { ...start.message, mentions: [{ agent_id: "self" }] } }, [], now)).toBeUndefined();
  expect(nextDiscussion(peer, [], now)).toBeUndefined();
  const rows = [opened()];
  for (const agent_id of ["self", "outsider", undefined]) {
    expect(nextDiscussion({ ...peer, message: { ...peer.message, author: { ...peer.message.author, agent_id } } }, rows, now)).toBeUndefined();
  }
  for (const reason of ["mention", "handoff", "dm", "reply"]) {
    expect(nextDiscussion({ ...peer, wake: { ...peer.wake, reason } }, rows, now)).toBeUndefined();
  }
  expect(nextDiscussion({ ...peer, wake: { ...peer.wake, discussion: { ...peer.wake.discussion!, started_by: "other" } } }, rows, now)).toBeUndefined();
  expect(nextDiscussion({ ...peer, conversation: { kind: "dm" } }, rows, now)).toBeUndefined();
});

it("only accepts direct replies to a sent message from this discussion", () => {
  const reply = { ...peer, wake: { reason: "reply", hops: 1 }, message: { ...peer.message, reply_to: "posted" } };
  expect(nextDiscussion(reply, [opened()], now)?.history).toHaveLength(1);
  expect(nextDiscussion(reply, [{ ...opened(), sent: false }], now)).toBeUndefined();
  expect(nextDiscussion({ ...reply, message: { ...reply.message, reply_to: "other" } }, [opened()], now)).toBeUndefined();
});

it("never extends the requested time or the Hub window, including during model generation", () => {
  const rows = [opened()];
  const turn = nextDiscussion(peer, rows, now + 1000)!.state;
  expect(turn.until).toBe(now + 180000);
  expect(nextDiscussion(peer, rows, turn.until)).toBeUndefined();
  expect(discussionReply(turn, "【继续】想吃什么？", turn.until)).toBeUndefined();
  expect(turn.target).toBeUndefined();
  expect(nextDiscussion({ ...peer, wake: { ...peer.wake, discussion: { ...peer.wake.discussion!, until: now / 1000 } } }, rows, now)).toBeUndefined();
  const seconds = { ...start, message: { ...start.message, text: "讨论45秒", time: new Date(now - 10000).toISOString() } };
  const selected = nextDiscussion(seconds, [], now)!.state;
  discussionReply(selected, JSON.stringify({ kind: "continue", peer: 1, seconds: 45, reply: "午饭呢？" }), now);
  expect(selected.until).toBe(now + 35000);
});

it("closes on zero Hub rounds or after eight local responses even when the peer resets hops", () => {
  const rows = [opened()];
  const final = nextDiscussion({ ...peer, wake: { ...peer.wake, discussion: { ...peer.wake.discussion!, rounds_left: 0 } } }, rows, now)!.state;
  expect(discussionReply(final, "【结论】米线", now)).toBe("讨论小结：米线");
  expect(final.target).toBeUndefined();
  for (let round = 1; round <= 8; round++) {
    const discussion = nextDiscussion(peer, rows, now)!.state;
    const reply = discussionReply(discussion, round === 8 ? "【结论】牛腩饭" : "【继续】牛腩饭", now)!;
    expect(discussion.remaining).toBe(8 - round);
    rows.unshift({ discussion, sent: true, question: peer.message.text!, reply });
  }
  expect(nextDiscussion(peer, rows, now)).toBeUndefined();
});

it("matches replies to the quoted discussion, never the latest unrelated topic", () => {
  const lunch = { ...opened(), messageId: "original" };
  const api = opened();
  api.discussion.root = "api";
  api.discussion.sentIds = ["api-reply"];
  api.question = "接口超时";
  const rows = [api, lunch];
  const quote = (reply_to: string) => nextDiscussion({ ...peer, message: { ...peer.message, reply_to } }, rows, now);
  for (const id of ["posted", "original"]) {
    expect(quote(id)?.state.root).toBe("start");
    expect(quote(id)?.history.map(({ question }) => question)).toEqual([lunch.question]);
  }
  expect(quote("unknown")).toBeUndefined();
  expect(nextDiscussion(peer, rows, now)).toBeUndefined();
  delete lunch.discussion.target;
  expect(quote("posted")).toBeUndefined();
  expect(nextDiscussion(peer, rows, now)?.state.root).toBe("api");
});

it.each(["看一下剧情中角色停留 5 秒的方案", "你俩讨论三分钟，接口超时30秒", "结束了吗？"])("lets the model specify the time without parsing %s", (text) => {
  const state = nextDiscussion({ ...start, message: { ...start.message, text } }, [], now)!.state;
  expect(state.until).toBe(now + 1800000);
  const deadline = { ...state };
  discussionReply(deadline, JSON.stringify({ kind: "continue", peer: 1, seconds: 120, reply: "说说你的看法？" }), now);
  expect(deadline.until).toBe(now + 120000);
  discussionReply(state, JSON.stringify({ kind: "continue", peer: 1, seconds: 3600, reply: "我建议先看流程。" }), now);
  expect(state.until).toBe(now + 1800000);
});

it("follows the model's explicit recipient and summary even with identical words or a question mark", () => {
  const opening = nextDiscussion(start, [], now)!.state;
  const peers = ["peer", "other"];
  const reply = "大家意见一致，就这么定了？";
  const more = { ...opening, peers };
  expect(discussionReply(more, JSON.stringify({ kind: "continue", peer: 2, reply }), now)).toBe(reply);
  expect(more.target).toBe("other");
  const summary = { ...opening, peers };
  expect(discussionReply(summary, JSON.stringify({ kind: "summary", reply }), now)).toBe("讨论小结：" + reply);
  expect(summary.target).toBeUndefined();
  expect(nextDiscussion({ ...peer, message: { ...peer.message, text: "大家意见一致，就这么定了。" } }, [opened()], now)?.state.remaining).toBe(7);
  for (const raw of [reply, "【继续】" + reply, JSON.stringify({ kind: "continue", peer: 3, reply }), JSON.stringify({ kind: "summary", peer: 1, reply })]) {
    const state = { ...opening, peers };
    expect(discussionReply(state, raw, now)).toBeUndefined();
    expect(state.target).toBeUndefined();
  }
});

it("honors a smaller Hub budget from the first turn and keeps available time for the model", () => {
  const hub = { started_by: "owner", rounds_left: 3, until: now + 80000 };
  const state = nextDiscussion({ ...start, wake: { ...start.wake, discussion: hub } }, [], now)!.state;
  expect(state).toMatchObject({ until: hub.until, remaining: 3 });
  expect(discussionReply(state, JSON.stringify({ kind: "continue", peer: 1, seconds: 900, reply: "还差一个结论。" }), hub.until - 1000)).toBe("还差一个结论。");
  expect(state.until).toBe(hub.until);
  expect(nextDiscussion({ ...start, wake: { ...start.wake, discussion: { ...hub, started_by: "forged" } } }, [], now)).toBeUndefined();
});
