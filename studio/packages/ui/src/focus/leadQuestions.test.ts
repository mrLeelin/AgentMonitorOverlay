import { expect, it } from "vitest";
import type { DecisionRequest, PlaneBotAttention, StateSnapshot } from "@amo-studio/protocol";
import { exampleSessions, exampleTasks } from "@amo-studio/testkit";
import { leadQuestionId } from "./leadQuestions.js";
import { pendingPrompts } from "./managedAttention.js";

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
