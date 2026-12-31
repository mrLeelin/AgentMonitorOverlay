import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { CircleHelp, Hand, LayoutDashboard, Maximize2, Minimize2, Minus, MousePointer2, Plus, Scan, Undo2 } from "lucide-react";
import { arrangeRouting, fitRouting, routingWire, zoomRouting, type Layout, type MeasuredItem, type Point, type RoutingItem, type Size, type View } from "./routingLayout.js";

export type CanvasItem = RoutingItem & { tone: string; content: ReactNode };

type Drag = { pointer: number; start: Point } & (
  | { kind: "pan"; origin: View }
  | { kind: "select"; base: Set<string> }
  | { kind: "move"; base: Set<string>; layout: Layout; button: HTMLButtonElement | null; moved?: Layout; behavior?: { id: string; target: string } }
);

function read(key: string): Layout {
  try {
    const entries = Object.entries<Point>(JSON.parse(localStorage.getItem(key) ?? "{}"));
    return Object.fromEntries(entries.filter(([, p]) => Number.isFinite(p?.x) && Number.isFinite(p?.y)));
  } catch { return {}; }
}

function tool(name: string, click: () => void, icon: ReactNode, pressed?: boolean, disabled = false) {
  return <button type="button" aria-label={name} title={name} aria-pressed={pressed} onClick={click} disabled={disabled}>{icon}</button>;
}

export function RoutingCanvas({ groupId, items, wide, toggle, assign, help }: {
  groupId: string; items: CanvasItem[]; wide: boolean; toggle(): void; assign(behaviorId: string, target: string): void; help(): void;
}) {
  const key = "amo.routing.layout." + groupId;
  const canvas = useRef<HTMLDivElement>(null);
  const [fixed, setFixed] = useState(() => read(key));
  const [history, setHistory] = useState<Layout[]>([]);
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const [front, setFront] = useState("");
  const [focus, setFocus] = useState("");
  const [over, setOver] = useState("");
  const [pan, setPan] = useState(false);
  const space = useRef(false);
  const [size, setSize] = useState<Size & { nodes: Record<string, Size> }>({ w: 0, h: 0, nodes: {} });
  const [selected, setSelected] = useState(new Set<string>());
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const drag = useRef<Drag | null>(null);
  const signature = JSON.stringify(items.map(it => it.id).sort());
  useLayoutEffect(() => {
    const el = canvas.current!;
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(".rg-node"));
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight, nodes: Object.fromEntries(nodes.map(n => [n.dataset.id, { w: n.offsetWidth, h: n.offsetHeight }])) });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    nodes.forEach(n => observer.observe(n));
    measure();
    return () => observer.disconnect();
  }, [signature]);

  useLayoutEffect(() => {
    const el = canvas.current!;
    function wheel(e: WheelEvent) {
      if (!e.deltaY || (e.target as Element).closest(".effort-picker, .effort-trigger, select, .rg-tools")) return;
      e.preventDefault();
      if (drag.current) return;
      const rect = el.getBoundingClientRect();
      setView(v => zoomRouting(v, v.scale * Math.exp(-Math.max(-180, Math.min(180, e.deltaY)) * .0016), { x: e.clientX - rect.x, y: e.clientY - rect.y }));
    }
    function keydown(e: KeyboardEvent) {
      if (e.code === "Space" && el.matches(":hover") && e.target instanceof Element && !e.target.closest("button:focus-visible, input, textarea, select, dialog, [contenteditable]")) {
        e.preventDefault();
        space.current = true;
        el.dataset.space = "";
      }
    }
    function release() { space.current = false; delete el.dataset.space; }
    function keyup(e: KeyboardEvent) { if (e.code === "Space") release(); }
    el.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", release);
    return () => {
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", release);
    };
  }, []);

  const nodes: MeasuredItem[] = items.map(it => ({ ...it, ...(size.nodes[it.id] ?? { w: 230, h: 125 }) }));
  const positions = arrangeRouting(nodes, fixed);
  const bounds = Object.fromEntries(nodes.map(n => [n.id, { ...positions[n.id]!, w: n.w, h: n.h }]));
  const previous = useRef("");
  useLayoutEffect(() => {
    if (!size.w || !size.h || items.some(it => !size.nodes[it.id])) return;
    const members = JSON.stringify([size.w, size.h, signature]);
    if (previous.current === members) return;
    previous.current = members;
    // Freeze coordinates before changing a route. Only an explicit auto-arrange should move the other nodes.
    setFixed(positions);
    setView(fitRouting(nodes, positions, size));
  });

  function save(layout: Layout) {
    setFixed(layout);
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* In-memory layout still works. */ }
  }
  function remember(layout: Layout) { setHistory(old => [...old.slice(-29), layout]); }
  function arrange() {
    const next = arrangeRouting(nodes);
    remember(positions);
    save(next);
    setView(fitRouting(nodes, next, size));
    setSelected(new Set());
  }
  function undo() {
    const last = history.at(-1);
    if (!last) return;
    const next = arrangeRouting(nodes, last);
    save(next);
    setHistory(history.slice(0, -1));
    setView(fitRouting(nodes, next, size));
  }
  function zoom(scale: number) {
    setView(zoomRouting(view, scale, { x: size.w / 2, y: size.h / 2 }));
  }

  function startDrag(e: PointerEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (!e.isPrimary || drag.current || e.button > 1 || target.closest(".rg-tools, .effort-picker, [popover]")) return;
    const start = { x: e.clientX, y: e.clientY };
    const id = target.closest<HTMLElement>(".rg-node")?.dataset.id;
    const append = e.ctrlKey || e.metaKey || e.shiftKey;
    const pointer = e.pointerId;
    if (e.button === 1 || space.current || pan) {
      e.stopPropagation();
      drag.current = { kind: "pan", start, pointer, origin: view };
    } else if (id) {
      setFront(id);
      const button = target.closest<HTMLButtonElement>(".rg-behavior, .rg-model-btn");
      if (!button && target.closest("button, input, select, label, [role=slider]")) return;
      const base = append || selected.has(id) ? new Set(selected) : new Set<string>();
      if (append && base.delete(id)) { setSelected(base); return; }
      base.add(id);
      setSelected(base);
      const item = items.find(it => it.id === id)!;
      const behavior = item.kind === "behavior" && base.size === 1 ? { id: item.behaviorId, target: item.target } : undefined;
      drag.current = { kind: "move", start, pointer, base, layout: positions, button: append ? null : button, behavior };
    } else {
      const base = append ? selected : new Set<string>();
      setSelected(base);
      drag.current = { kind: "select", start, pointer, base };
    }
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.dataset.drag = drag.current.kind;
    e.currentTarget.setPointerCapture(pointer);
  }

  // A coalesced final move may only arrive on pointerup. Use its coordinates for both placement and reassignment.
  function updateDrag(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const dx = e.clientX - d.start.x, dy = e.clientY - d.start.y;
    if (d.kind === "pan") {
      setView({ ...d.origin, x: d.origin.x + dx, y: d.origin.y + dy });
    } else if (d.kind === "move") {
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      const next = { ...d.layout };
      for (const id of d.base) {
        const p = d.layout[id];
        if (p) next[id] = { x: p.x + dx / view.scale, y: p.y + dy / view.scale };
      }
      d.moved = next;
      setFixed(next);
      if (d.behavior) {
        const target = document.elementsFromPoint(e.clientX, e.clientY).find(el => el.matches(".rg-node[data-target], .rg-tools") && e.currentTarget.contains(el));
        const id = target?.getAttribute("data-id") ?? "";
        setOver(id);
        return id;
      }
    } else {
      const rect = e.currentTarget.getBoundingClientRect();
      const left = Math.min(d.start.x, e.clientX) - rect.left;
      const top = Math.min(d.start.y, e.clientY) - rect.top;
      const moved = Math.hypot(dx, dy) >= 3;
      setBox(moved ? { left, top, width: Math.abs(dx), height: Math.abs(dy) } : null);
      const next = new Set(d.base);
      if (moved) for (const { id, w, h } of nodes) {
        const p = positions[id]!;
        const x = view.x + p.x * view.scale, y = view.y + p.y * view.scale;
        if (x < left + Math.abs(dx) && x + w * view.scale > left && y < top + Math.abs(dy) && y + h * view.scale > top) next.add(id);
      }
      setSelected(next);
    }
  }
  function finish(pointer: number, e?: PointerEvent<HTMLDivElement>) {
    const d = drag.current, el = canvas.current;
    if (!d || !el || d.pointer !== pointer) return;
    const target = e && updateDrag(e);
    drag.current = null;
    if (el.hasPointerCapture(pointer)) el.releasePointerCapture(pointer);
    delete el.dataset.drag;
    setBox(null); setOver(""); setFocus("");
    if (!e) {
      if (d.kind === "move") setFixed(d.layout);
      if (d.kind === "pan") setView(d.origin);
      return;
    }
    if (d.kind !== "move") return;
    if (!d.moved) { d.button?.click(); return; }
    if (target && d.behavior) {
      setFixed(d.layout);
      if (target !== d.behavior.target) assign(d.behavior.id, target);
    } else {
      remember(d.layout); save(d.moved);
    }
  }

  const linked = new Set([focus]);
  const wires = items.flatMap(it => {
    if (it.kind !== "behavior" || !bounds[it.target]) return [];
    return [{ id: it.id, tone: it.tone, ...routingWire(bounds[it.target]!, bounds[it.id]!) }];
  });
  const ports = new Map(wires.map(wire => [wire.id, wire.to]));
  for (const it of items) if (it.kind === "behavior" && (it.target === focus || it.id === focus)) {
    linked.add(it.id); linked.add(it.target);
  }
  return <div className="rg-canvas" role="region" aria-label="派工画布" ref={canvas} tabIndex={0} data-pan={pan}
    style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${Math.max(12, 23 * view.scale)}px ${Math.max(12, 23 * view.scale)}px` }}
    onPointerDownCapture={startDrag} onPointerMove={updateDrag} onPointerUp={e => finish(e.pointerId, e)}
    onLostPointerCapture={e => { if (e.target === e.currentTarget) finish(e.pointerId); }}
    onPointerCancel={e => finish(e.pointerId)}
    onKeyDown={e => {
      if (e.key === "Escape" && drag.current) { e.stopPropagation(); finish(drag.current.pointer); return; }
      if (e.target !== e.currentTarget || !selected.size || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const next = { ...positions };
      for (const id of selected) {
        const p = positions[id];
        if (p) next[id] = { x: p.x + (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0), y: p.y + (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0) };
      }
      if (!e.repeat) remember(positions);
      save(next);
    }}>
    <div className="rg-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}>
      <svg className="rg-wires" aria-hidden="true">
        {wires.map(({ id, tone, path, from }) => (
          <g key={id} data-tone={tone} data-faded={!!focus && !linked.has(id)}>
            <path d={path} /><circle cx={from.x} cy={from.y} r={4} />
          </g>
        ))}
      </svg>
      {items.map(it => {
        const p = positions[it.id]!;
        const port = ports.get(it.id);
        return <div className="rg-node" key={it.id} data-id={it.id} data-tone={it.tone} data-target={it.kind !== "behavior" ? "" : undefined}
          data-selected={selected.has(it.id)} data-over={over === it.id} data-lit={linked.has(it.id)}
          onPointerEnter={() => { if (!drag.current) setFocus(it.id); }} onPointerLeave={() => setFocus("")}
          style={{ zIndex: front === it.id ? 3 : selected.has(it.id) ? 2 : 1, transform: `translate(${p.x}px, ${p.y}px)` }}>
          {it.content}
          {port && <i className="rg-port" aria-hidden="true" style={{ left: port.x - p.x, top: port.y - p.y }} />}
        </div>;
      })}
    </div>
    {box && <div className="rg-marquee" style={box} />}
    <div className="rg-tools rg-help">{tool("操作说明", help, <CircleHelp />)}<span>拖节点摆放 · 拖到模型上改派</span></div>
    <div className="rg-tools rg-dock">
      {tool("选择与框选", () => setPan(false), <MousePointer2 />, !pan)}
      {tool("平移画布", () => setPan(true), <Hand />, pan)}
      <i />
      {tool("自动排列", arrange, <LayoutDashboard />)}
      {tool("撤销布局调整", undo, <Undo2 />, undefined, !history.length)}
      <i />
      {tool(wide ? "收起画布" : "展开画布", toggle, wide ? <Minimize2 /> : <Maximize2 />)}
    </div>
    <div className="rg-tools rg-zoom">
      {tool("缩小", () => zoom(view.scale - .1), <Minus />)}
      {tool("恢复原始比例", () => zoom(1), Math.round(view.scale * 100) + "%")}
      {tool("放大", () => zoom(view.scale + .1), <Plus />)}
      <i />
      {tool("查看全部", () => setView(fitRouting(nodes, positions, size)), <Scan />)}
    </div>
  </div>;
}
