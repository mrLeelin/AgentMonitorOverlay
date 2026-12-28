import type { Id, Rect, SessionStatus, Task } from "@amo-studio/protocol";
import { needsPerson, SESSION_LOOK } from "../lib/status.js";

export type RadarKind = "running" | "review";

export interface RadarClassification {
  kind: RadarKind;
  subLabel: string;
}

export interface RadarItem {
  nodeId: Id;
  taskId: Id;
  title: string;
  kind: RadarKind;
  subLabel: string;
  groupTitle?: string;
  rect: Rect;
  inView: boolean;
}

export interface RadarBeacon {
  id: string;
  kind: RadarKind;
  x: number;
  y: number;
  angleDeg: number;
  items: readonly RadarItem[];
}

export interface CanvasCamera {
  x: number;
  y: number;
  k: number;
}

export interface ViewportSize {
  w: number;
  h: number;
}

export interface MinimapCard {
  id: Id;
  rect: Rect;
  tone: "running" | "review" | "error" | "normal";
}

export interface MinimapLayout {
  minX: number;
  minY: number;
  scale: number;
  offX: number;
  offY: number;
  width: number;
  height: number;
}

/**
 * Classifies a task card for the canvas status radar (2026-12-16).
 * Mirrors TaskCard's visual status rules so the radar counts match what the user sees on cards.
 */
export function classifyRadarCard(input: {
  task: Task;
  status: SessionStatus | null;
  flowState?: string;
  deliveryLabel?: string;
  waitingOn?: string;
}): RadarClassification | null {
  const { task, status, flowState, deliveryLabel, waitingOn } = input;
  if (task.archivedAt) return null;
  if (status === "running") return { kind: "running", subLabel: SESSION_LOOK.running.label };
  if (flowState === "submitted" || flowState === "blocked" || deliveryLabel?.includes("待验收") || deliveryLabel === "待主控验收" || deliveryLabel === "验收受阻" || deliveryLabel === "待你验收") {
    return { kind: "review", subLabel: deliveryLabel || "已提交 · 待验收" };
  }
  if (status && needsPerson(status)) {
    return { kind: "review", subLabel: SESSION_LOOK[status].label };
  }
  if (!waitingOn && !deliveryLabel && task.column === "review" && (!status || status === "idle" || status === "completed")) {
    return { kind: "review", subLabel: "待审阅" };
  }
  return null;
}

/** Whether any meaningful portion of a world-space rect is visible inside the viewport. */
export function isRectInViewport(rect: Rect, view: CanvasCamera, area: ViewportSize): boolean {
  if (area.w <= 0 || area.h <= 0) return true;
  const x1 = rect.x * view.k + view.x;
  const y1 = rect.y * view.k + view.y;
  const x2 = (rect.x + rect.w) * view.k + view.x;
  const y2 = (rect.y + rect.h) * view.k + view.y;
  return x2 > 24 && x1 < area.w - 24 && y2 > 54 && y1 < area.h - 24;
}

/**
 * Projects off-screen active cards onto the safe inner perimeter of the viewport and clusters
 * nearby same-kind beacons so edges stay scannable even with many off-screen cards.
 */
export function computeEdgeBeacons(
  items: readonly RadarItem[],
  view: CanvasCamera,
  area: ViewportSize,
  options: { minimapOpen?: boolean; clusterRadius?: number } = {},
): RadarBeacon[] {
  if (area.w < 160 || area.h < 140) return [];
  const { minimapOpen = false, clusterRadius = 76 } = options;
  const cx = area.w / 2;
  const cy = area.h / 2;
  const padLeft = Math.min(82, area.w * 0.2);
  const padRight = Math.min(92, area.w * 0.2);
  const padTop = Math.min(72, area.h * 0.22);
  const padBottom = Math.min(64, area.h * 0.22);
  const maxRx = Math.max(24, area.w / 2 - padRight);
  const maxLx = Math.max(24, area.w / 2 - padLeft);
  const maxTy = Math.max(24, area.h / 2 - padTop);
  const maxBy = Math.max(24, area.h / 2 - padBottom);

  const raw: { item: RadarItem; x: number; y: number; angleDeg: number }[] = [];
  for (const item of items) {
    if (item.inView) continue;
    const sx = (item.rect.x + item.rect.w / 2) * view.k + view.x;
    const sy = (item.rect.y + item.rect.h / 2) * view.k + view.y;
    const dx = sx - cx;
    const dy = sy - cy;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;

    const tx = dx > 0 ? maxRx / dx : dx < 0 ? -maxLx / dx : Infinity;
    const ty = dy > 0 ? maxBy / dy : dy < 0 ? -maxTy / dy : Infinity;
    const t = Math.min(tx, ty);
    let bx = cx + dx * t;
    let by = cy + dy * t;

    // Keep clear of the bottom-right minimap box when it is open.
    if (minimapOpen && bx > area.w - 236 && by > area.h - 196) {
      if (area.w - bx < area.h - by) by = Math.max(padTop, area.h - 202);
      else bx = Math.max(padLeft, area.w - 242);
    }

    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    raw.push({ item, x: bx, y: by, angleDeg });
  }

  const clusters: { kind: RadarKind; x: number; y: number; angleDeg: number; items: RadarItem[] }[] = [];
  for (const entry of raw) {
    const hit = clusters.find((cl) => cl.kind === entry.item.kind && Math.hypot(cl.x - entry.x, cl.y - entry.y) < clusterRadius);
    if (hit) {
      hit.items.push(entry.item);
      const n = hit.items.length;
      hit.x = (hit.x * (n - 1) + entry.x) / n;
      hit.y = (hit.y * (n - 1) + entry.y) / n;
    } else {
      clusters.push({ kind: entry.item.kind, x: entry.x, y: entry.y, angleDeg: entry.angleDeg, items: [entry.item] });
    }
  }

  return clusters.map((cl) => ({
    id: `${cl.kind}:${cl.items.map((i) => i.nodeId).join(",")}`,
    kind: cl.kind,
    x: cl.x,
    y: cl.y,
    angleDeg: cl.angleDeg,
    items: cl.items,
  }));
}

/** Computes world-to-minimap projection fitting all rects (plus optional viewport rect) with padding. */
export function computeMinimapLayout(rects: readonly Rect[], width: number, height: number, topReserve = 18): MinimapLayout {
  if (!rects.length) {
    return { minX: 0, minY: 0, scale: 0.1, offX: width / 2, offY: topReserve + (height - topReserve) / 2, width, height };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  const pad = 110;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  const availW = Math.max(1, width - 16);
  const availH = Math.max(1, height - topReserve - 10);
  const scale = Math.min(availW / worldW, availH / worldH);
  const offX = (width - worldW * scale) / 2;
  const offY = topReserve + (height - topReserve - worldH * scale) / 2;
  return { minX, minY, scale, offX, offY, width, height };
}

/** Converts a pointer position inside the minimap canvas back into canvas world coordinates. */
export function minimapPointToWorld(mx: number, my: number, layout: MinimapLayout): { x: number; y: number } {
  return {
    x: (mx - layout.offX) / layout.scale + layout.minX,
    y: (my - layout.offY) / layout.scale + layout.minY,
  };
}
