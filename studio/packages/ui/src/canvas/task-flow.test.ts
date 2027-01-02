import { expect, it } from "vitest";
import type { Task, TaskResult, TaskWorkflowSummaryRow } from "@amo-studio/protocol";
import { canvasDelivery, dependencyFlow, latestTaskResults, managementFlow } from "./task-flow.js";

const task: Task = { id: "worker", title: "执行", workspaceId: "ws", topicId: "topic", column: "doing", managerTaskId: "lead", createdAt: "", updatedAt: "", archivedAt: null };
const result: TaskResult = { id: "result", taskId: task.id, managerTaskId: "lead", sessionId: "s", summary: "交付", verification: "验证", state: "submitted", createdAt: "2026-11-09T01:00:00Z", updatedAt: "2026-11-09T01:00:00Z" };

it("animates only execution, keeping pending and blocked submissions static", () => {
  expect(managementFlow(task, "running")).toMatchObject({ state: "running", direction: "forward" });
  expect(managementFlow(task, "completed")).toBeNull();
  expect(managementFlow(task, "idle", result)).toEqual({ state: "submitted", label: "待主控验收" });
  expect(managementFlow(task, "idle", result, false, "实机验证")).toEqual({ state: "blocked", label: "验收受阻" });
  expect(managementFlow({ ...task, managerTaskId: "new-lead" }, "idle", result, false, "旧交付")).toBeNull();
  expect(managementFlow({ ...task, column: "done" }, "idle", { ...result, state: "accepted" })).toEqual({ state: "accepted", label: "已验收" });
  expect(managementFlow({ ...task, managerTaskId: "new-lead" }, "idle", result)).toBeNull();
});

it("stops during questions, approval, errors, interruption and archived tasks", () => {
  for (const status of ["awaiting-approval", "awaiting-answer", "awaiting-review", "error", "interrupted"] as const) expect(managementFlow(task, status, result)?.direction).toBeUndefined();
  expect(managementFlow(task, "running", undefined, true)).toEqual({ state: "waiting", label: "待主控答复" });
  expect(managementFlow({ ...task, archivedAt: "now" }, "running", result)).toBeNull();
  expect(managementFlow(task, "idle", { ...result, state: "returned" })?.direction).toBeUndefined();
  expect(managementFlow(task, "running", { ...result, state: "returned" })).toEqual({ state: "running", label: "重新执行中", direction: "forward" });
  expect(managementFlow(task, "running", { ...result, state: "returned" }, true)).toEqual({ state: "waiting", label: "待主控答复" });
  expect(managementFlow(task, "awaiting-approval", { ...result, state: "returned" })?.state).toBe("waiting");
  expect(managementFlow(task, "error", { ...result, state: "returned" })?.state).toBe("error");
});

it("animates a dependency only after its prerequisite is done and the next task is running", () => {
  expect(dependencyFlow(task, task, "running")).toEqual({ state: "waiting", label: "等待前置" });
  expect(dependencyFlow({ ...task, column: "done" }, task, "idle")?.direction).toBeUndefined();
  expect(dependencyFlow({ ...task, column: "done" }, task, "running")?.direction).toBe("forward");
  expect(dependencyFlow(task, { ...task, column: "done" }, "idle")).toBeNull();
});

it("takes the Host's word on whether the prerequisite is finished (2026-11-17): done is not yet accepted", () => {
  const done = { ...task, column: "done" as const };
  expect(dependencyFlow(done, task, "idle", true)).toEqual({ state: "waiting", label: "等待前置" });
  expect(dependencyFlow(done, task, "idle", false)).toEqual({ state: "ready", label: "前置已完成" });
  expect(dependencyFlow(done, task, "running", false)?.direction).toBe("forward");
});

it("separates automatic filing and verification in progress from human acceptance", () => {
  const root: Task = { ...task, managerTaskId: null, lead: true, column: "done" };
  const row = { column: "done", latestResult: { ...result, managerTaskId: null, state: "delivered" }, acceptedCurrent: false } as unknown as TaskWorkflowSummaryRow;
  expect(canvasDelivery(root, "idle", row, false, false).deliveryLabel).toBe("已交付");
  expect(canvasDelivery(root, "idle", { ...row, latestResult:{ ...row.latestResult!, recognizedAt:"2027-01-02" } }, false, false).deliveryLabel).toBe("已认可");
  expect(canvasDelivery({ ...root, column: "review", finalDelivery: { mode: "auto", checking: true } }, "idle", undefined, false, false).deliveryLabel).toBe("核对交付中");
});

it("uses the latest submission even if workflow history arrives out of order", () => {
  const newer = { ...result, id: "new", createdAt: "2026-11-09T02:00:00Z" };
  expect(latestTaskResults([newer, result]).get(task.id)?.id).toBe("new");
});
