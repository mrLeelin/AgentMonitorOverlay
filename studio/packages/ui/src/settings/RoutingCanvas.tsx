import { Children, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { IconPlus } from "../chat/icons.js";

type Point = { x: number; y: number };
type Layout = Record<string, Point>;
type View = Point & { scale: number };
const width = 280;
const gap = 16;
const home: View = { x: gap, y: gap, scale: 1 };

function read(key: string): Layout {
  try {
    const entries = Object.entries<Point>(JSON.parse(localStorage.getItem(key) ?? "{}"));
    return Object.fromEntries(entries.filter(([, p]) => Number.isFinite(p?.x) && Number.isFinite(p?.y)));
  } catch { return {}; }
}

export function RoutingCanvas({ groupId, ids, add, wide, toggle, children }: {
  groupId: string; ids: string[]; add: () => void; wide: boolean; toggle: () => void; children: ReactNode;
}) {
  const key = "amo.routing.layout." + groupId;
  const canvas = useRef<HTMLDivElement>(null);
  const [fixed, setFixed] = useState(() => read(key));
  const [view, setView] = useState(home);
  const [front, setFront] = useState("");
  const [size, setSize] = useState({ w: 0, h: 0, heights: {} as Record<string, number> });
  const [selected, setSelected] = useState(new Set<string>());
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const drag = useRef<
    | { kind: "pan"; start: Point; origin: View }
    | { kind: "select"; start: Point; base: Set<string> }
    | { kind: "move"; start: Point; base: Set<string>; layout: Layout; moved?: Layout }
    | null>(null);
  const signature = JSON.stringify(ids);
  useLayoutEffect(() => {
    const el = canvas.current!;
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(".rg-node"));
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight, heights: Object.fromEntries(nodes.map(n => [n.dataset.id, n.offsetHeight])) });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    nodes.forEach(n => observer.observe(n));
    measure();
    return () => observer.disconnect();
  }, [signature]);

  // Before the first move, pack short columns first. Manual placements stay attached to lane IDs across order changes.
  const columns = Math.max(1, Math.min(ids.length, Math.floor((size.w - gap) / (width + gap))));
  const bottoms = Array<number>(columns).fill(0);
  const positions: Layout = Object.create(null);
  for (const id of ids) {
    if (!Object.hasOwn(fixed, id)) continue;
    const p = positions[id] = fixed[id]!;
    bottoms.forEach((bottom, i) => {
      const x = i * (width + gap);
      if (Math.abs(x - p.x) < width + gap) bottoms[i] = Math.max(bottom, p.y + (size.heights[id] ?? 250) + gap);
    });
  }
  for (const id of ids) {
    if (positions[id]) continue;
    const col = bottoms.indexOf(Math.min(...bottoms));
    positions[id] = { x: col * (width + gap), y: bottoms[col]! };
    bottoms[col] = bottoms[col]! + (size.heights[id] ?? 250) + gap;
  }
  function save(layout: Layout) {
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* Keep the in-memory layout. */ }
  }
  function fit(layout: Layout) {
    const left = Math.min(...ids.map(id => layout[id]!.x));
    const top = Math.min(...ids.map(id => layout[id]!.y));
    const w = Math.max(...ids.map(id => layout[id]!.x + width)) - left;
    const h = Math.max(...ids.map(id => layout[id]!.y + (size.heights[id] ?? 250))) - top;
    const scale = Math.min(1, (size.w - 2 * gap) / w, (size.h - 2 * gap) / h);
    setView({ x: (size.w - w * scale) / 2 - left * scale, y: (size.h - h * scale) / 2 - top * scale, scale });
  }
  const previous = useRef("");
  useLayoutEffect(() => {
    if (!size.w || ids.some(id => !size.heights[id])) return;
    const members = JSON.stringify([size.w, size.h, ...[...ids].sort()]);
    if (previous.current === members) return;
    // Keep drop targets near the pool when there is already room for every card.
    if (!Object.keys(fixed).length && size.w >= width + gap * 2 && Math.max(...bottoms) + gap <= size.h) setView(home);
    else fit(positions);
    previous.current = members;
  });

  function zoom(scale: number) {
    scale = Math.min(1.6, Math.max(.25, scale));
    const factor = 1 - scale / view.scale;
    setView({ scale, x: view.x + (size.w / 2 - view.x) * factor, y: view.y + (size.h / 2 - view.y) * factor });
  }

  // Electron can coalesce the last move. Always apply the release coordinates before losing capture and saving.
  function updateDrag(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - d.start.x, dy = e.clientY - d.start.y;
    if (d.kind === "pan") {
      setView({ ...d.origin, x: d.origin.x + dx, y: d.origin.y + dy });
    } else if (d.kind === "move") {
      if (!d.moved && !dx && !dy) return;
      const next = { ...d.layout };
      for (const id of d.base) {
        const p = d.layout[id];
        if (p) next[id] = { x: p.x + dx / view.scale, y: p.y + dy / view.scale };
      }
      d.moved = next;
      setFixed(next);
    } else {
      const el = e.currentTarget;
      const rect = el.getBoundingClientRect();
      const left = Math.min(d.start.x, e.clientX) - rect.left - el.clientLeft;
      const top = Math.min(d.start.y, e.clientY) - rect.top - el.clientTop;
      const moved = Math.hypot(dx, dy) >= 3;
      setBox(moved ? { left, top, width: Math.abs(dx), height: Math.abs(dy) } : null);
      const next = new Set(d.base);
      if (moved) for (const id of ids) {
        const p = positions[id]!;
        const x = view.x + p.x * view.scale, y = view.y + p.y * view.scale;
        if (x < left + Math.abs(dx) && x + width * view.scale > left &&
          y < top + Math.abs(dy) && y + size.heights[id]! * view.scale > top) next.add(id);
      }
      setSelected(next);
    }
  }

  return <>
    <div className="rg-board-head">
      <h3 id="rg-board-title" className="rg-section-title">派工画布 <span className="rg-count">中键平移 · 左键框选 · 拖卡头移动</span></h3>
      <div className="rg-ops">
        <button type="button" className="btn-ghost small" aria-label="缩小" onClick={() => zoom(view.scale - .1)}>−</button>
        <button type="button" className="btn-ghost small" title="恢复原始比例" onClick={() => zoom(1)}>{Math.round(view.scale * 100)}%</button>
        <button type="button" className="btn-ghost small" aria-label="放大" onClick={() => zoom(view.scale + .1)}>＋</button>
        <button type="button" className="btn-ghost small" onClick={() => fit(positions)}>查看全部</button>
        <button type="button" className="btn-ghost small" onClick={toggle}>{wide ? "收起画布" : "展开画布"}</button>
        <button type="button" className="btn-ghost small" onClick={() => { setFixed({}); save({}); setView(home); }}>自动排列</button>
        <button type="button" className="btn-primary small" title="同一型号可使用不同档位" onClick={add}><IconPlus />添加模型列</button>
      </div>
    </div>
    <div className="rg-canvas" ref={canvas}
      onChangeCapture={e => {
        if ((e.target as HTMLElement).closest(".rg-order")) {
          setFixed(positions);
          save(positions);
        }
      }}
      style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${20 * view.scale}px ${20 * view.scale}px` }}
      onPointerDownCapture={e => {
        if (!e.isPrimary || (e.button !== 0 && e.button !== 1)) return;
        const start = { x: e.clientX, y: e.clientY };
        const target = e.target as HTMLElement;
        const id = target.closest<HTMLElement>(".rg-node")?.dataset.id;
        const append = e.ctrlKey || e.metaKey || e.shiftKey;
        if (e.button === 1) {
          e.stopPropagation();
          drag.current = { kind: "pan", start, origin: view };
        } else if (id) {
          setFront(id);
          if (!target.closest(".rg-lane-head") || target.closest("button, input, select, label, [role=slider], [draggable=true]")) return;
          const base = append || selected.has(id) ? new Set(selected) : new Set<string>();
          if (append && base.delete(id)) {
            setSelected(base);
            return;
          }
          base.add(id);
          setSelected(base);
          drag.current = { kind: "move", start, base, layout: positions };
        } else {
          const base = append ? selected : new Set<string>();
          setSelected(base);
          drag.current = { kind: "select", start, base };
        }
        e.preventDefault();
        e.currentTarget.dataset.drag = drag.current.kind;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={updateDrag}
      onPointerUp={updateDrag}
      onLostPointerCapture={e => {
        if (e.target !== e.currentTarget) return;
        if (drag.current?.kind === "move" && drag.current.moved) save(drag.current.moved);
        delete e.currentTarget.dataset.drag;
        setBox(null);
        drag.current = null;
      }}>
      {Children.toArray(children).map((child, i) => {
        const id = ids[i]!;
        const p = positions[id]!;
        return <div className="rg-node" key={id} data-id={id} data-selected={selected.has(id)} style={{ width, zIndex: front === id ? 2 : selected.has(id) ? 1 : 0,
          transform: `translate(${view.x + p.x * view.scale}px,${view.y + p.y * view.scale}px) scale(${view.scale})` }}>{child}</div>;
      })}
      {box && <div className="rg-marquee" style={box} />}
    </div>
  </>;
}
