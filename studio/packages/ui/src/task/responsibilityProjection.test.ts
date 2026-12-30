import { describe, expect, it } from "vitest";
import type { ResponsibilityChain, ResponsibilityInteraction, ResponsibilityNode } from "@amo-studio/protocol";
import { responsibilityBranches, workStatus } from "./responsibilityProjection.js";

const actor = (id: string) => ({ id, name: "同名机器人" });
const node = (id: string, lead = false): ResponsibilityNode => ({
  id, title: "同名工作", project: "界面", lead, bot: actor("a"), column: "doing", status: "等待进展", updatedAt: "2026-12-30", pending: 0,
});
const group = { kind: "group" as const, id: "g", label: "工作组" };
const main: ResponsibilityChain = { rootId: "root", origin: group, contact: group, nodes: [node("root", true), { ...node("managed", true), parentId: "root" }, { ...node("child"), parentId: "managed", pending: 1 }], actions: [] };
const ask = (id: string, from: string, to: string, parentId?: string): ResponsibilityInteraction => ({
  id, createdAt: "2026-12-30", groupId: "g", text: "核对入口", recipient: actor(to), sender: actor(from), parentId, status: "待回复",
});
describe("outer responsibility projection", () => {
  it("keeps managed work private, binds repeated contacts to real requests, and counts an assignment once", () => {
    const jobs = [main, ...["second", "third", "fourth"].map(id => ({ ...main, rootId: id, nodes: [node(id)] }))];
    const assignment = { ...ask("request1", "a", "b"), workId: "second" };
    const tree = responsibilityBranches(jobs, [assignment, assignment, ask("request2", "b", "a", assignment.id)]);
    expect([...tree.rows.values()].filter(r => r.work)).toHaveLength(4);
    expect(tree.rows.has("managed")).toBe(false);
    expect(tree.rows.has("child")).toBe(false);
    expect(tree.rows.get("second")?.parent).toBe("request:request1");
    expect(tree.rows.get("request:request2")?.parent).toBe("request:request1");
    expect(tree.rows.get("root")?.parent).toBe("bot:group:g:a");
    expect(tree.rows.get("request:request1")?.parent).toBe("bot:group:g:a");
  });
  it("retains real approvals on hidden children and does not infer relationships from a bot name", () => {
    expect(workStatus({ ...main, actions: [{ taskId: "child", revision: "r", request: { kind: "decision", decision: { id: "d", sessionId: "s", question: "确认吗", detail: "", options: [], createdAt: "2026-12-30" } } }] })).toBe("等你处理 1");
    const { rows, children } = responsibilityBranches([], [ask("x", "a", "b", "y"), ask("y", "b", "a", "x")]);
    expect(rows.size).toBe(2);
    expect(children.get(undefined)).toHaveLength(1);
  });
});
