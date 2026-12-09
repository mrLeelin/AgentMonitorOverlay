import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { showToast } from "../lib/toast.js";
import { copyImage } from "./copyImage.js";

export type ZoomedImage = {
  /** What the <img> loads. */
  url: string;
  /** Its name, shown at the top of the overlay. */
  name: string;
  /** The file it is, when there is one: 在查看器中打开 / 在资源管理器中显示 act on it. */
  open?: () => void;
  reveal?: () => void;
};

type Size = { w: number; h: number };
type Point = { x: number; y: number };
type View = Point & { scale: number | null };

const MIN = 0.1;
const MAX = 8;
const FIT: View = { scale: null, x: 0, y: 0 };

function limitOffset(offset: Point, stage: Size, natural: Size, scale: number): Point {
  const x = Math.max(0, (natural.w * scale - stage.w) / 2);
  const y = Math.max(0, (natural.h * scale - stage.h) / 2);
  return { x: Math.min(x, Math.max(-x, offset.x)), y: Math.min(y, Math.max(-y, offset.y)) };
}

/** Direct file previews and images enlarged over a rendered document share the same gestures. */
export function ImageZoom({ image, onClose }: { image: ZoomedImage; onClose?: () => void }) {
  const overlay = !!onClose;
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const bitmap = useRef<HTMLImageElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [view, setView] = useState<View>(FIT);
  const [natural, setNatural] = useState<Size | null>(null);
  const [broken, setBroken] = useState(false);
  const drag = useRef<{ id: number; start: Point; from: Point; beside: boolean; moved: boolean } | null>(null);

  useLayoutEffect(() => {
    const el = stage.current!;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // An overlay gets focus from the document's frame and closes with Escape.
  useEffect(() => {
    if (!onClose) return;
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const fitted = size && natural ? Math.min(1, Math.max(1, size.w - 32) / natural.w, Math.max(1, size.h - 32) / natural.h) : 1;
  const shown = view.scale ?? fitted;
  const offset = size && natural ? limitOffset(view, size, natural, shown) : FIT;
  const canPan = !!(size && natural && (natural.w * shown > size.w || natural.h * shown > size.h));

  useEffect(() => {
    if (!natural || !size) return;
    const el = stage.current!;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - (rect.left + rect.width / 2);
      const y = e.clientY - (rect.top + rect.height / 2);
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setView((previous) => {
        const current = previous.scale ?? fitted;
        const scale = Math.min(MAX, Math.max(Math.min(MIN, fitted), current * factor));
        if (scale === current) return previous;
        const from = limitOffset(previous, size, natural, current);
        // Keep the image point under the pointer in place, except where the image still fits.
        const ratio = scale / current;
        return { scale, ...limitOffset({ x: x + (from.x - x) * ratio, y: y + (from.y - y) * ratio }, size, natural, scale) };
      });
    };
    // A native non-passive listener lets zoom consume the wheel instead of scrolling the enclosing preview.
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fitted, natural, size]);

  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (!onClose && !canPan)) return;
    drag.current = { id: e.pointerId, start: { x: e.clientX, y: e.clientY }, from: offset, beside: e.target === e.currentTarget, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.start.x;
    const dy = e.clientY - d.start.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    d.moved = true;
    if (canPan && size && natural) setView({ scale: view.scale, ...limitOffset({ x: d.from.x + dx, y: d.from.y + dy }, size, natural, shown) });
  };
  const onUp = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!d.moved && d.beside) onClose?.();
  };

  return (
    <div
      className={overlay ? "iz iz-overlay" : "iz iz-file"}
      ref={box}
      tabIndex={overlay ? -1 : undefined}
      role={overlay ? "dialog" : undefined}
      aria-label={overlay ? `看大图：${image.name}` : undefined}
      onClick={overlay ? (e) => { if (e.target === e.currentTarget) onClose(); } : undefined}
      data-testid={overlay ? "image-zoom" : "file-image-zoom"}
    >
      <div
        className="iz-stage"
        ref={stage}
        data-pan={canPan ? "" : undefined}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onLostPointerCapture={() => { drag.current = null; }}
      >
        {broken ? (
          <div className="iz-broken" role="alert">这张图打不开：{image.name}</div>
        ) : (
          <img
            ref={bitmap}
            className="iz-img"
            src={image.url}
            alt={image.name}
            draggable={false}
            style={natural && size ? { width: natural.w * shown, height: natural.h * shown, transform: `translate(${offset.x}px, ${offset.y}px)` } : { visibility: "hidden" }}
            onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })}
            onError={() => setBroken(true)}
            data-testid={overlay ? "image-zoom-img" : "file-preview-image"}
          />
        )}
      </div>
      {(overlay || natural) && (
        <div className="iz-bar">
          {overlay ? <span className="iz-name" title={image.name}>{image.name}</span> : <span className="iz-file-hint">滚轮缩放 · 放大后可拖动</span>}
          {natural && (
            <span className="iz-size">
              {natural.w} × {natural.h} · {Math.round(shown * 100)}%
            </span>
          )}
          {(!overlay || view.scale !== null) && (
            <button type="button" className="btn-ghost small" disabled={view.scale === null} onClick={() => setView(FIT)}>
              适应窗口
            </button>
          )}
          {natural && (!overlay || view.scale !== 1) && (
            <button type="button" className="btn-ghost small" disabled={shown === 1} onClick={() => setView({ ...FIT, scale: 1 })}>
              原始大小
            </button>
          )}
          {natural && !broken && (
            <button type="button" className="btn-ghost small" data-testid="image-zoom-copy" onClick={() => {
              if (!bitmap.current) return;
              void copyImage(bitmap.current).then(
                () => showToast({ text: "已复制图片" }),
                (err: unknown) => showToast({ text: err instanceof DOMException && err.name === "SecurityError" ? "这张图片的来源限制了复制。" : err instanceof Error ? err.message : "无法复制图片。", error: true }),
              );
            }}>
              复制图片
            </button>
          )}
          {image.open && (
            <button type="button" className="btn-ghost small" onClick={image.open} data-testid="image-zoom-open">
              在查看器中打开
            </button>
          )}
          {image.reveal && (
            <button type="button" className="btn-ghost small" onClick={image.reveal} data-testid="image-zoom-reveal">
              在资源管理器中显示
            </button>
          )}
          {onClose && (
            <button type="button" className="btn-ghost small iz-x" aria-label="关闭" title="关闭（Esc）" onClick={onClose} data-testid="image-zoom-close">
              ×
            </button>
          )}
        </div>
      )}
      {overlay && <div className="iz-hint">Esc 或点旁边关闭 · 滚轮缩放{canPan ? " · 拖动查看" : ""}</div>}
    </div>
  );
}
