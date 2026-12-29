import { expect, it } from "vitest";
import type { GroupWorkCard, GroupWorkStep } from "@amo-studio/protocol";
import { groupCardStatus } from "./groupCardStatus.js";

const lead: GroupWorkCard = {
  taskId: "lead", workspaceId: "w", title: "任务", recipientKey: "k", ownerId: "a", sources: [],
  receipt: { taskId: "lead", action: "local", state: "delivered" },
  work: { taskId: "lead", workspaceId: "w", project: "项目", title: "任务", column: "doing", formalReview: true,
    roles: [], updatedAt: "", activity: "waiting", status: "等待进展" },
};
const step: GroupWorkStep = { taskId: "child", title: "布局", ownerId: "a", activity: "running", status: "执行中",
  live: { sessionId: "s", startedAt: "2026-01-01T01:00:00Z" } };

it("promotes one running child without treating the same owner as a team", () => {
  expect(groupCardStatus({ ...lead, steps: [step] })).toMatchObject({ shared: false, single: step, status: "执行中", since: step.live!.startedAt });
  const two = groupCardStatus({ ...lead, steps: [step, { ...step, taskId: "second" }] });
  expect(two.shared).toBe(false);
  expect(two.single).toBeUndefined();
  expect(two.since).toBeUndefined();
  expect(groupCardStatus({ ...lead, steps: [{ ...step, ownerId: "b" }] })).toMatchObject({ count: 2, status: "协作中", shared: true });
});

it("keeps decisions, pauses and final review visible even with a running child", () => {
  for (const [activity, status] of [["waiting","等你决定"], ["paused","已暂停"], ["review","等你验收"], ["error","执行失败"]] as const)
    expect(groupCardStatus({ ...lead, work: { ...lead.work, activity, status }, steps: [step] }).status).toBe(status);
  expect(groupCardStatus({ ...lead, steps: [{ ...step, activity: "accepted", status: "验收通过", live: undefined }] }).status).toBe("等待进展");
  expect(groupCardStatus({ ...lead, steps: [step, { ...step, taskId: "bad", activity: "error", status: "已中断", live: undefined }] }).status).toBe("已中断");
});
