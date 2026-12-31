import { describe, expect, it } from "vitest";
import { dragLayout, fitLayout, readLayout } from "./responsibilityLayout.js";

const desktop = { width: 1480, height: 990 };

describe("responsibility window", () => {
  it.each(["n","s","w","e","nw","ne","sw","se"] as const)("resizes %s without moving the opposite edge", edge => {
    const start = fitLayout({}, desktop);
    const result = fitLayout(dragLayout({}, start, edge, 40, 30), desktop);
    expect(result.x).toBe(start.x + (edge.includes("w") ? 40 : 0));
    expect(result.y).toBe(start.y + (edge.includes("n") ? 30 : 0));
    expect(result.x + result.width).toBe(start.x + start.width + (edge.includes("e") ? 40 : 0));
    expect(result.y + result.height).toBe(start.y + start.height + (edge.includes("s") ? 30 : 0));
  });
  it("keeps both panes usable and restores the saved ratio after a compact viewport", () => {
    const start = fitLayout({}, desktop);
    const side = dragLayout({}, start, "timeline", 53, 0);
    const prefs = dragLayout(side, fitLayout(side, desktop), "map", 0, 51);
    const narrow = fitLayout(prefs, { width: 375, height: 420 });
    expect(narrow.compact).toBe(true);
    expect(narrow.width + narrow.x).toBeLessThan(375);
    expect(narrow.map).toBe(narrow.maxMap);
    const restored = fitLayout(prefs, desktop);
    expect(restored.timeline).toBe(start.timeline - 53);
    expect(restored.map).toBe(start.map + 51);
    expect(fitLayout(prefs, desktop, true).width).toBe(restored.maxW);
  });
  it("compacts only the initial diagram and preserves manual heights", () => {
    const initial = fitLayout({}, desktop);
    expect(initial.map).toBe(150);
    expect(fitLayout({}, { width: 680, height: 710 }).map).toBe(126);
    for (const map of [104, 190, 312]) {
      expect(fitLayout(readLayout({ map }), desktop).map).toBe(map);
    }
  });
  it("recovers from invalid storage and clamps extreme movement", () => {
    const prefs = readLayout({ width: "600", height: NaN, ratio: Infinity, dx: 5000, dy: -5000 });
    expect(prefs).toEqual({ dx: 5000, dy: -5000 });
    const start = fitLayout(prefs, desktop);
    expect(start.x + start.width).toBe(desktop.width - start.inset);
    expect(start.y).toBe(start.inset);
    const moved = fitLayout(dragLayout(prefs, start, "move", -5000, 5000), desktop);
    expect(moved.x).toBe(moved.inset);
    expect(moved.y + moved.height).toBe(desktop.height - moved.inset);
  });
  it("sizes the timeline against the space remaining beside the tree", () => {
    const start = fitLayout({}, desktop, false, true);
    expect(start.compact).toBe(false);
    const prefs = dragLayout({}, start, "tree", -53, 0);
    const left = fitLayout(prefs, desktop, false, true);
    expect(left.tree).toBe(start.tree - 53);
    expect(left.detailWidth).toBe(start.detailWidth + 53);
    const both = dragLayout(prefs, left, "timeline", -40, 0);
    expect(fitLayout(both, desktop, false, true).timeline).toBe(left.timeline + 40);
    expect(fitLayout(both, desktop).detailWidth).toBe(start.width);
    expect(fitLayout(both, { width: 760, height: 800 }, false, true).compact).toBe(true);
    const drawer = fitLayout(both, { width: 430, height: 700 }, false, true);
    expect(drawer.drawer).toBe(true);
    expect(drawer.detailWidth).toBe(drawer.width);
  });
});
