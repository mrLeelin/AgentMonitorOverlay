import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { dragFrame, fitFrame, type DialogLayout, type FrameHandle } from "../lib/dialogFrame.js";
import { readDialogOffset, saveDialogOffset } from "../lib/dialogPlacement.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";

const positionKey = "lead-cmd-modal";
const sizeKey = "amo.dialog.size." + positionKey;
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

function readFrame(): DialogLayout {
  const { x, y } = readDialogOffset(positionKey);
  const layout: DialogLayout = { dx: x, dy: y };
  const size = readStoredJson(sizeKey) as DialogLayout | null;
  for (const key of ["width", "height"] as const) {
    const n = size?.[key];
    if (typeof n === "number" && Number.isFinite(n) && n > 0) layout[key] = n;
  }
  return layout;
}

function saveFrame({ dx = 0, dy = 0, width, height }: DialogLayout) {
  saveDialogOffset(positionKey, { x: dx, y: dy });
  if (width || height) writeStoredJson(sizeKey, { width, height });
  else writeStored(sizeKey, null);
}

type Drag = { id: number; handle: FrameHandle; x: number; y: number; start: ReturnType<typeof fitFrame>; saved: DialogLayout; next?: DialogLayout };

export function useLeadCommandFrame(cancelOpenFlight: () => void) {
  const [saved, setSaved] = useState(readFrame);
  const [area, setArea] = useState(viewport);
  const drag = useRef<Drag | null>(null);
  const frame = fitFrame(saved, area, () => ({ width: Math.min(1240, area.width * .95), height: Math.min(800, area.height * .9) }), { width: 520, height: 400 });
  const { x, y, width, height } = frame;

  function finish(id?: number) {
    const current = drag.current;
    if (!current || (id !== undefined && id !== current.id)) return;
    drag.current = null;
    if (current.next) saveFrame(current.next);
  }

  useLayoutEffect(() => {
    const resize = () => { finish(); setArea(viewport()); cancelOpenFlight(); };
    const blur = () => finish();
    window.addEventListener("resize", resize);
    window.addEventListener("blur", blur);
    return () => {
      finish();
      window.removeEventListener("resize", resize);
      window.removeEventListener("blur", blur);
    };
  }, [cancelOpenFlight]);

  function apply(next: DialogLayout) {
    finish();
    cancelOpenFlight();
    setSaved(next);
    saveFrame(next);
  }

  function grip(handle: FrameHandle) {
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (drag.current || !e.isPrimary || e.button !== 0 || (handle === "move" && (e.target as Element).closest("button"))) return;
        e.preventDefault();
        cancelOpenFlight();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, handle, x: e.clientX, y: e.clientY, start: frame, saved };
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (!d || d.id !== e.pointerId || d.handle !== handle) return;
        d.next = dragFrame(d.saved, d.start, handle, e.clientX - d.x, e.clientY - d.y);
        setSaved(d.next);
      },
      onPointerUp: (e: PointerEvent<HTMLElement>) => finish(e.pointerId),
      onPointerCancel: (e: PointerEvent<HTMLElement>) => finish(e.pointerId),
      onLostPointerCapture: (e: PointerEvent<HTMLElement>) => finish(e.pointerId),
    };
  }

  function keySize(e: KeyboardEvent<HTMLElement>) {
    const step = e.shiftKey ? 48 : 12;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    if (dx || dy) {
      e.preventDefault();
      apply(dragFrame(saved, frame, dx ? "e" : "s", dx, dy));
    }
  }

  return { style: { left: x, top: y, width, height }, grip, keySize, reset: () => apply({}) };
}
