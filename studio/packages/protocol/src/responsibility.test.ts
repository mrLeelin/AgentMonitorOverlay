import { expect, it } from "vitest";
import type { Task } from "./entities.js";
import { responsibilityForest } from "./responsibility.js";

function task(id: string, parent?: string, changes?: Partial<Task>): Task {
  return { id, title: id, lead: true, workspaceId: "w", topicId: "topic", managerTaskId: parent, createdAt: "", updatedAt: "", archivedAt: null, column: "doing", ...changes };
}

it("resolves nested parallel work from either end, including completed archived evidence", () => {
  const tasks = [task("sub", "root"), task("worker", "sub", { lead: false, workspaceId: "project2" }), task("root"), task("sibling", "root"),
    task("evidence", "sub", { lead: false, archivedAt: "now", completionArchived: true, column: "done" }), task("retired", "sub", { archivedAt: "now" })];
  const graph = responsibilityForest(tasks);
  expect(graph.roots.get("worker")).toBe("root");
  expect(graph.tree("worker").map(t => t.id)).toEqual(["root", "sub", "sibling", "worker", "evidence"]);
  expect(graph.tree("retired")).toEqual([]);
  expect(graph.invalid.size).toBe(0);
});

it("quarantines invalid links without turning a cycle, reference or workspace into ownership", () => {
  const graph = responsibilityForest([task("a", "b"), task("b", "a"), task("child", "b"), task("orphan", "missing"), task("remote", undefined, { remote: {} as Task["remote"] }),
    task("foreign", "remote"), task("ordinary", undefined, { lead: false }), task("invalid", "ordinary"),
    task("root"), task("wrong-topic", "root", { topicId: "other" }), task("self", "self")]);
  for (const id of ["a", "b", "child", "orphan", "foreign", "invalid", "wrong-topic", "self"]) {
    expect(graph.invalid.has(id)).toBe(true);
    expect(graph.tree(id).map(t => t.id)).toEqual([id]);
  }
  expect(graph.tree("remote")).toEqual([]);
  expect(graph.tree("root")).toHaveLength(1);
});

it("does not depend on recursive stack depth", () => {
  const tasks = Array.from({ length: 10000 }, (_, i) => task(String(i), i ? String(i - 1) : undefined)).reverse();
  expect(responsibilityForest(tasks).tree("9999")).toHaveLength(tasks.length);
});
