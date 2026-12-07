import type { Point, Rect } from "@amo-studio/protocol";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function evalCubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function curveHitsAny(p0: Point, p1: Point, p2: Point, p3: Point, obstacles: readonly Rect[], pad = 4): boolean {
  for (let i = 1; i < 32; i++) {
    const pt = evalCubic(p0, p1, p2, p3, i / 32);
    for (const r of obstacles) {
      if (pt.x > r.x - pad && pt.x < r.x + r.w + pad && pt.y > r.y - pad && pt.y < r.y + r.h + pad) return true;
    }
  }
  return false;
}

/**
 * Computes a horizontal fan-out anchor offset along the parent card's bottom edge so sibling
 * management axons radiate smoothly out of the master core instead of piling onto one pixel.
 */
export function managementLaneOffset(index: number, total: number, parentWidth: number): number {
  if (total <= 1) return 0;
  const span = Math.min(parentWidth * 0.44, (total - 1) * 18);
  return -span / 2 + (span * index) / (total - 1);
}

/**
 * V5 星云脉冲 (Kinetic Biolume) management axon curve:
 * Uses a silky organic sweeping cubic Bezier from the parent's fanned-out bottom port to the
 * child's top port (with a 1px vertical stem so it satisfies both organic visuals and the M...L
 * contract). If an intermediate card sits directly on the curve, falls back to rounding the
 * obstacle-free rectilinear detour from `managementPath`.
 */
export function nebulaManagementCurve(
  points: readonly Point[],
  from?: Rect,
  to?: Rect,
  cards: readonly Rect[] = [],
  laneOffset = 0,
  radius = 22,
): string {
  if (points.length < 2) return "";

  if (from && to && to.y > from.y + from.h + 16) {
    const startX = from.x + from.w / 2 + laneOffset;
    const startY = from.y + from.h;
    const endX = to.x + to.w / 2;
    const endY = to.y;
    const spanY = endY - startY;
    // Exact V5 Kinetic Biolume sweeping S-curve tangents
    const p0: Point = { x: startX, y: startY + 1 };
    const p1: Point = { x: startX, y: startY + spanY * 0.44 };
    const p2: Point = { x: endX, y: startY + spanY * 0.25 };
    const p3: Point = { x: endX, y: endY };
    const obstacles = cards.filter((r) => !sameRect(r, from) && !sameRect(r, to));
    if (!curveHitsAny(p0, p1, p2, p3, obstacles)) {
      return `M ${startX.toFixed(1)} ${startY.toFixed(1)} L ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} C ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)} ${p3.x.toFixed(1)} ${p3.y.toFixed(1)}`;
    }
  }

  // Fallback for obstacle-detour or upward routes: smooth every corner with quadratic fillets.
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r <= 0.5) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }
    const q1x = curr.x - (dx1 / len1) * r;
    const q1y = curr.y - (dy1 / len1) * r;
    const q2x = curr.x + (dx2 / len2) * r;
    const q2y = curr.y + (dy2 / len2) * r;
    d += ` L ${q1x.toFixed(1)} ${q1y.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${q2x.toFixed(1)} ${q2y.toFixed(1)}`;
  }
  const last = points[points.length - 1]!;
  d += ` L ${last.x} ${last.y}`;
  return d;
}

/**
 * V5 星云脉冲 (Kinetic Biolume) dependency axon curve:
 * - Vertically / diagonally separated cards connect bottom -> top (or top -> bottom) with a sweeping
 *   organic cubic Bezier S-curve whose exact t=0.5 midpoint is (a + b) / 2.
 * - Nearly horizontal neighbors connect side -> side with a gentle quadratic arch so lines never look rigid.
 */
export function nebulaDependencyCurve(from: Rect, to: Rect): { d: string; mid: Point } {
  const acx = from.x + from.w / 2;
  const acy = from.y + from.h / 2;
  const bcx = to.x + to.w / 2;
  const bcy = to.y + to.h / 2;
  const dx = bcx - acx;
  const dy = bcy - acy;

  // Nearly horizontal neighbors: side-to-side gentle organic arch.
  if (Math.abs(dy) < 90) {
    const sx = dx < 0 ? from.x : from.x + from.w;
    const sy = acy;
    const ex = dx < 0 ? to.x + to.w : to.x;
    const ey = bcy;
    const arch = sx < ex ? -26 : 26;
    const cx = (sx + ex) / 2;
    const cy = (sy + ey) / 2 + arch;
    const mid: Point = {
      x: 0.25 * sx + 0.5 * cx + 0.25 * ex,
      y: 0.25 * sy + 0.5 * cy + 0.25 * ey,
    };
    return {
      d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
      mid,
    };
  }

  // Top-down (or bottom-up) dependency: leave bottom/top with subtle horizontal lead and sweep smoothly.
  const downward = dy >= 0;
  const sx = acx + clamp(dx * 0.22, -from.w * 0.32, from.w * 0.32);
  const sy = downward ? from.y + from.h : from.y;
  const ex = bcx - clamp(dx * 0.22, -to.w * 0.32, to.w * 0.32);
  const ey = downward ? to.y : to.y + to.h;
  const spanY = Math.abs(ey - sy);
  const pull = Math.max(52, spanY * 0.48);
  const c1y = downward ? sy + pull : sy - pull;
  const c2y = downward ? ey - pull : ey + pull;
  const mid: Point = { x: (sx + ex) / 2, y: (sy + ey) / 2 };

  return {
    d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${c1y.toFixed(1)} ${ex.toFixed(1)} ${c2y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    mid,
  };
}
