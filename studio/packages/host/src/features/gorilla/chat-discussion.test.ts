import { expect, it } from "vitest";
import { discussionReply, nextDiscussion } from "./chat-discussion.js";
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
  const reply = discussionReply(discussion, "【继续】牛腩饭怎么样？", now)!;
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
  expect(nextDiscussion({ ...peer, conversation: { kind: "dm", id: "dm" } }, rows, now)).toBeUndefined();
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
  expect(nextDiscussion(seconds, [], now)?.state.until).toBe(now + 35000);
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

it.each([
  ["接口超时是30秒，你俩讨论3分钟", 180],
  ["你俩讨论三分钟，接口超时30秒", 180],
  ["接口延迟5秒，给你们两分钟讨论", 120],
  ["讨论一下午饭吃什么，3分钟的时间就可以", 180],
  ["你俩讨论下，接口超时是30秒", 1800],
])("distinguishes discussion duration from the subject: %s", (text, seconds) => {
  expect(nextDiscussion({ ...start, message: { ...start.message, text } }, [], now)?.state.until).toBe(now + seconds * 1000);
});

it("only explicit continuation requests may wake peers and consensus wins over a continuation tag", () => {
  for (const text of ["大家意见一致，就这么定了。", "【继续】大家意见一致，就这么定了。", "就选米线。"]) {
    const state = nextDiscussion(start, [], now)!.state;
    expect(discussionReply(state, text, now)).toContain("讨论小结：");
    expect(state.target).toBeUndefined();
  }
  expect(nextDiscussion({ ...peer, message: { ...peer.message, text: "大家意见一致，就这么定了。" } }, [opened()], now)?.state.remaining).toBe(0);
});
