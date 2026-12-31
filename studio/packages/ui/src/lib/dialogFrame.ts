import type { ResizeEdge } from "./dialogSize.js";

export type DialogLayout = Partial<Record<"width" | "height" | "dx" | "dy", number>>;
export type FrameHandle = ResizeEdge | "move";
type Viewport = { width: number; height: number };
type Frame = ReturnType<typeof fitFrame>;
const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(n, max)));

// 只约束当前显示，主窗口恢复大小时沿用上次手动调整的尺寸。
export function fitFrame(saved: DialogLayout, viewport: Viewport, defaults: (limit: Viewport) => Viewport, minimum: Viewport, full = false) {
  const inset = viewport.width < 600 ? 5 : 9;
  const maxW = Math.max(1, viewport.width - inset * 2), maxH = Math.max(1, viewport.height - inset * 2);
  const minW = Math.min(minimum.width, maxW), minH = Math.min(minimum.height, maxH);
  const initial = defaults({ width: maxW, height: maxH });
  const width = full ? maxW : clamp(saved.width ?? initial.width, minW, maxW);
  const height = full ? maxH : clamp(saved.height ?? initial.height, minH, maxH);
  const x = full ? inset : clamp((viewport.width - width) / 2 + (saved.dx ?? 0), inset, viewport.width - inset - width);
  const y = full ? inset : clamp((viewport.height - height) / 2 + (saved.dy ?? 0), inset, viewport.height - inset - height);
  return { x, y, width, height, inset, minW, maxW, minH, maxH, viewport };
}

// Resize from the grabbed edge, holding the other edge still even after a move.
export function dragFrame<T extends DialogLayout>(saved: T, start: Frame, handle: FrameHandle, dx: number, dy: number): T {
  const { x, y, width, height, inset, minW, minH, viewport } = start;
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
