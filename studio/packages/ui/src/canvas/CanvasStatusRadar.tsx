import { useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { Id } from "@amo-studio/protocol";
import { computeMinimapLayout, minimapPointToWorld, type CanvasCamera, type MinimapCard, type RadarBeacon, type RadarItem, type RadarKind, type ViewportSize } from "./radar.js";

const MINIMAP_W = 208;
const MINIMAP_H = 124;

export interface CanvasRadarPillProps {
  worktrees?: ReactNode;
  running: readonly RadarItem[];
  review: readonly RadarItem[];
  cycleIndex: { running: number; review: number };
  selectedTaskId?: Id;
  popoverOpen: boolean;
  spotlight: boolean;
  offsetDown?: boolean;
  onCycle(kind: RadarKind, dir: 1 | -1): void;
  onTogglePopover(): void;
  onToggleSpotlight(): void;
  onLocate(item: RadarItem): void;
  onOpenTask(taskId: Id): void;
}

export function CanvasRadarPill({
  worktrees,
  running,
  review,
  cycleIndex,
  selectedTaskId,
  popoverOpen,
  spotlight,
  offsetDown = false,
  onCycle,
  onTogglePopover,
  onToggleSpotlight,
  onLocate,
  onOpenTask,
}: CanvasRadarPillProps) {
  const total = running.length + review.length;
  const runPos = cycleIndex.running >= 0 && cycleIndex.running < running.length ? `${cycleIndex.running + 1}/${running.length}` : null;
  const revPos = cycleIndex.review >= 0 && cycleIndex.review < review.length ? `${cycleIndex.review + 1}/${review.length}` : null;

  return (
    <div
      className={`canvas-radar${offsetDown ? " is-offset" : ""}`}
      data-testid="canvas-status-radar"
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="canvas-radar-pill" role="toolbar" aria-label="活跃任务定位">
        <div className={`canvas-radar-seg is-running${running.length === 0 ? " is-empty" : ""}`}>
          <button
            type="button"
            className="canvas-radar-main"
            disabled={running.length === 0}
            onClick={() => onCycle("running", 1)}
            title={running.length ? "定位下一张运行中的卡（Alt+1）" : "当前没有运行中的卡"}
            data-testid="radar-cycle-running"
          >
            <span className="canvas-radar-dot" aria-hidden="true" />
            <span>运行中</span>
            <span className="canvas-radar-count" data-testid="radar-running-count">{running.length}</span>
            {runPos && <span className="canvas-radar-pos">{runPos}</span>}
          </button>
          {running.length > 1 && (
            <>
              <button type="button" className="canvas-radar-step" aria-label="上一张运行中" title="上一张" onClick={() => onCycle("running", -1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
              </button>
              <button type="button" className="canvas-radar-step" aria-label="下一张运行中" title="下一张" onClick={() => onCycle("running", 1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
              </button>
            </>
          )}
        </div>

        <div className={`canvas-radar-seg is-review${review.length === 0 ? " is-empty" : ""}`}>
          <button
            type="button"
            className="canvas-radar-main"
            disabled={review.length === 0}
            onClick={() => onCycle("review", 1)}
            title={review.length ? "定位下一张待审阅/待验收的卡（Alt+2）" : "当前没有待审阅的卡"}
            data-testid="radar-cycle-review"
          >
            <span className="canvas-radar-dot" aria-hidden="true" />
            <span>待审阅</span>
            <span className="canvas-radar-count" data-testid="radar-review-count">{review.length}</span>
            {revPos && <span className="canvas-radar-pos">{revPos}</span>}
          </button>
          {review.length > 1 && (
            <>
              <button type="button" className="canvas-radar-step" aria-label="上一张待审阅" title="上一张" onClick={() => onCycle("review", -1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
              </button>
              <button type="button" className="canvas-radar-step" aria-label="下一张待审阅" title="下一张" onClick={() => onCycle("review", 1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
              </button>
            </>
          )}
        </div>

        <span className="canvas-radar-sep" aria-hidden="true" />
        {worktrees}

        <button
          type="button"
          className={`canvas-radar-action${popoverOpen ? " is-active" : ""}`}
          aria-expanded={popoverOpen}
          disabled={total === 0 && !popoverOpen}
          onClick={onTogglePopover}
          title={total ? "展开运行中与待审阅清单" : "当前没有活跃卡片"}
          data-testid="radar-list-toggle"
        >
          <span>清单</span>
          <svg className={popoverOpen ? "is-open" : undefined} viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>

        <button
          type="button"
          className={`canvas-radar-action${spotlight ? " is-spotlight" : ""}`}
          aria-pressed={spotlight}
          onClick={onToggleSpotlight}
          title="聚光灯：压暗已完成和空闲卡，仅突出运行中与待审阅（Alt+F）"
          data-testid="radar-spotlight-toggle"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
          </svg>
          <span>聚光</span>
        </button>
      </div>

      {popoverOpen && (
        <div className="canvas-radar-popover" role="region" aria-label="活跃卡片清单" data-testid="radar-popover">
          <div className="canvas-radar-popover-head">
            <span>活跃卡片快速定位</span>
            <span>单击定位 · 双击打开</span>
          </div>
          {total === 0 ? (
            <div className="canvas-radar-empty">当前专题没有运行中或待审阅的卡片。</div>
          ) : (
            <div className="canvas-radar-sections">
              {([
                { kind: "running" as const, title: "运行中", items: running },
                { kind: "review" as const, title: "待审阅 / 待验收", items: review },
              ]).map((sec) => sec.items.length > 0 && (
                <div key={sec.kind} className="canvas-radar-section">
                  <div className={`canvas-radar-section-title is-${sec.kind}`}>
                    <span className="canvas-radar-dot" aria-hidden="true" />
                    <span>{sec.title}（{sec.items.length}）</span>
                  </div>
                  <div className="canvas-radar-list">
                    {sec.items.map((item) => (
                      <button
                        key={item.nodeId}
                        type="button"
                        className={`canvas-radar-row${selectedTaskId === item.taskId ? " is-selected" : ""}`}
                        onClick={() => onLocate(item)}
                        onDoubleClick={() => onOpenTask(item.taskId)}
                        data-testid="radar-popover-item"
                      >
                        <span className="canvas-radar-row-main">
                          <span className="canvas-radar-row-title">{item.title}</span>
                          <span className="canvas-radar-row-meta">
                            {item.groupTitle ? `${item.groupTitle} · ` : ""}
                            <span className={`is-${sec.kind}`}>{item.subLabel}</span>
                          </span>
                        </span>
                        <span className={`canvas-radar-row-badge${item.inView ? "" : " is-offscreen"}`}>
                          {item.inView ? "视野内" : "视野外"}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function CanvasEdgeBeacons({ beacons, onSelect }: { beacons: readonly RadarBeacon[]; onSelect(beacon: RadarBeacon): void }) {
  if (!beacons.length) return null;
  return (
    <div className="canvas-beacons" aria-label="视野外活跃卡片指引" data-testid="canvas-edge-beacons">
      {beacons.map((b) => {
        const single = b.items.length === 1 ? b.items[0]! : null;
        const label = single
          ? (single.title.length > 10 ? `${single.title.slice(0, 10)}…` : single.title)
          : `${b.items.length} 张${b.kind === "running" ? "运行中" : "待审阅"}`;
        const tip = b.items.map((i) => `${i.title}（${i.subLabel}）`).join("\n");
        return (
          <button
            key={b.id}
            type="button"
            className={`canvas-beacon is-${b.kind}`}
            style={{ left: `${b.x}px`, top: `${b.y}px` }}
            title={tip}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
            onClick={() => onSelect(b)}
            data-testid="canvas-edge-beacon"
            data-kind={b.kind}
          >
            <svg viewBox="0 0 24 24" style={{ transform: `rotate(${b.angleDeg}deg)` }} aria-hidden="true">
              <path d="M5 12h14" />
              <path d="m13 6 6 6-6 6" />
            </svg>
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function CanvasMinimap({
  cards,
  view,
  area,
  spotlight,
  onJump,
}: {
  cards: readonly MinimapCard[];
  view: CanvasCamera;
  area: ViewportSize;
  spotlight: boolean;
  onJump(worldX: number, worldY: number): void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);
  const layout = useMemo(() => computeMinimapLayout(cards.map((c) => c.rect), MINIMAP_W, MINIMAP_H), [cards]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    canvas.width = MINIMAP_W * dpr;
    canvas.height = MINIMAP_H * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MINIMAP_W, MINIMAP_H);

    const style = getComputedStyle(canvas);
    const runningColor = style.getPropertyValue("--nebula-running").trim() || "#34d399";
    const reviewColor = style.getPropertyValue("--nebula-waiting").trim() || "#fbbf24";
    const errorColor = style.getPropertyValue("--nebula-error").trim() || "#f87171";
    const primaryColor = style.getPropertyValue("--primary").trim() || "#5b8cff";
    const mutedColor = style.getPropertyValue("--text-dim").trim() || "#94a3b8";

    for (const c of cards) {
      const x = layout.offX + (c.rect.x - layout.minX) * layout.scale;
      const y = layout.offY + (c.rect.y - layout.minY) * layout.scale;
      const w = Math.max(4.5, c.rect.w * layout.scale);
      const h = Math.max(3.5, c.rect.h * layout.scale);

      ctx.save();
      if (c.tone === "running") {
        ctx.fillStyle = runningColor;
        ctx.shadowColor = runningColor;
        ctx.shadowBlur = 5;
      } else if (c.tone === "review") {
        ctx.fillStyle = reviewColor;
        ctx.shadowColor = reviewColor;
        ctx.shadowBlur = 5;
      } else if (c.tone === "error") {
        ctx.fillStyle = errorColor;
      } else {
        ctx.fillStyle = mutedColor;
        ctx.globalAlpha = spotlight ? 0.16 : 0.34;
      }
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, 1.5);
      else ctx.rect(x, y, w, h);
      ctx.fill();
      ctx.restore();
    }

    if (area.w > 0 && area.h > 0) {
      const vx = -view.x / view.k;
      const vy = -view.y / view.k;
      const vw = area.w / view.k;
      const vh = area.h / view.k;
      const rx = layout.offX + (vx - layout.minX) * layout.scale;
      const ry = layout.offY + (vy - layout.minY) * layout.scale;
      const rw = vw * layout.scale;
      const rh = vh * layout.scale;
      ctx.save();
      ctx.fillStyle = primaryColor;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = primaryColor;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }
  }, [cards, view, area, layout, spotlight]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current || !canvasRef.current) return;
      const rect = canvasRef.current.getBoundingClientRect();
      const pt = minimapPointToWorld(e.clientX - rect.left, e.clientY - rect.top, layout);
      onJump(pt.x, pt.y);
    };
    const onUp = () => { draggingRef.current = false; };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [layout, onJump]);

  const handleDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    const rect = e.currentTarget.getBoundingClientRect();
    const pt = minimapPointToWorld(e.clientX - rect.left, e.clientY - rect.top, layout);
    onJump(pt.x, pt.y);
  };

  return (
    <div
      className="canvas-minimap"
      data-testid="canvas-minimap"
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="canvas-minimap-legend" aria-hidden="true">
        <span>热力小图</span>
        <span className="is-running"><i />运行</span>
        <span className="is-review"><i />待审</span>
      </div>
      <canvas
        ref={canvasRef}
        className="canvas-minimap-canvas"
        style={{ width: MINIMAP_W, height: MINIMAP_H }}
        aria-label="画布状态热力小地图，点击或拖动可快速漫游"
        onMouseDown={handleDown}
      />
    </div>
  );
}
