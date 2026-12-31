import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Minus, Plus, Scan } from "lucide-react";
import { zoomRouting as zoomAt, type View } from "../settings/routingLayout.js";

type Command = "in" | "out" | "fit" | "reset" | "reveal";

export function ResponsibilityMap({ selected, children }: { selected: string; children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLOListElement>(null);
  const command = useRef<(action: Command) => void>(() => {});
  const [percent, setPercent] = useState(100);
  useLayoutEffect(() => {
    const port = viewport.current!, content = world.current!;
    let view: View = { x: 0, y: 0, scale: 1 };
    let auto = true;
    let pan: { id: number; x: number; y: number; start: View } | undefined;
    function apply(next: View) {
      // Keep at least a sliver of the diagram reachable when panning beyond an edge.
      const limit = (v: number, available: number, span: number) => Math.max(Math.min(48, span) - span, Math.min(available - Math.min(48, span), v));
      const x = limit(next.x, port.clientWidth, content.offsetWidth * next.scale);
      const y = limit(next.y, port.clientHeight, content.offsetHeight * next.scale);
      view = { ...next, x, y };
      content.style.transform = `translate(${x}px, ${y}px) scale(${view.scale})`;
      setPercent(Math.round(view.scale * 100));
    }
    function reveal(item = content.querySelector<HTMLElement>('[data-selected="true"]')) {
      if (!item) return;
      const a = item.getBoundingClientRect(), b = port.getBoundingClientRect();
      const dx = a.left < b.left || a.right > b.right ? (b.left + b.right - a.left - a.right) / 2 : 0;
      const dy = a.top < b.top || a.bottom > b.bottom ? (b.top + b.bottom - a.top - a.bottom) / 2 : 0;
      if (dx || dy) apply({ ...view, x: view.x + dx, y: view.y + dy });
    }
    function center(mode: "auto" | "fit" | "reset") {
      const w = content.offsetWidth, h = content.offsetHeight;
      if (!w || !h) return;
      // Keep titles readable on first open. Explicit fit can show a much larger tree.
      const fit = Math.min(1, (port.clientWidth - 20) / w, (port.clientHeight - 14) / h);
      const scale = mode === "reset" ? 1 : Math.max(mode === "fit" ? .08 : .78, fit);
      apply({ scale, x: (port.clientWidth - w * scale) / 2, y: (port.clientHeight - h * scale) / 2 });
      reveal();
    }
    function zoom(factor: number, x: number, y: number) {
      auto = false;
      apply(zoomAt(view, view.scale * factor, { x, y }));
    }
    command.current = action => {
      if (action === "reveal") return reveal();
      auto = false;
      if (action === "reset" || action === "fit") return center(action);
      zoom(action === "in" ? 1.2 : 1 / 1.2, port.clientWidth / 2, port.clientHeight / 2);
    };
    function wheel(e: WheelEvent) {
      if (!e.deltaY) return;
      e.preventDefault();
      e.stopPropagation();
      if (pan) return;
      const rect = port.getBoundingClientRect();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? port.clientHeight : 1);
      zoom(Math.exp(-Math.max(-180, Math.min(180, delta)) * .0016), e.clientX - rect.left, e.clientY - rect.top);
    }
    function down(e: PointerEvent) {
      if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest("button")) return;
      e.preventDefault();
      port.setPointerCapture(e.pointerId);
      pan = { id: e.pointerId, x: e.clientX, y: e.clientY, start: view };
      port.dataset.panning = "true";
    }
    function move(e: PointerEvent) {
      if (pan?.id !== e.pointerId) return;
      auto = false;
      apply({ ...pan.start, x: pan.start.x + e.clientX - pan.x, y: pan.start.y + e.clientY - pan.y });
    }
    function release() { pan = undefined; delete port.dataset.panning; }
    function focus(e: FocusEvent) {
      if (e.target instanceof HTMLElement && e.target.matches(":focus-visible")) reveal(e.target);
    }
    const layout = () => { if (auto) center("auto"); else reveal(); };
    const resize = new ResizeObserver(layout);
    resize.observe(port);
    resize.observe(content);
    layout();
    port.addEventListener("wheel", wheel, { passive: false });
    port.addEventListener("pointerdown", down);
    port.addEventListener("pointermove", move);
    port.addEventListener("lostpointercapture", release);
    port.addEventListener("focusin", focus);
    return () => {
      resize.disconnect();
      port.removeEventListener("wheel", wheel);
      port.removeEventListener("pointerdown", down);
      port.removeEventListener("pointermove", move);
      port.removeEventListener("lostpointercapture", release);
      port.removeEventListener("focusin", focus);
    };
  }, []);
  useLayoutEffect(() => { command.current("reveal"); }, [selected]);

  return <>
    <div ref={viewport} className="rc-map-viewport" aria-label="关系图，滚轮缩放，拖动空白处平移" role="group">
      <ol ref={world} className="rc-map-world">{children}</ol>
    </div>
    <div className="rc-zoom" role="group" aria-label="关系图缩放">
      <button type="button" aria-label="缩小关系图" title="缩小" onClick={() => command.current("out")} disabled={percent <= 8}><Minus size={14}/></button>
      <button type="button" aria-label="恢复原始比例" title="恢复 100% 并定位当前工作" onClick={() => command.current("reset")}>{percent}%</button>
      <button type="button" aria-label="放大关系图" title="放大" onClick={() => command.current("in")} disabled={percent >= 260}><Plus size={14}/></button>
      <button type="button" aria-label="显示完整关系图" title="显示完整关系图" onClick={() => command.current("fit")}><Scan size={14}/></button>
    </div>
  </>;
}
