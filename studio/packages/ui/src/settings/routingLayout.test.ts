import { describe, expect, it } from "vitest";
import { arrangeRouting, behaviorKey, fitRouting, routingWire, zoomRouting, type MeasuredItem } from "./routingLayout.js";

const nodes: MeasuredItem[] = [
  ...["low", "mid", "high"].map(id => ({ kind: "model" as const, id, w: 230, h: 130 })),
  { kind: "pool", id: "pool", w: 206, h: 62 },
  { kind: "bot", id: "bots", w: 206, h: 62 },
  ...["low", "mid", "mid", "high", "high", "high", "high", "high", "pool"].map((target, i) => ({
    kind: "behavior" as const, target, behaviorId: String(i), id: behaviorKey(String(i)), w: 135 + 9 * i, h: 40,
  })),
];

describe("散点连线", () => {
  it("自动排列把长短不同的行为放在模型外侧，适配视口且节点互不遮挡", () => {
    const layout = arrangeRouting(nodes);
    const view = fitRouting(nodes, layout, { w: 768, h: 600 });
    for (const [index, node] of nodes.entries()) {
      const p = layout[node.id]!;
      expect(view.x + view.scale * p.x).toBeGreaterThanOrEqual(0);
      expect(view.y + view.scale * p.y).toBeGreaterThanOrEqual(0);
      expect(view.x + view.scale * (p.x + node.w)).toBeLessThan(768);
      expect(view.y + view.scale * (p.y + node.h)).toBeLessThan(600 - 56);
      for (const other of nodes.slice(index + 1)) {
        const q = layout[other.id]!;
        expect(p.x + node.w <= q.x || q.x + other.w <= p.x || p.y + node.h <= q.y || q.y + other.h <= p.y).toBe(true);
      }
    }
  });

  it("兼容旧模型坐标，改派和换顺位都不动手摆的位置", () => {
    const low = { x: -700, y: 425 };
    const layout = arrangeRouting(nodes, { low, removed: { x: 0, y: 0 } });
    expect(layout.low).toEqual(low);
    expect(layout.removed).toBeUndefined();
    expect(layout[behaviorKey("0")]!.x).toBeLessThan(low.x);
    const rerouted = nodes.toReversed().map(it => it.kind === "behavior" ? { ...it, target: "bots" } : it);
    expect(arrangeRouting(rerouted, layout)).toEqual(layout);
  });

  it("缩放以指针为中心，连线在水平、垂直及完全重叠时都有效", () => {
    expect(zoomRouting({ x: 40, y: 10, scale: .5 }, 1, { x: 100, y: 80 })).toEqual({ x: -20, y: -60, scale: 1 });
    const card = { x: 0, y: 0, w: 230, h: 130 };
    expect(routingWire(card, { ...card, x: 330 }).from.x).toBe(230);
    expect(routingWire(card, { ...card, y: 250 }).from.y).toBe(130);
    expect(routingWire(card, card).path).not.toMatch(/NaN|Infinity/);
  });
});
