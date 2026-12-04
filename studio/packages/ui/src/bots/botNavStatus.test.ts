import type { DecisionRequest, PlaneBotAttention, Session, Task } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { planeBotNeedsAttention } from "../teamtasks/planeBotAttention.js";
import { planeBotStatus } from "../teamtasks/PlaneBot.js";
import { botNavStatuses, botNavTickets, botTicketSummary } from "./botNavStatus.js";

function job(id: string, state: PlaneBotAttention["state"], changes: Partial<PlaneBotAttention> = {}): PlaneBotAttention {
  return { id, state, item: { number: id, title: id }, botName: "公司Codex", botTaskId: "home", botSessionId: null, taskId: null, ...changes };
}

it("keeps each Bot's active tickets and summarizes mixed execution and queue states", () => {
  const tickets = botNavTickets([job("1", "queued"), job("2", "executing"), job("3", "executing"),
    job("4", "sent", { requesterReview: "waiting" }), job("5", "archived"), job("6", "declined"), job("7", "sent"),
    job("8", "review", { botTaskId: "other-home" })]);
  const active = tickets.get("home")!;
  expect(active.map(({ job, label }) => [job.id, label])).toEqual([["2", "执行中"], ["3", "执行中"], ["1", "排队中"], ["4", "等发起人确认"]]);
  expect(botTicketSummary(active)).toBe("4 张工单 · 2 张执行中");
  expect(botTicketSummary(tickets.get("other-home")!)).toBe("1 张工单 · 1 张等你验收");
});

it("prioritizes the user's next action and distinguishes an external review from local acceptance", () => {
  const waiting = job("1", "sent", { requesterReview: "waiting" });
  const group = (...jobs: PlaneBotAttention[]) => botNavTickets(jobs).get("home")!;
  expect(botTicketSummary(group(waiting, job("2", "awaiting-user"), job("3", "review"), job("4", "executing")))).toBe("4 张工单 · 2 张等你处理");
  expect(group(waiting)[0]!.status).toBe("waiting");
  expect(group({ ...waiting, requesterReview: "confirmed" })[0]!.status).toBe("archivable");
  expect(botTicketSummary([])).toBe("");
});

it("treats a posted Plane requester question as waiting externally without raising local attention", () => {
  const posted = job("1", "awaiting-user", { rootTaskId: "t-root", manualIntake: true, awaitingRequester: true });
  const local = job("2", "awaiting-user", { rootTaskId: "t-local", manualIntake: true });
  expect(planeBotNeedsAttention(posted)).toBe(false);
  expect(planeBotNeedsAttention(local)).toBe(true);
  expect(planeBotStatus(posted)).toBe("已发 Plane，等发起人回复");
  const tickets = botNavTickets([posted]);
  expect(tickets.get("home")![0]).toMatchObject({ status: "waiting", label: "等发起人回复" });

  const now = "2026-12-02T00:00:00.000Z";
  const tasks: Task[] = [
    { id: "home", title: "Bot", description: "", workspaceId: "ws", topicId: null, column: "todo", createdAt: now, updatedAt: now, archivedAt: null, botId: "b-1" },
    { id: "t-root", title: "工单", description: "", workspaceId: "ws", topicId: "tp-1", column: "doing", createdAt: now, updatedAt: now, archivedAt: null, lead: true },
  ];
  const sessions: Session[] = [
    { id: "s-1", taskId: "t-root", topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p", workspaceId: "ws", title: "", status: "idle", writer: "workbench", runtimeRef: "r", options: {}, createdAt: now, updatedAt: now, archivedAt: null },
  ];
  const postedDecision: DecisionRequest = { id: "d-1", taskId: "t-root", sessionId: "s-1", question: "确认尺寸", options: [], state: "open", answer: null, answeredAt: null, audience: "plane-requester", planeDelivery: { state: "posted" }, createdAt: now };
  const leadWork = { reviews: [], unfinished: new Set<string>() };
  expect(botNavStatuses(tasks, sessions, [], [postedDecision], leadWork, [posted], tickets).get("b-1")).toBe("waiting");
  const failedDecision: DecisionRequest = { ...postedDecision, planeDelivery: { state: "failed", error: "网络断开" } };
  expect(botNavStatuses(tasks, sessions, [], [failedDecision], leadWork, [job("1", "awaiting-user", { rootTaskId: "t-root" })], botNavTickets([job("1", "awaiting-user", { rootTaskId: "t-root" })])).get("b-1")).toBe("help");
});
