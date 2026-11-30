import type { PlaneBotAttention } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { botNavTickets, botTicketSummary } from "./botNavStatus.js";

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
