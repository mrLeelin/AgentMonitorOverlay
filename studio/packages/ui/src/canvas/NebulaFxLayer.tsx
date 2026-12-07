import { useEffect, useRef, type RefObject } from "react";

interface NebulaFxLayerProps {
  viewportRef: RefObject<HTMLDivElement | null>;
  worldRef: RefObject<HTMLDivElement | null>;
  view: { x: number; y: number; k: number };
  animate: boolean;
  /** Re-sync cached SVG path tracks whenever graph layout or flow states change. */
  revision: string;
}

interface Shockwave {
  x: number;
  y: number;
  r: number;
  maxR: number;
  color: string;
  alpha: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  size: number;
  color: string;
}

interface TrackEntry {
  path: SVGPathElement;
  length: number;
  state: string;
  direction?: string;
  color: string;
  dimmed: boolean;
}

const MAX_ACTIVE_TRACKS = 48;
const MAX_SPARKS = 84;
const MAX_SHOCKWAVES = 14;

/**
 * Resolves an actual Canvas2D-safe rgb()/rgba() string from a rendered DOM/SVG element.
 * Reading custom properties like `--flow-color` directly can return unresolved `light-dark(...)`
 * expressions that Canvas2D silently rejects (falling back to black).
 */
function resolvedStrokeColor(el: Element, fallback: string): string {
  const s = getComputedStyle(el).stroke;
  return s && s !== "none" && !s.includes("light-dark(") ? s : fallback;
}

function resolvedMasterColor(card: HTMLElement): string {
  const accent = card.querySelector<HTMLElement>(".canvas-card-accent");
  const bg = accent ? getComputedStyle(accent).backgroundColor : "";
  if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" && !bg.includes("light-dark(")) return bg;
  const border = getComputedStyle(card).borderTopColor;
  return border && border !== "rgba(0, 0, 0, 0)" && !border.includes("light-dark(") ? border : "#8b5cf6";
}

/**
 * Kinetic Biolume (星云脉冲) 60fps Canvas FX overlay rendered in viewport pixel space and synchronized
 * to the canvas pan/zoom transform. Automatically suspends when flow animation is off, reduced-motion
 * is active, the tab is hidden, or there are no active streams/masters to animate.
 */
export function NebulaFxLayer({ viewportRef, worldRef, view, animate, revision }: NebulaFxLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    const world = worldRef.current;
    if (!canvas || !viewport || !world) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!animate || reducedMotion?.matches) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = viewport.clientWidth;
    let height = viewport.clientHeight;
    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = viewport.clientWidth;
      height = viewport.clientHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(viewport);

    const collectTracks = (): TrackEntry[] => {
      const result: TrackEntry[] = [];
      const groups = world.querySelectorAll<SVGGElement>(".canvas-task-flow");
      for (const g of groups) {
        if (result.length >= MAX_ACTIVE_TRACKS) break;
        const st = g.dataset.state ?? "";
        const dir = g.dataset.direction;
        if (!dir && st !== "waiting") continue;
        const path = g.querySelector<SVGPathElement>(".canvas-flow-track");
        if (!path) continue;
        const length = path.getTotalLength();
        if (length < 14) continue;
        const color = resolvedStrokeColor(path, st === "returned" ? "#ff4d79" : st === "submitted" ? "#a78bfa" : st === "waiting" ? "#fbbf24" : "#2dd4bf");
        const dimmed = !!g.closest(".management-dimmed, .nebula-dimmed");
        result.push({ path, length, state: st, direction: dir, color, dimmed });
      }
      return result;
    };

    const collectMasterCenters = (): Array<{ x: number; y: number; color: string }> => {
      const masters = world.querySelectorAll<HTMLElement>('.canvas-card[data-role="master"][data-status="running"]');
      const out: Array<{ x: number; y: number; color: string }> = [];
      for (const card of masters) {
        const x = (parseFloat(card.style.left) || 0) + card.offsetWidth / 2;
        const y = (parseFloat(card.style.top) || 0) + card.offsetHeight / 2;
        out.push({ x, y, color: resolvedMasterColor(card) });
      }
      return out;
    };

    const tracks = collectTracks();
    const masters = collectMasterCenters();
    if (tracks.length === 0 && masters.length === 0) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ro.disconnect();
      return;
    }

    const shockwaves: Shockwave[] = [];
    const sparks: Spark[] = [];
    let simTime = 0;
    let lastBeat = -1.9;
    let lastNow = performance.now();
    let raf = 0;
    let resyncTick = 0;

    const spawnBurst = (x: number, y: number, color: string) => {
      if (sparks.length > MAX_SPARKS - 6) return;
      for (let i = 0; i < 6; i++) {
        const ang = (Math.PI * 2 * i) / 6 + Math.random() * 0.55;
        const spd = 34 + Math.random() * 62;
        sparks.push({ x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 1, size: 1.7 + Math.random() * 1.5, color });
      }
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (document.hidden || reducedMotion?.matches) {
        lastNow = now;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      simTime += dt;

      // Refresh dimmed & resolved theme colors periodically (handles theme toggle or hover without restarting RAF).
      resyncTick++;
      if (resyncTick % 12 === 0) {
        for (const t of tracks) {
          t.dimmed = !!t.path.closest(".management-dimmed, .nebula-dimmed");
          t.color = resolvedStrokeColor(t.path, t.color);
        }
      }

      const { x: vx, y: vy, k } = viewRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.translate(vx, vy);
      ctx.scale(k, k);

      // Periodic synaptic heartbeat shockwave radiating from active master/root lead cards.
      if (masters.length > 0 && simTime - lastBeat >= 2.5) {
        lastBeat = simTime;
        for (const m of masters) {
          if (shockwaves.length < MAX_SHOCKWAVES) {
            shockwaves.push({ x: m.x, y: m.y, r: 18, maxR: 195, color: m.color, alpha: 0.72 });
          }
        }
      }

      // 1. Render V5 plasma comet streams & waiting barriers along active paths.
      for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i]!;
        const { path, length, state, direction, color, dimmed } = track;
        const alphaScale = dimmed ? 0.14 : 1;

        if (state === "waiting" && !direction) {
          const gateDist = length * 0.80;
          const gp = path.getPointAtLength(gateDist);
          const gp2 = path.getPointAtLength(Math.min(length, gateDist + 2));
          const ang = Math.atan2(gp2.y - gp.y, gp2.x - gp.x);

          // Bouncing amber pulse approaching the waiting gate.
          const phase = (simTime * 0.56 + i * 0.23) % 1;
          const bounceT = phase < 0.72 ? (phase / 0.72) * 0.76 : 0.76 - ((phase - 0.72) / 0.28) * 0.14;
          const bp = path.getPointAtLength(length * bounceT);

          ctx.save();
          ctx.globalAlpha = 0.88 * alphaScale;
          ctx.translate(gp.x, gp.y);
          ctx.rotate(ang);
          ctx.strokeStyle = color;
          ctx.lineWidth = 2.8;
          ctx.shadowColor = color;
          ctx.shadowBlur = 12;
          ctx.beginPath();
          ctx.moveTo(0, -10);
          ctx.lineTo(0, 10);
          ctx.stroke();
          ctx.restore();

          ctx.save();
          ctx.globalAlpha = 0.94 * alphaScale;
          ctx.fillStyle = color;
          ctx.shadowColor = color;
          ctx.shadowBlur = 10;
          ctx.beginPath();
          ctx.arc(bp.x, bp.y, 3.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
          continue;
        }

        if (!direction) continue;
        const isRev = direction === "reverse";
        const packets = length > 180 ? 3 : 2;
        const speed = 0.46;

        for (let p = 0; p < packets; p++) {
          const u = (simTime * speed + p / packets + i * 0.17) % 1;
          const prevU = ((simTime - dt) * speed + p / packets + i * 0.17) % 1;
          const dist = isRev ? length * (1 - u) : length * u;
          const head = path.getPointAtLength(dist);

          if (u < prevU && !dimmed) {
            const targetPt = isRev ? path.getPointAtLength(0) : path.getPointAtLength(length);
            spawnBurst(targetPt.x, targetPt.y, color);
          }

          // Tapered glowing plasma comet tail (11 steps, matching V5 Kinetic Biolume)
          const trailSteps = 11;
          for (let s = trailSteps; s >= 1; s--) {
            const td = isRev ? Math.min(length, dist + s * 5.2) : Math.max(0, dist - s * 5.2);
            const tp = path.getPointAtLength(td);
            ctx.fillStyle = color;
            ctx.globalAlpha = (1 - s / (trailSteps + 1)) * 0.66 * alphaScale;
            ctx.beginPath();
            ctx.arc(tp.x, tp.y, 3.4 * (1 - s / 13), 0, Math.PI * 2);
            ctx.fill();
          }

          // Bright glowing plasma head + outer bloom
          ctx.save();
          ctx.globalAlpha = alphaScale;
          ctx.shadowColor = color;
          ctx.shadowBlur = 18;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(head.x, head.y, 4.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(head.x, head.y, 2.7, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      // 2. Update & draw synaptic shockwave rings.
      for (let i = shockwaves.length - 1; i >= 0; i--) {
        const sw = shockwaves[i]!;
        sw.r += dt * (sw.maxR * 0.92);
        sw.alpha -= dt * 0.56;
        if (sw.alpha <= 0 || sw.r >= sw.maxR) {
          shockwaves.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = Math.max(0, sw.alpha);
        ctx.strokeStyle = sw.color;
        ctx.shadowColor = sw.color;
        ctx.shadowBlur = 10;
        ctx.lineWidth = 1.9;
        ctx.beginPath();
        ctx.arc(sw.x, sw.y, sw.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // 3. Update & draw impact sparks.
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i]!;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.life -= dt * 2.1;
        if (sp.life <= 0) {
          sparks.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = Math.max(0, sp.life);
        ctx.fillStyle = sp.color;
        ctx.shadowColor = sp.color;
        ctx.shadowBlur = 9;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * sp.life, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [animate, revision, viewportRef, worldRef]);

  return <canvas ref={canvasRef} className="canvas-nebula-fx" aria-hidden="true" />;
}
