import { describe, expect, it } from "vitest";
import type { Task } from "@amo-studio/protocol";
import { classifyRadarCard, computeEdgeBeacons, computeMinimapLayout, isRectInViewport, minimapPointToWorld, type RadarItem } from "./radar.js";

function task(partial: Partial<Task> = {}): Task {
  return {
    id: "t1",
    topicId: "top1",
    title: "测试任务",
    column: "doing",
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
    ...partial,
  } as Task;
}

describe("canvas status radar", () => {
  it("classifies running, review, submitted, and ignores done/archived cards", () => {
    expect(classifyRadarCard({ task: task(), status: "running" })).toEqual({ kind: "running", subLabel: "运行中" });
    expect(classifyRadarCard({ task: task(), status: "awaiting-review" })).toEqual({ kind: "review", subLabel: "待审阅" });
    expect(classifyRadarCard({ task: task(), status: "awaiting-answer" })).toEqual({ kind: "review", subLabel: "等你回答" });
    expect(classifyRadarCard({ task: task(), status: "idle", deliveryLabel: "已提交 · 待验收" })).toEqual({ kind: "review", subLabel: "已提交 · 待验收" });
    expect(classifyRadarCard({ task: task(), status: "idle", flowState: "blocked", deliveryLabel: "验收受阻" })).toEqual({ kind: "review", subLabel: "验收受阻" });
    expect(classifyRadarCard({ task: task({ column: "review" }), status: "completed" })).toEqual({ kind: "review", subLabel: "待审阅" });
    expect(classifyRadarCard({ task: task({ column: "done" }), status: "completed" })).toBeNull();
    expect(classifyRadarCard({ task: task({ archivedAt: "2026-12-16T01:00:00Z" }), status: "running" })).toBeNull();
  });

  it("detects viewport visibility and clusters nearby off-screen beacons of the same kind", () => {
    const view = { x: 0, y: 0, k: 1 };
    const area = { w: 1000, h: 700 };
    expect(isRectInViewport({ x: 100, y: 100, w: 200, h: 90 }, view, area)).toBe(true);
    expect(isRectInViewport({ x: 1400, y: 200, w: 200, h: 90 }, view, area)).toBe(false);

    const items: RadarItem[] = [
      { nodeId: "n1", taskId: "t1", title: "卡A", kind: "review", subLabel: "待审阅", rect: { x: 1500, y: 300, w: 200, h: 90 }, inView: false },
      { nodeId: "n2", taskId: "t2", title: "卡B", kind: "review", subLabel: "待你验收", rect: { x: 1550, y: 360, w: 200, h: 90 }, inView: false },
      { nodeId: "n3", taskId: "t3", title: "卡C", kind: "running", subLabel: "运行中", rect: { x: -400, y: 300, w: 200, h: 90 }, inView: false },
      { nodeId: "n4", taskId: "t4", title: "视野内", kind: "running", subLabel: "运行中", rect: { x: 300, y: 300, w: 200, h: 90 }, inView: true },
    ];
    const beacons = computeEdgeBeacons(items, view, area, { minimapOpen: true });
    expect(beacons).toHaveLength(2);
    const reviewCluster = beacons.find((b) => b.kind === "review");
    const runningCluster = beacons.find((b) => b.kind === "running");
    expect(reviewCluster?.items).toHaveLength(2);
    expect(reviewCluster!.x).toBeGreaterThan(area.w / 2);
    expect(runningCluster?.items).toHaveLength(1);
    expect(runningCluster!.x).toBeLessThan(area.w / 2);
  });

  it("maps minimap coordinates back to world space accurately", () => {
    const rects = [
      { x: 0, y: 0, w: 200, h: 100 },
      { x: 1000, y: 600, w: 200, h: 100 },
    ];
    const layout = computeMinimapLayout(rects, 210, 128);
    const mx = layout.offX + (500 - layout.minX) * layout.scale;
    const my = layout.offY + (300 - layout.minY) * layout.scale;
    const world = minimapPointToWorld(mx, my, layout);
    expect(world.x).toBeCloseTo(500, 3);
    expect(world.y).toBeCloseTo(300, 3);
  });
});
