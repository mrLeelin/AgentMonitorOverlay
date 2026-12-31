import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { BookOpen, Folder, GitFork, ListTree, Maximize2, Minimize2, Network, PanelLeftClose, PanelLeftOpen, PanelTopClose, PanelTopOpen, Waypoints, X } from "lucide-react";
import { Modal } from "../lib/Modal.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { ResponsibilityBranches, type BranchSelection } from "./ResponsibilityBranches.js";
import { dragLayout, fitLayout, readLayout, type Frame, type Handle, type Layout, type Splitter } from "./responsibilityLayout.js";
import "./responsibilityDialog.css";

const layoutKey = "amo.responsibility.layout.v1";
const placementKey = "amo.responsibility.placement";
const edges = ["n", "s", "e", "w", "ne", "nw", "sw", "se"] as const;
type Drag = { pointer: number; x: number; y: number; handle: Handle; start: Frame; before: Layout; next?: Layout };

export function ResponsibilityDialog({ project, description, graph, split, onBack, onClose, children }: {
  project?: string; description: ReactNode; graph?: BranchSelection; split: boolean;
  onBack?: () => void; onClose(): void; children: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  const [left, setLeft] = useState(() => readStored(placementKey) === "left");
  const [full, maximize] = useState(false);
  const [collapsed, collapse] = useState(false);
  const [timelineHidden, setTimelineHidden] = useState(false);
  const [history, showHistory] = useState(false);
  const [saved, setSaved] = useState(() => readLayout(readStoredJson(layoutKey)));
  const drag = useRef<Drag | null>(null);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useLayoutEffect(() => {
    const backdrop = box.current!.parentElement!;
    const measure = () => setViewport({ width: backdrop.clientWidth, height: backdrop.clientHeight });
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(backdrop);
    return () => observer.disconnect();
  }, []);
  const withTree = !!graph && left && !collapsed;
  const frame = fitLayout(saved, viewport, full, withTree);
  const { x, y, width, height, map, tree, timeline, compact, drawer } = frame;
  const folded = !left && (collapsed || height < 359);
  const toggleLabel = (collapsed ? "展开" : "收起") + (left ? "分工树" : "关系图");
  const timelineLabel = timelineHidden ? "展开时间线" : "收起时间线";
  const ToggleIcon = left ? collapsed ? PanelLeftOpen : PanelLeftClose : collapsed ? PanelTopOpen : PanelTopClose;
  function place(side: boolean) {
    setLeft(side);
    collapse(false);
    writeStored(placementKey, side ? "left" : "top");
  }
  function store(next: Layout) {
    setSaved(next);
    writeStoredJson(layoutKey, next);
  }
  function reset(handle?: Handle) {
    if (handle === "timeline") store({ ...saved, ratio: undefined });
    else if (handle === "map" || handle === "tree") store({ ...saved, [handle]: undefined });
    else { store({}); maximize(false); collapse(false); setTimelineHidden(false); }
  }
  function grip(handle: Handle) {
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (drag.current || !e.isPrimary || e.button !== 0 || (handle === "move" && (full || (e.target as Element).closest("button")))) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointer: e.pointerId, handle, x: e.clientX, y: e.clientY, start: frame, before: saved };
        e.currentTarget.dataset.active = "true";
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (!d || d.pointer !== e.pointerId || d.handle !== handle) return;
        d.next = dragLayout(d.before, d.start, handle, e.clientX - d.x, e.clientY - d.y);
        setSaved(d.next);
      },
      onLostPointerCapture(e: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (!d || d.pointer !== e.pointerId || d.handle !== handle) return;
        drag.current = null;
        delete e.currentTarget.dataset.active;
        if (d.next) store(d.next);
      },
    };
  }
  function keySize(e: KeyboardEvent, handle: Handle) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); reset(handle); return; }
    const step = e.shiftKey ? 44 : 12;
    const dx = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
    const dy = e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0;
    if (dx || dy) { e.preventDefault(); store(dragLayout(saved, frame, handle, dx, dy)); }
  }
  const separator = (handle: Splitter, label: string, min: number, max: number) => <div role="separator" className={"rc-divider rc-divider-" + handle}
    aria-label={label} aria-orientation={handle === "map" ? "horizontal" : "vertical"} tabIndex={0}
    aria-valuenow={frame[handle]} aria-valuemin={min} aria-valuemax={max} aria-valuetext={frame[handle] + " 像素"}
    title={"拖动或按方向键调整" + label + "，双击恢复默认"} {...grip(handle)} onKeyDown={e => keySize(e, handle)} onDoubleClick={() => reset(handle)}/>;
  const style = { left: x, top: y, width, height, "--rc-map": map + "px", "--rc-tree": tree + "px", "--rc-timeline": timeline + "px" } as CSSProperties;
  return <Modal movable={false} portal label="责任链" onClose={onClose} className="rc-modal" backdropClassName="rc-backdrop" testId="responsibility-dialog" boxRef={box} style={style}>
    <header className="rc-bar" {...grip("move")} onDoubleClick={e => { if (!(e.target as Element).closest("button")) maximize(!full); }}>
      <GitFork size={18}/><h2>{onBack ? "主控系统" : "责任链"}</h2>
      {!onBack && project && <span className="rc-project" title={project}><Folder size={15}/><span>{project}</span></span>}
      <span className="dim">{description}</span>
      {onBack && <button type="button" className="link-btn" onClick={onBack}>返回责任链</button>}
      {graph && <div className="rc-placement" role="group" aria-label="分工布局">
        <button type="button" aria-label="上方关系图" title="上方关系图" aria-pressed={!left} onClick={() => place(false)}><Network size={15}/><span>上方关系图</span></button>
        <button type="button" aria-label="左侧分工树" title="左侧分工树" aria-pressed={left} onClick={() => place(true)}><ListTree size={16}/><span>左侧分工树</span></button>
      </div>}
      {graph && (left || height >= 359) && <button className="rc-tool" type="button" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}
        title={toggleLabel} aria-label={toggleLabel}><ToggleIcon size={16}/></button>}
      {split && !compact && <button type="button" className="rc-tool rc-toggle-timeline" aria-label={timelineLabel} title={timelineLabel}
        aria-expanded={!timelineHidden} onClick={() => setTimelineHidden(!timelineHidden)}>
        <Waypoints size={15}/><span>{timelineLabel}</span>
      </button>}
      <button type="button" className="rc-tool" aria-label={full ? "还原窗口" : "最大化"} title={full ? "还原窗口" : "最大化"} onClick={() => maximize(!full)}>
        {full ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
      </button>
      <button type="button" className="rc-close" aria-label="关闭责任链" onClick={onClose}><X size={18}/></button>
    </header>
    <div className="rc-panes" data-left={left} data-drawer={drawer}>
      {graph && <div className={left ? "rc-sidebar" : "rc-diagram"} data-folded={folded} hidden={left && collapsed}>
        <ResponsibilityBranches {...graph} mode={left ? "tree" : folded ? "strip" : "map"}
          select={id => { graph.select(id); if (drawer) collapse(true); }}/>
      </div>}
      {withTree && !drawer && separator("tree", "分工树宽度", frame.minTree, frame.maxTree)}
      {graph && !left && !folded && separator("map", "关系图高度", frame.minMap, frame.maxMap)}
      {drawer && <button type="button" className="rc-scrim" aria-label="返回工作详情" onClick={() => collapse(true)}/>}
      <div className="rc-workspace" inert={drawer}>
        {split && compact && <nav className="rc-tabs" aria-label="工作详情">
          <button type="button" aria-pressed={!history} onClick={() => showHistory(false)}><BookOpen size={16}/>交付速览</button>
          <button type="button" aria-pressed={history} onClick={() => showHistory(true)}><Waypoints size={16}/>流转时间线</button>
        </nav>}
        <div className="rc-layout" data-tab={split && compact ? history ? "timeline" : "preview" : undefined}
          data-hide-timeline={split && !compact && timelineHidden || undefined}>
          {children}
          {split && !compact && !timelineHidden && separator("timeline", "时间线宽度", frame.minSide, frame.maxSide)}
        </div>
      </div>
    </div>
    {!full && edges.map(edge => <div key={edge} className="rc-edge" data-edge={edge} {...grip(edge)} onDoubleClick={() => reset()}
      title="拖动调整窗口大小，双击恢复默认" {...(edge === "se" ? { role: "button", tabIndex: 0, "aria-label": "调整责任链窗口大小",
        onKeyDown: (e: KeyboardEvent) => keySize(e, edge) } : {})}/>)}
  </Modal>;
}
