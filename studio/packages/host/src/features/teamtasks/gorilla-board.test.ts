import { expect, it, vi } from "vitest";
import { gorillaBoardSource } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { TeamBoardHost } from "./board.js";
import { GORILLA_REPLY_MERGE_MS, GORILLA_UNSURE_REPOST_MS, GorillaTeamBoard, gorillaQuestionComment, gorillaQuestionConfirming, gorillaQuestionReply, gorillaReviewer, type GorillaCardDetail } from "../gorilla/board.js";

const robot = { id: "rb_bot", kind: "robot", name: "AMO 机器人" };
const reviewer = { id: "us_reviewer", kind: "person", name: "策划同学" };
const other = { id: "us_other", kind: "person", name: "路过的同事" };
const question = "机器人需要确认：按钮用哪套配色？\n\n1. 蓝色\n2. 金色";

function card(comments: GorillaCardDetail["comments"], people: Partial<GorillaCardDetail["card"]> = { requester: { id: reviewer.id, name: reviewer.name } }): GorillaCardDetail {
  return {
    card: { id: "cd_1", projectId: "pj_1", key: "#4", title: "活动 UI", role: "doing", assignee: robot, ...people },
    project: { id: "pj_1", name: "看板" },
    comments,
  };
}

const at = (minute: number) => `2026-12-09T04:${String(minute).padStart(2, "0")}:00.000Z`;

const asked = (id: string, text = question, minute = 1) => ({ id: `q-${id}`, author: robot, text: gorillaQuestionComment(text, reviewer.name, id), createdAt: at(minute) });
// Long after every reply in these tests, so the merge wait is over.
const later = Date.parse(at(59));

it("takes the card's requester as the reviewer, falling back only to a person who created it", () => {
  expect(gorillaReviewer(card([]))).toEqual({ id: reviewer.id, name: reviewer.name });
  expect(gorillaReviewer(card([], { createdBy: reviewer }))).toEqual({ id: reviewer.id, name: reviewer.name });
  expect(gorillaReviewer(card([], { createdBy: robot }))).toBeNull();
  // A creator without a kind may be a robot or a system account: not @-ed.
  expect(gorillaReviewer(card([], { createdBy: { id: "us_x", name: "未知" } }))).toBeNull();
});

it("finds a posted question by its id and answers only with the reviewer's reply", () => {
  expect(gorillaQuestionReply(card([]), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: false, reply: null });
  // Someone else's comment that quotes the question does not count as the robot having asked.
  expect(gorillaQuestionReply(card([{ ...asked("dec-1"), author: other }]), robot.id, "dec-1", reviewer.id, later).posted).toBe(false);

  const posted = [asked("dec-1")];
  expect(gorillaQuestionComment(question, reviewer.name, "dec-1")).toContain("@策划同学");
  expect(gorillaQuestionReply(card(posted), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
  const withOther = [...posted, { id: "c2", author: other, text: "我觉得蓝色", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(withOther), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });

  const answered = [...withOther, { id: "c3", author: reviewer, text: "金色", createdAt: at(3) }, { id: "c4", author: reviewer, text: "边框也用金色", createdAt: at(4) }];
  expect(gorillaQuestionReply(card(answered), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: { commentId: "c3", answer: "金色\n\n边框也用金色" } });
  // Only the reviewer the question @-ed answers, whoever the card's requester is now.
  expect(gorillaQuestionReply(card(answered), robot.id, "dec-1", other.id, later).reply).toEqual({ commentId: "c2", answer: "我觉得蓝色" });
});

it("does not let a new question take an older one's answer, even when its text starts the older one's", () => {
  const comments = [
    asked("dec-1", "机器人需要确认：按钮颜色和边框", 1),
    { id: "c2", author: reviewer, text: "都用金色", createdAt: at(2) },
    asked("dec-2", "机器人需要确认：按钮颜色", 3),
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-2", reviewer.id, later)).toEqual({ posted: true, reply: null });
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later).reply).toEqual({ commentId: "c2", answer: "都用金色" });
  // A question whose comment is not on the card yet is still to be posted, whatever text the card has.
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-3", reviewer.id, later).posted).toBe(false);
});

it("ignores replies before the question and stops at the robot's next comment", () => {
  const comments = [
    { id: "c0", author: reviewer, text: "早先的评论", createdAt: at(0) },
    asked("dec-1"),
    { id: "c3", author: robot, text: "机器人的另一条评论", createdAt: at(3) },
    { id: "c4", author: reviewer, text: "回答另一条", createdAt: at(4) },
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
});

it("waits a minute after the first reply so a reply split over a few comments arrives whole", () => {
  const comments = [asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt: at(2) }];
  const firstAt = Date.parse(at(2));
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, firstAt + GORILLA_REPLY_MERGE_MS - 1).reply).toBeNull();
  const more = [...comments, { id: "c3", author: reviewer, text: "边框也是", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(more), robot.id, "dec-1", reviewer.id, firstAt + GORILLA_REPLY_MERGE_MS).reply).toEqual({ commentId: "c2", answer: "金色\n\n边框也是" });
});

it("says so when a long reply is cut", () => {
  const long = "长".repeat(3000);
  const answer = gorillaQuestionReply(card([asked("dec-1"), { id: "c2", author: reviewer, text: long, createdAt: at(2) }]), robot.id, "dec-1", reviewer.id, later).reply!.answer;
  expect(answer).toHaveLength(2000);
  expect(answer.endsWith("（回复较长，后面的内容见原单评论。）")).toBe(true);
});

it("goes by the card's comment order, so an old comment without a time is not taken for a reply", () => {
  const comments = [{ id: "c0", author: reviewer, text: "早先没有时间的评论" }, asked("dec-1")];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
});

it("does not answer when the comment times contradict the card's order (comments returned newest first)", () => {
  // Oldest first this would be: the reviewer's earlier remark, then the question. Newest first it looks like a reply.
  const comments = [asked("dec-1", question, 5), { id: "c0", author: reviewer, text: "之前说过的旧话", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  // Newest first with equal times passes the order check, but a reply must be later than the question.
  const same = [{ id: "c9", author: reviewer, text: "新答复", createdAt: at(1) }, asked("dec-1"), { id: "c0", author: reviewer, text: "旧答复", createdAt: at(1) }];
  expect(gorillaQuestionReply(card(same), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  // A reply without a time, or with one that does not parse, cannot be placed after the question either.
  for (const createdAt of [undefined, "not a date"]) {
    expect(gorillaQuestionReply(card([asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt }]), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  }
  // Nor can any reply when the question itself has no time.
  expect(gorillaQuestionReply(card([{ ...asked("dec-1"), createdAt: undefined }, { id: "c2", author: reviewer, text: "金色", createdAt: at(2) }]), robot.id, "dec-1", reviewer.id, later).outOfOrder).toBe(true);
});

it("only counts the id on the robot's last line, not one quoted inside a later comment", () => {
  const comments = [
    asked("dec-1"),
    { id: "c2", author: robot, text: "补充说明：（提问编号：dec-1）那个问题先不用回答。\n（提问编号：dec-2）", createdAt: at(2) },
    { id: "c3", author: reviewer, text: "好的", createdAt: at(3) },
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-2", reviewer.id, later).reply).toEqual({ commentId: "c3", answer: "好的" });
});

it("looks for a persisted send until its five-minute window expires", () => {
  const sentAt = at(1), deadline = Date.parse(sentAt) + GORILLA_UNSURE_REPOST_MS;
  expect(gorillaQuestionConfirming(sentAt, deadline - 1)).toBe(true);
  expect(gorillaQuestionConfirming(sentAt, deadline)).toBe(false);
  expect(gorillaQuestionConfirming(undefined, deadline)).toBe(false);
});

it("confirms a question found on the final read even when its reply needs a manual answer", async () => {
  const host = { options: { credentials: { read: () => "fixture" } } } as unknown as FeatureHost<"tasks" | "attachments">;
  const gorilla = new GorillaTeamBoard(host);
  const board = new TeamBoardHost(host, gorilla);
  const reads = vi.spyOn(gorilla, "readCardForRobot")
    .mockResolvedValueOnce({ robot, detail: card([]) })
    .mockResolvedValueOnce({ robot, detail: card([asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt: at(1) }]) });
  const persist = vi.fn();
  const post = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture must not post"));
  try {
    await expect(board.syncPlaneBotQuestion(gorillaBoardSource("pj_fixture"), "cd_fixture", robot.id, "dec-1", question, () => true, undefined, persist, later))
      .rejects.toThrow("评论顺序和时间不一致");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledExactlyOnceWith({ reviewerId: reviewer.id, reviewerName: reviewer.name, confirmed: true });
  } finally {
    post.mockRestore();
  }
});
