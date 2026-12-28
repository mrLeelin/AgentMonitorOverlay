import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "./store.js";
import {
  bumpTaskExecutionEpoch,
  dispatchExecutionRule,
  effectiveTaskExecution,
  executionGrant,
  isTaskEffectivelyReadOnly,
  previewExecutionPolicyChange,
  readExecutionPolicy,
  saveExecutionGrant,
  saveExecutionPolicy,
  saveTaskExecutionSetting,
  taskTighteningStatus,
} from "./execution-policy.js";
import { setTaskExecutionPermission } from "./task-execution-permission.js";

const dirs: string[] = [];
const stores: Store[] = [];
function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "amo-exec-policy-"));
  dirs.push(dir);
  const store = new Store(join(dir, "studio.sqlite"));
  stores.push(store);
  const wsA = store.addWorkspace({ name: "proj-a", path: dir });
  const dirB = mkdtempSync(join(tmpdir(), "amo-exec-policy-b-"));
  dirs.push(dirB);
  const wsB = store.addWorkspace({ name: "proj-b", path: dirB });
  return { store, wsA, wsB };
}

afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("effectiveTaskExecution & task-level read-only policy", () => {
  it("resolves project defaults, allows confirmed single-task exception in a read-only project, and blocks it when project re-tightens", () => {
    const { store, wsA } = makeStore();
    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "read-only" }] } });
    const task = store.createTask({ title: "维修任务", workspaceId: wsA.id });
    expect(effectiveTaskExecution(store, task.id)).toMatchObject({ mode: "read-only", source: "project", isException: false, needsReconfirm: false });
    expect(isTaskEffectivelyReadOnly(store, task.id)).toBe(true);

    // Must require confirmation when elevating over read-only project.
    expect(() => saveTaskExecutionSetting(store, task, { choice: "standard" })).toThrow(/确认/);
    saveTaskExecutionSetting(store, task, { choice: "standard", confirmElevation: true });
    expect(effectiveTaskExecution(store, task.id)).toMatchObject({ mode: "standard", source: "task", isException: true, needsReconfirm: false });

    // Switching project to standard then back to read-only triggers reconfirmation and blocks writes until confirmed.
    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "standard" }] } });
    const preview = previewExecutionPolicyChange(store, { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "read-only" }] });
    expect(preview.tighteningToReadOnly).toBe(true);
    expect(preview.exceptions.some(e => e.kind === "task" && e.taskId === task.id && e.needsReconfirm)).toBe(true);

    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "read-only" }] } });
    expect(effectiveTaskExecution(store, task.id)).toMatchObject({ mode: "read-only", needsReconfirm: true, isException: false });
    expect(isTaskEffectivelyReadOnly(store, task.id)).toBe(true);

    // Reconfirm restores the exception.
    saveTaskExecutionSetting(store, task, { choice: "standard", reconfirm: true });
    expect(effectiveTaskExecution(store, task.id)).toMatchObject({ mode: "standard", source: "task", isException: true, needsReconfirm: false });
  });

  it("enforces ancestor read-only over descendant exceptions and existing card/tree grants", () => {
    const { store, wsA } = makeStore();
    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "full" }] } });
    const lead = store.createTask({ title: "总主控", workspaceId: wsA.id, lead: true, leadMode: "local" });
    const child = store.createTask({ title: "开发卡", workspaceId: wsA.id, managerTaskId: lead.id });
    setTaskExecutionPermission(store, child.id, "workspace-write");
    saveExecutionGrant(store, lead, { mode: "full", source: "tree" });
    saveExecutionGrant(store, child, { mode: "full", source: "person" });
    expect(executionGrant(store, lead.id, true)?.mode).toBe("full");
    expect(executionGrant(store, child.id, false)?.mode).toBe("full");

    // Lock root lead to read-only: child cannot override and existing grants are suppressed.
    saveTaskExecutionSetting(store, lead, { choice: "read-only" });
    expect(effectiveTaskExecution(store, child.id)).toMatchObject({ mode: "read-only", source: "ancestor", lockedByAncestor: { taskId: lead.id } });
    expect(executionGrant(store, lead.id, true)).toBeUndefined();
    expect(executionGrant(store, child.id, false)).toBeUndefined();
    expect(dispatchExecutionRule(store, lead, wsA.id)?.mode).toBe("read-only");
    expect(() => saveTaskExecutionSetting(store, child, { choice: "standard", confirmElevation: true })).toThrow(/上级任务/);
  });

  it("invalidates writable single-task exceptions on archive/reopen, handover, and never leaks across projects", () => {
    const { store, wsA, wsB } = makeStore();
    saveExecutionPolicy(store, {
      expected: readExecutionPolicy(store),
      value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "read-only" }, { workspaceId: wsB.id, path: wsB.path, mode: "read-only" }] },
    });
    const lead = store.createTask({ title: "主控", workspaceId: wsA.id, lead: true, leadMode: "local" });
    saveTaskExecutionSetting(store, lead, { choice: "full", includeChildren: true, confirmElevation: true });
    expect(dispatchExecutionRule(store, lead, wsA.id)?.mode).toBe("full");
    // Cross-project dispatch must NOT inherit workspace A's exception.
    expect(dispatchExecutionRule(store, lead, wsB.id)?.mode).toBe("read-only");

    // Archive/reopen epoch bump invalidates writable exception, while explicit read-only remains intact.
    bumpTaskExecutionEpoch(store, lead.id);
    expect(effectiveTaskExecution(store, lead.id)).toMatchObject({ mode: "read-only", source: "project", isException: false });

    const roTask = store.createTask({ title: "只读调查", workspaceId: wsA.id });
    saveExecutionPolicy(store, {
      expected: readExecutionPolicy(store),
      value: { projects: [{ workspaceId: wsA.id, path: wsA.path, mode: "full" }, { workspaceId: wsB.id, path: wsB.path, mode: "read-only" }] },
    });
    saveTaskExecutionSetting(store, roTask, { choice: "read-only" });
    bumpTaskExecutionEpoch(store, roTask.id);
    expect(effectiveTaskExecution(store, roTask.id)).toMatchObject({ mode: "read-only", source: "task" });
  });

  it("reports tightening status while writable turns, background commands, or terminal handoffs remain active", () => {
    const { store, wsA } = makeStore();
    const task = store.createTask({ title: "排查", workspaceId: wsA.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "codex",
      workspaceId: wsA.id, title: "s", status: "running", writer: "workbench", runtimeRef: "t1", options: { permission: "full-auto" },
    });
    saveTaskExecutionSetting(store, task, { choice: "read-only" });
    expect(taskTighteningStatus(store, task.id).tightening).toBe(true);
    store.updateSession(session.id, { status: "idle", writer: "terminal-handoff" });
    expect(taskTighteningStatus(store, task.id).tightening).toBe(true);
    store.updateSession(session.id, { writer: "workbench" });
    expect(taskTighteningStatus(store, task.id).tightening).toBe(false);
  });
});
