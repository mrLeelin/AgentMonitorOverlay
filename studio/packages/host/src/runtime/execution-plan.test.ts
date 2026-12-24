import { afterEach, beforeEach, expect, it } from "vitest";
import { readExecutionPlan, type SessionRuntime } from "@amo-studio/protocol";
import { Store } from "../store/store.js";
import { EXECUTION_PLAN_MODE_KEY } from "../core/plan-guidance.js";
import { RuntimeBase } from "../host-runtimes.js";
import { AntigravityTranscript } from "./antigravity/transcript.js";
import { DshTranscript } from "./dsh/transcript.js";
import { ClaudeTaskPlan } from "./claude/task-plan.js";
import { importTranscript } from "./claude/transcripts.js";

class Harness extends RuntimeBase {
  constructor(store: Store, runtime: SessionRuntime) { super(store, runtime); }
  core() { return this.makeCore(); }
}

let store: Store;
beforeEach(() => { store = new Store(":memory:"); });
afterEach(() => store.close());

function setup(runtime: SessionRuntime) {
  const ws = store.addWorkspace({ name: runtime, path: "C:/sandbox" });
  const task = store.createTask({ workspaceId: ws.id, title: "task" });
  const s = store.createSession({ taskId: task.id, workspaceId: ws.id, topicId: null, parentId: null, kind: "main", runtime, profileId: runtime, writer: "workbench", status: "running", runtimeRef: "native", title: "" });
  return { id: s.id, core: new Harness(store, runtime).core(), plans: () => store.listItems(s.id).map(readExecutionPlan).filter(Boolean) };
}

it.each(["dsh", "antigravity"] as const)("keeps ACP snapshots local to one %s turn and allows clearing", (runtime) => {
  const { id, core, plans } = setup(runtime);
  const t = runtime === "dsh" ? new DshTranscript(core, id) : new AntigravityTranscript(core, id);
  const plan = (entries: unknown) => t.update({ sessionUpdate: "plan", entries });
  plan([{ content: "too early", status: "completed" }]);
  t.openTurn();
  plan([{ content: "Inspect", status: "in_progress", priority: "high" }]);
  plan([{ content: "Inspect", status: "completed" }]);
  plan([{ content: "", status: "pending" }]);
  expect(plans()).toMatchObject([{ completed: 1, steps: [{ title: "Inspect" }] }]);
  t.closeTurn("end_turn");
  plan([]);
  t.openTurn();
  plan([]);
  plan([]);
  expect(plans()).toMatchObject([{ completed: 1 }, { steps: [] }]);
  plan([{ content: "next", status: "pending" }]);
  expect(plans()).toMatchObject([{ completed: 1 }, { steps: [{ title: "next" }] }]);
  plan([]);
  expect(plans()).toMatchObject([{ completed: 1 }, { steps: [] }]);
});

it.each(["dsh", "antigravity"] as const)("respects checklist switches without discarding %s history", (runtime) => {
  const { id, core, plans } = setup(runtime);
  const t = runtime === "dsh" ? new DshTranscript(core, id) : new AntigravityTranscript(core, id);
  const publish = (content: string) => t.update({ sessionUpdate: "plan", entries: [{ content, status: "completed" }] });
  t.openTurn();
  publish("History");
  t.closeTurn("end_turn");
  store.setKv(EXECUTION_PLAN_MODE_KEY, "off");
  t.openTurn();
  publish("Ignored");
  if (runtime === "dsh") t.update({ sessionUpdate: "tool_call", title: "todo_write", toolCallId: "native", rawInput: { todos: [{ content: "Ignored", status: "pending" }] }, status: "completed" });
  expect(plans()).toMatchObject([{ steps: [{ title: "History" }] }]);
  t.closeTurn("end_turn");
  store.setKv(EXECUTION_PLAN_MODE_KEY, "required");
  t.openTurn();
  publish("New");
  expect(plans()).toMatchObject([{ steps: [{ title: "History" }] }, { steps: [{ title: "New" }] }]);
});

it("does not suppress a new DSH todo_write after clearing the previous turn via ACP", () => {
  const { id, core, plans } = setup("dsh");
  const t = new DshTranscript(core, id);
  t.openTurn();
  t.update({ sessionUpdate: "plan", entries: [{ content: "Old", status: "completed" }] });
  t.closeTurn("end_turn");
  t.openTurn();
  t.update({ sessionUpdate: "plan", entries: [] });
  t.update({ sessionUpdate: "tool_call", title: "todo_write", toolCallId: "new", rawInput: { todos: [{ content: "New", status: "pending" }] }, status: "completed" });
  expect(plans()).toMatchObject([{ completed: 1 }, { steps: [] }, { steps: [{ title: "New" }] }]);
});

it("lets native ACP take over an AMO card in place and clear it", () => {
  const { id, core, plans } = setup("antigravity");
  const t = new AntigravityTranscript(core, id);
  t.openTurn();
  const prior = core.appendItem(id, { type: "tool", kind: "plan", name: "update_plan", input: "→ Fallback", summary: "0/1 已完成", status: "completed" }, { method: "session_update_plan", ...t.turnRef() });
  t.update({ sessionUpdate: "plan", entries: [{ content: "Native", status: "in_progress" }] });
  expect(store.getItem(prior.id)).toMatchObject({ raw: { method: "plan" }, input: "→ Native" });
  t.update({ sessionUpdate: "plan", entries: [] });
  expect(plans()).toMatchObject([{ steps: [] }]);
});

it("keeps DSH todo_write snapshots readable after a tool result and ignores failed updates", () => {
  const { id, core, plans } = setup("dsh");
  const t = new DshTranscript(core, id);
  t.openTurn();
  for (const status of ["completed", "failed"]) {
    t.update({ sessionUpdate: "tool_call", title: "todo_write", toolCallId: status });
    t.update({ sessionUpdate: "tool_call_update", toolCallId: status, rawInput: { todos: [{ content: "检查\n○ 备注", status: "in_progress" }] }, rawOutput: "done", status });
  }
  expect(plans()).toMatchObject([{ steps: [{ title: "检查 ○ 备注", status: "in-progress" }] }]);
  t.update({ sessionUpdate: "plan", entries: [{ content: "Native", status: "completed" }] });
  t.update({ sessionUpdate: "tool_call", title: "todo_write", toolCallId: "late", rawInput: { todos: [{ content: "old", status: "pending" }] }, status: "completed" });
  expect(plans().at(-1)).toMatchObject({ completed: 1, steps: [{ title: "Native" }] });
});

it("merges Claude task receipts by native id and respects rejected changes, deletion and list refresh", () => {
  const tasks = new ClaudeTaskPlan();
  const update = (taskId: string, status: string, success = true) => tasks.apply("TaskUpdate", { taskId, status }, { taskId, success, updatedFields: ["status"] }, "");
  tasks.apply("TaskCreate", {}, { task: { id: "7", subject: "Read" } }, "");
  tasks.apply("TaskCreate", {}, { task: { id: "2", subject: "Verify" } }, "");
  expect(update("7", "completed", false)).toBeUndefined();
  expect(update("2", "in_progress")?.input).toBe("○ Read\n→ Verify");
  expect(update("7", "completed")?.summary).toBe("1/2 已完成");
  expect(update("2", "deleted")?.input).toBe("✓ Read");
  expect(tasks.apply("TaskList", {}, { tasks: [{ id: "8", subject: "Review", status: "pending" }] }, "")?.input).toBe("○ Review");
  expect(update("8", "deleted")?.summary).toBe("0/0 已完成");
});

it("imports Claude terminal receipts without inventing ids or accepting errors", () => {
  const { id, core, plans } = setup("claude");
  const receipt = (id: string, name: string, input: unknown, content: string, is_error = false) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } },
  ];
  importTranscript(core, id, undefined, [
    ...receipt("a", "TaskCreate", { subject: "Inspect" }, "Task #3 created successfully: Inspect"),
    ...receipt("b", "TaskUpdate", { taskId: "3", status: "completed" }, "Updated task #3 status"),
    ...receipt("c", "TaskCreate", { subject: "Skip" }, "Task #8 created successfully: Skip", true),
  ]);
  expect(plans()).toMatchObject([{ completed: 0 }, { completed: 1 }]);
});
