import { expect, it } from "vitest";
import type { DecisionRequest, PlaneBotAttention, StateSnapshot } from "@amo-studio/protocol";
import { exampleSessions, exampleTasks } from "@amo-studio/testkit";
import { leadQuestionId } from "./leadQuestions.js";
import { focusTicketTarget, focusTicketWord, pendingPrompts } from "./managedAttention.js";

const base = { sessionId: "lead", seq: 1, createdAt: "2026-12-14T00:00:00Z" };
const reply = (markdown: string) => ({ ...base, id: "reply", type: "agent" as const, streaming: false, markdown });

it("recognizes a direct question or request, including one followed by a recommendation", () => {
  for (const text of ["继续吗？", "第三张放哪一列？我建议第二列。", "需要你确认一下验收范围。", "请选 A 或 B", "Which one?"]) {
    expect(leadQuestionId([reply(text)]), text).toBe("reply");
  }
});

it("ignores progress, quoted examples, streaming text and superseded questions", () => {
  for (const text of ["正在等待下级交付。", "已按你希望的方式完成。", "无需你确认。", "> 继续吗？", "`x ? y : z`", "```\n需要你确认。\n```"]) {
    expect(leadQuestionId([reply(text)])).toBeUndefined();
  }
  const question = reply("可以继续吗？");
  expect(leadQuestionId([{ ...question, streaming: true }])).toBeUndefined();
  expect(leadQuestionId([question, { ...base, type: "user", id: "answer", text: "可以" }])).toBeUndefined();
  expect(leadQuestionId([question, reply("继续执行。")])).toBeUndefined();
});

it("keeps the local question when the job catches up without counting it twice", () => {
  const state = { tasks: [{ ...exampleTasks[0]!, id: "root", lead: true }], sessions: [{ ...exampleSessions[0]!, id: "lead", taskId: "root", status: "idle" }] } as StateSnapshot;
  const decision: DecisionRequest = { ...base, id: "d", taskId: "root", state: "open", question: "选哪个？", options: [], answer: null, answeredAt: null };
  const job: PlaneBotAttention = { id: "job", taskId: null, rootTaskId: "root", botName: "Bot", botTaskId: "home", botSessionId: null, item: { number: "1", title: "工作" }, state: "awaiting-user" };
  for (const status of ["executing", "awaiting-user"] as const) {
    expect(pendingPrompts(state, [decision], [{ ...job, state: status }])).toMatchObject({ asks: [decision], planeNeeds: [] });
  }
  const posted = { ...job, awaitingRequester: true };
  const external: DecisionRequest = { ...decision, audience: "plane-requester", planeDelivery: { state: "posted" } };
  expect(pendingPrompts(state, [external], [posted])).toMatchObject({ asks: [], planeNeeds: [posted] });
  expect(pendingPrompts(state, [external, decision], [posted])).toMatchObject({ asks: [decision], planeNeeds: [] });
  expect(pendingPrompts(state, [], [{ ...job, state: "executing" }, { ...job, id: "sent", state: "sent", requesterReview: "waiting" }]).planeNeeds).toEqual([]);
});

it("opens each order's personal operation once, and returns to the requester chat when it clears", () => {
  const state = { tasks: [{ ...exampleTasks[0]!, id: "root", lead: true }], sessions: [
    { ...exampleSessions[0]!, id: "lead", taskId: "root", status: "idle" },
    { ...exampleSessions[0]!, id: "child", taskId: "sub", status: "awaiting-answer" },
  ] } as StateSnapshot;
  const decision: DecisionRequest = { ...base, id: "local", taskId: "root", state: "open", question: "选择版本", options: [], answer: null, answeredAt: null };
  const external: DecisionRequest = { ...decision, id: "external", audience: "plane-requester", planeDelivery: { state: "posted" } };
  const job: PlaneBotAttention = { id: "order", taskId: null, rootTaskId: "root", botName: "Bot", botTaskId: "home", botSessionId: "chat",
    item: { number: "1", title: "工单" }, state: "awaiting-user", pendingOperation: true, requestTaskIds: ["sub"] };
  const second = { ...job, id: "other", rootTaskId: "root-2", botSessionId: "chat-2", requestTaskIds: [] };
  expect(pendingPrompts(state, [external, decision], [job, second])).toMatchObject({ waiting: [], asks: [], planeNeeds: [job, second] });
  expect(focusTicketWord(job)).toBe("待批准");
  expect(focusTicketTarget(job)).toEqual({ taskId: "root", responsibility: true });
  expect(focusTicketTarget(second)).toEqual({ taskId: "root-2", responsibility: true });
  const posted = { ...job, pendingOperation: undefined, awaitingRequester: true, requestTaskIds: [] };
  expect(focusTicketWord(posted)).toBe("等发起人回复");
  expect(focusTicketTarget(posted)).toEqual({ taskId: "home", sessionId: "chat" });
  expect(pendingPrompts(state, [], [{ ...posted, state: "executing", awaitingRequester: undefined }]).planeNeeds).toHaveLength(0);
});
