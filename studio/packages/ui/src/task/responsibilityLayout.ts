import { dragFrame, fitFrame, type FrameHandle, type DialogLayout } from "../lib/dialogFrame.js";

export type Splitter = "map" | "timeline" | "tree";
export type Handle = FrameHandle | Splitter;
export type Layout = DialogLayout & Partial<Record<"map" | "ratio" | "tree", number>>;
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
  const outer = fitFrame(saved, viewport, limit => ({
    width: 1080, height: Math.min(752, limit.height - (limit.height > 720 ? 24 : 0)),
  }), { width: 430, height: 395 }, full);
  const { width, height } = outer;
  const drawer = withTree && width < 640;
  const minTree = 212, maxTree = Math.max(minTree, drawer ? width - 52 : width - 390);
  const tree = clamp(saved.tree ?? 285, minTree, maxTree);
  const detailWidth = width - (withTree && !drawer ? tree + 9 : 0);
  const compact = detailWidth < 735, minMap = 104, maxMap = Math.max(minMap, height - (compact ? 288 : 253));
  // 初始视图给申请和交付留出更多空间。手动调整的高度仍按实际像素还原。
  const defaultMap = compact ? 126 : clamp(height * .2, 126, 159);
  const map = clamp(saved.map ?? defaultMap, minMap, maxMap);
  const minSide = 294, maxSide = Math.max(minSide, detailWidth - 368);
  const timeline = clamp(detailWidth * (saved.ratio ?? .375), minSide, maxSide);
  return { ...outer, map, timeline, tree, drawer, detailWidth, compact, minMap, maxMap, minSide, maxSide, minTree, maxTree };
}

// Unlike a centred dialog, the opposite edge must stay put when a side or corner moves.
export function dragLayout(saved: Layout, start: Frame, handle: Handle, dx: number, dy: number): Layout {
  if (handle === "map") return { ...saved, map: clamp(start.map + dy, start.minMap, start.maxMap) };
  if (handle === "tree") return { ...saved, tree: clamp(start.tree + dx, start.minTree, start.maxTree) };
  if (handle === "timeline") return { ...saved, ratio: clamp(start.timeline - dx, start.minSide, start.maxSide) / start.detailWidth };
  return dragFrame(saved, start, handle, dx, dy);
}
