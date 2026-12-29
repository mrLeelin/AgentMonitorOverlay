import { expect, it } from "vitest";
import type { ExecutionBatch, ExecutionCard, TaskExecutionView } from "@amo-studio/protocol";
import { batchScope, taskExecutionChange } from "./executionChange.js";

const view: TaskExecutionView = {
  revision: "rev-1", taskId: "root", workspaceId: "project", workspaceName: "项目", isLead: true,
  choice: "inherit", effectiveMode: "standard", projectMode: "standard", source: "project",
  isException: false, needsReconfirm: false, tightening: false, tighteningReasons: [],
  includeChildren: true, hasChildren: true, endingConditions: [], inFlight: [],
};

it("binds each choice to its own preview and never transfers a prior grant to children", () => {
  const full = taskExecutionChange(view, "full");
  expect(full).toMatchObject({ confirm: true, elevated: true, modeLabel: "完全访问" });
  expect(full.update).toEqual({ revision: "rev-1", choice: "full", confirmElevation: true });
  const read = { ...view, revision: "read-revision", choice: "read-only", effectiveMode: "read-only" } as const;
  for (const choice of ["standard", "inherit"] as const) {
    const lift = taskExecutionChange(read, choice, "read-only");
    expect(lift.confirm).toBe(true);
    expect(lift.update).toEqual({ choice, revision: "read-revision", confirmElevation: true });
  }
  const paused = { ...view, revision: "rev-2", choice: "full", effectiveMode: "read-only", needsReconfirm: true } as const;
  expect(taskExecutionChange(paused, "full", "read-only", true).update).toEqual({
    revision: "rev-2", choice: "full", confirmElevation: true, reconfirm: true,
  });
  expect(taskExecutionChange(paused, "inherit").update).toEqual({ revision: "rev-2", choice: "inherit", confirmElevation: true });
  expect(taskExecutionChange(view, "read-only")).toMatchObject({ confirm: false, tightening: true, update: { revision: "rev-1", choice: "read-only" } });
  expect(taskExecutionChange({ ...view, effectiveMode: "full", inFlight: [{ kind: "terminal", taskId: "root", title: "命令", detail: "运行中" }] }, "standard"))
    .toMatchObject({ confirm: true, tightening: true, elevated: false });
  expect(taskExecutionChange({ ...view, effectiveMode: "limited", projectMode: "limited" }, "standard").confirm).toBe(true);
});

const card = (id: string, extra?: Partial<ExecutionCard>): ExecutionCard => ({
  id, title: id, mode: "standard", source: "项目设置", fixed: false, busy: false, network: false, sandboxNetwork: false, ...extra,
});
const batch: ExecutionBatch = {
  scopeId: "root", revision: "1",
  cards: [card("worker"), card("fixed", { fixed: true }), card("review", { mode: "read-only", blocked: "仅审核" }),
    card("suspended", { mode: "read-only" }), card("old", { mode: "limited", ceiling: "limited" })],
};
it("keeps current and future grants independent and excludes blocked reviews", () => {
  for (const future of [true, false]) {
    const empty = batchScope(batch, "root", undefined, "full", future);
    expect(empty.checked).toEqual([]);
    expect(empty.invalid).toBe(!future);
    const both = batchScope(batch, "root", ["worker", "review", "suspended"], "full", future);
    expect(both.invalid).toBe(false);
    expect(both.affected.map(c => c.id)).toEqual(["worker", "suspended"]);
  }
  expect(batchScope(batch, "root", ["fixed"], "full", true).invalid).toBe(true);
  expect(batchScope(batch, "root", ["worker", "fixed"], "full", false).invalid).toBe(true);
  expect(batchScope(batch, "root", ["fixed"], "full", false)).toMatchObject({ invalid: false, pinned: true });
  expect(batchScope(batch, "root", ["old"], "standard", false).invalid).toBe(true);
  expect(batchScope(batch, "worker", undefined, "full", false).checked.map(c => c.id)).toEqual(["worker"]);
  expect(batchScope(batch, "worker", ["worker"], "full", true).invalid).toBe(true);
});
