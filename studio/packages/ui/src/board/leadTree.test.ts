import { describe, expect, it } from "vitest";
import type { Session, Task } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { buildRootLeadSummaries, leadBucketOf, leadHeadline } from "./leadTree.js";

const task = (id: string, overrides: Partial<Task> = {}): Task => ({
  id,
  title: `任务 ${id}`,
  workspaceId: "ws-1",
  topicId: "topic-1",
  column: "doing",
  createdAt: "2026-12-14T10:00:00Z",
  updatedAt: "2026-12-14T10:00:00Z",
  archivedAt: null,
  ...overrides,
});

const session = (id: string, taskId: string, status: Session["status"]): Session => ({
  ...exampleSessions[0]!,
  id,
  taskId,
  topicId: null,
  workspaceId: "ws-1",
  runtime: "codex",
  profileId: "p-1",
  kind: "main",
  parentId: null,
  title: `会话 ${id}`,
  status,
  options: {},
  createdAt: "2026-12-14T10:00:00Z",
  updatedAt: "2026-12-14T10:00:00Z",
  archivedAt: null,
});

describe("board leadTree aggregation", () => {
  it("folds sub-leads and execution cards under root lead, excludes sub-leads from denominator, and includes completionArchived", () => {
    const root = task("root", { lead: true, column: "doing" });
    const sub1 = task("sub-1", { lead: true, managerTaskId: "root", title: "UI 预制体" });
    const sub2 = task("sub-2", { lead: true, managerTaskId: "root", title: "商城逻辑" });
    const w1 = task("w-1", { managerTaskId: "sub-1", column: "doing" });
    const w2 = task("w-2", { managerTaskId: "sub-2", column: "doing" });
    const w3 = task("w-3", { managerTaskId: "sub-2", column: "review" });
    const w4 = task("w-4", { managerTaskId: "root", column: "todo" });
    const wArchivedDone = task("w-5", { managerTaskId: "sub-1", column: "done", archivedAt: "2026-12-14T11:00:00Z", completionArchived: true });
    const standalone = task("solo", { column: "doing" });
    const emptyRoot = task("empty-root", { lead: true, column: "todo" });

    const visible = [root, sub1, sub2, w1, w2, w3, w4, standalone, emptyRoot];
    const all = [...visible, wArchivedDone];
    const sessions = [
      session("s-root", "root", "idle"),
      session("s-w1", "w-1", "running"),
      session("s-w2", "w-2", "awaiting-answer"),
    ];

    const { summaries, foldedIds } = buildRootLeadSummaries(visible, all, sessions);

    // Empty root lead stays an ordinary card.
    expect(summaries.has("empty-root")).toBe(false);
    expect(summaries.has("root")).toBe(true);

    // Sub-leads and managed workers are folded; root and standalone stay visible.
    expect([...foldedIds].sort()).toEqual(["sub-1", "sub-2", "w-1", "w-2", "w-3", "w-4"]);

    const summary = summaries.get("root")!;
    // 5 leaf execution cards (w-1..w-5), excluding sub-1 and sub-2.
    expect(summary.counts).toEqual({
      total: 5,
      blocked: 1,
      doing: 1,
      review: 1,
      todo: 1,
      done: 1,
      activeRunning: 1,
    });

    // Blocked bubbles up into headline even when root session itself is idle.
    expect(summary.headline.tone).toBe("blocked");
    expect(summary.headline.text).toContain("1 张子卡阻塞");

    // Sidebar groups: sub-2 (blocked) comes first, then sub-1 (doing), then direct (todo).
    expect(summary.groups.map((g) => g.id)).toEqual(["sub-2", "sub-1", "__direct__"]);
    expect(summary.groups[0]!.topBucket).toBe("blocked");
    expect(summary.groups[1]!.topBucket).toBe("doing");
    expect(summary.groups[2]!.topBucket).toBe("todo");
  });

  it("never shows false idle when root is idle but child workers are running", () => {
    const root = task("root", { lead: true, column: "doing" });
    const hl = leadHeadline(root, [session("s-root", "root", "idle")], {
      total: 10,
      blocked: 0,
      doing: 3,
      review: 1,
      todo: 2,
      done: 4,
      activeRunning: 2,
    });
    expect(hl.tone).toBe("doing");
    expect(hl.pulse).toBe(true);
    expect(hl.text).toBe("子卡执行中 · 2 运行中");
  });

  it("classifies decision-pending or error workers into blocked bucket", () => {
    const t = task("w-err", { column: "doing" });
    expect(leadBucketOf(t, [session("s1", "w-err", "error")]).bucket).toBe("blocked");
    expect(leadBucketOf(t, [session("s2", "w-err", "idle")], 2).bucket).toBe("blocked");
    expect(leadBucketOf(task("w-done", { column: "done" }), []).bucket).toBe("done");
  });
});
