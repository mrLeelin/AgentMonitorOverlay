import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionItem, TaskResult } from "@amo-studio/protocol";
import { Store } from "./store.js";
import { assignmentOf, closeDispatchRound, dispatchHistory, observeDispatch, recordDispatch, saveAssignment } from "./task-dispatch-route.js";

let store: Store;
beforeEach(() => { store = new Store(":memory:"); });
afterEach(() => store.close());

it("keeps old raw assignments and isolates delivered supplemental instructions, retries and owners by result id", () => {
  const taskId = "w";
  const first = { taskId, id: "r1" } as TaskResult;
  const second = { taskId, id: "r2" } as TaskResult;
  saveAssignment(store, taskId, "派工原文");
  expect(dispatchHistory(store, taskId)).toBeUndefined();
  closeDispatchRound(store, first, { name: "甲" });
  for (const purpose of ["inquiry", "work", "reopen"] as const) {
    store.putRelay({ id: purpose, text: "原文-" + purpose, fromSessionId: "m", fromTaskId: "manager", toTaskId: taskId, state: "delivered", purpose, createdAt: "1", decidedAt: "1" });
    const item = { id: "i-relay-" + purpose, sessionId: "s", type: "user", text: "不应展示的运行时指令" } as const;
    for (const delivery of ["held", "unsent", "expired"] as const) observeDispatch(store, { ...item, delivery } as SessionItem);
    observeDispatch(store, item as SessionItem);
    observeDispatch(store, item as SessionItem);
  }
  recordDispatch(store, taskId, { id: "retry", kind: "retry", attempt: 2, at: "2" });
  closeDispatchRound(store, first, { name: "不应覆盖" });
  closeDispatchRound(store, second, { name: "乙" });
  recordDispatch(store, taskId, { id: "n", kind: "notice", at: "3" }, first.id);
  const history = dispatchHistory(store, taskId)!;
  expect(history.rounds.r1).toEqual({ bot: { name: "甲" }, events: [{ id: "n", kind: "notice", at: "3" }] });
  expect(history.rounds.r2).toMatchObject({ bot: { name: "乙" }, events: [{ kind: "work", text: "原文-work" }, { kind: "reopen", text: "原文-reopen" }, { kind: "retry", attempt: 2 }] });
  expect(history.pending).toEqual([]);
  expect(JSON.stringify(history)).not.toContain("运行时指令");
  expect(assignmentOf(store, taskId)).toBe("派工原文");
});
