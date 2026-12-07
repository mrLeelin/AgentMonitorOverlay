import { expect, it } from "vitest";
import { managementLaneOffset, nebulaDependencyCurve, nebulaManagementCurve } from "./nebula-curves.js";

it("renders a sweeping V5 organic cubic Bezier for clear parent-to-child management edges while matching M...L", () => {
  const from = { x: 150, y: 0, w: 200, h: 100 };
  const to = { x: 0, y: 240, w: 200, h: 100 };
  const d = nebulaManagementCurve(
    [{ x: 250, y: 100 }, { x: 250, y: 170 }, { x: 100, y: 170 }, { x: 100, y: 240 }],
    from,
    to,
    [from, to],
    -18,
  );
  expect(d).toMatch(/^M 232\.0 100\.0 L 232\.0 101\.0 C 232\.0 [\d.]+ 100\.0 [\d.]+ 100\.0 240\.0$/);
});

it("falls back to rounded obstacle-avoiding corridors when a card sits directly in the sweeping curve path", () => {
  const from = { x: 200, y: 0, w: 200, h: 100 };
  const blocker = { x: 180, y: 200, w: 240, h: 140 };
  const to = { x: 200, y: 460, w: 200, h: 100 };
  const d = nebulaManagementCurve(
    [{ x: 300, y: 100 }, { x: 300, y: 116 }, { x: 134, y: 116 }, { x: 134, y: 444 }, { x: 300, y: 444 }, { x: 300, y: 460 }],
    from,
    to,
    [from, blocker, to],
  );
  expect(d).toContain("Q 134.0 116.0");
  expect(d).toContain("Q 134.0 444.0");
});

it("fans out sibling management offsets symmetrically", () => {
  expect(managementLaneOffset(0, 1, 240)).toBe(0);
  const offsets = [0, 1, 2, 3].map((i) => managementLaneOffset(i, 4, 240));
  expect(offsets[0]).toBeCloseTo(-offsets[3]!);
  expect(offsets[1]).toBeCloseTo(-offsets[2]!);
});

it("arches horizontal dependency curves and sweeps vertical dependency curves smoothly", () => {
  const left = { x: 80, y: 200, w: 200, h: 120 };
  const right = { x: 460, y: 200, w: 200, h: 120 };
  const horiz = nebulaDependencyCurve(left, right);
  expect(horiz.d).toMatch(/^M 280\.0 260\.0 Q 370\.0 234\.0 460\.0 260\.0$/);
  expect(horiz.mid).toEqual({ x: 370, y: 247 });

  const top = { x: 100, y: 40, w: 200, h: 120 };
  const bottom = { x: 360, y: 360, w: 200, h: 120 };
  const diag = nebulaDependencyCurve(top, bottom);
  expect(diag.d).toMatch(/^M [\d.]+ 160\.0 C /);
  expect(diag.d.endsWith("360.0")).toBe(true);
});
