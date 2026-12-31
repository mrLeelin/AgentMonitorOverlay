import type { ResizeEdge } from "../lib/dialogSize.js";

export type Splitter = "map" | "timeline" | "tree";
export type Handle = ResizeEdge | "move" | Splitter;
export type Layout = Partial<Record<"width" | "height" | "dx" | "dy" | "map" | "ratio" | "tree", number>>;
export type Frame = ReturnType<typeof fitLayout>;
const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(n, max)));

export function readLayout(value: unknown): Layout {
  const result: Layout = {};
  if (value && typeof value === "object") {
    for (const key of ["width", "height", "dx", "dy", "map", "ratio", "tree"] as const) {
      const n = (value as Layout)[key];
      if (typeof n === "number" && Number.isFinite(n)) result[key] = n;
    }
  }
  return result;
}

// A smaller viewport constrains this render only. Restoring the window brings the original proportions back.
export function fitLayout(saved: Layout, viewport: { width: number; height: number }, full = false, withTree = false) {
  const inset = viewport.width < 600 ? 5 : 9;
  const maxW = Math.max(1, viewport.width - inset * 2), maxH = Math.max(1, viewport.height - inset * 2);
  const minW = Math.min(430, maxW), minH = Math.min(395, maxH);
  const width = full ? maxW : clamp(saved.width ?? 1080, minW, maxW);
  const height = full ? maxH : clamp(saved.height ?? Math.min(752, maxH - (maxH > 720 ? 24 : 0)), minH, maxH);
  const x = full ? inset : clamp((viewport.width - width) / 2 + (saved.dx ?? 0), inset, viewport.width - inset - width);
  const y = full ? inset : clamp((viewport.height - height) / 2 + (saved.dy ?? 0), inset, viewport.height - inset - height);
  const drawer = withTree && width < 640;
  const minTree = 212, maxTree = Math.max(minTree, drawer ? width - 52 : width - 390);
  const tree = clamp(saved.tree ?? 285, minTree, maxTree);
  const detailWidth = width - (withTree && !drawer ? tree + 9 : 0);
  const compact = detailWidth < 735, minMap = 104, maxMap = Math.max(minMap, height - (compact ? 288 : 253));
  const map = clamp(saved.map ?? Math.min(compact ? 154 : 194, height * .247), minMap, maxMap);
  const minSide = 294, maxSide = Math.max(minSide, detailWidth - 368);
  const timeline = clamp(detailWidth * (saved.ratio ?? .375), minSide, maxSide);
  return { x, y, width, height, map, timeline, tree, drawer, detailWidth, compact, inset, minW, maxW, minH, maxH, minMap, maxMap, minSide, maxSide, minTree, maxTree, viewport };
}

// Unlike a centred dialog, the opposite edge must stay put when a side or corner moves.
export function dragLayout(saved: Layout, start: Frame, handle: Handle, dx: number, dy: number): Layout {
  const { x, y, width, height, inset, minW, minH, viewport } = start;
  if (handle === "map") return { ...saved, map: clamp(start.map + dy, start.minMap, start.maxMap) };
  if (handle === "tree") return { ...saved, tree: clamp(start.tree + dx, start.minTree, start.maxTree) };
  if (handle === "timeline") return { ...saved, ratio: clamp(start.timeline - dx, start.minSide, start.maxSide) / start.detailWidth };
  const right = viewport.width - inset, bottom = viewport.height - inset;
  const next = { ...saved };
  if (handle === "move" || /[we]/.test(handle)) {
    const left = handle === "move" ? clamp(x + dx, inset, right - width) : handle.includes("w") ? clamp(x + dx, inset, x + width - minW) : x;
    const w = handle === "move" ? width : (handle.includes("e") ? clamp(x + width + dx, x + minW, right) : x + width) - left;
    next.dx = left - (viewport.width - w) / 2;
    if (handle !== "move") next.width = w;
  }
  if (handle === "move" || /[ns]/.test(handle)) {
    const top = handle === "move" ? clamp(y + dy, inset, bottom - height) : handle.includes("n") ? clamp(y + dy, inset, y + height - minH) : y;
    const h = handle === "move" ? height : (handle.includes("s") ? clamp(y + height + dy, y + minH, bottom) : y + height) - top;
    next.dy = top - (viewport.height - h) / 2;
    if (handle !== "move") next.height = h;
  }
  return next;
}
