import { expect, it } from "vitest";
import type { TaskExecutionView } from "@amo-studio/protocol";
import { taskExecutionChange } from "./executionChange.js";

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
