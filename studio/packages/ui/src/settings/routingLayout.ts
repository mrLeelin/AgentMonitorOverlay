export type Point = { x: number; y: number };
export type Size = { w: number; h: number };
export type Layout = Record<string, Point>;
export type RoutingItem = { id: string; kind: "model" | "bot" | "pool" } | { id: string; kind: "behavior"; target: string; behaviorId: string };
export type MeasuredItem = RoutingItem & Size;
export type View = Point & { scale: number };

export const behaviorKey = (id: string) => `behavior:${id}`;

// Arrange the model cards toward the middle and fan their behaviors outward. Never use screen order as dispatch order.
export function arrangeRouting(items: readonly MeasuredItem[], saved: Layout = {}): Layout {
  const models = items.filter(it => it.kind === "model");
  const pool = items.filter(it => it.kind === "pool");
  const bots = items.filter(it => it.kind === "bot");
  const half = Math.ceil(models.length / 2);
  const sides = [models.slice(0, half), [...pool, ...models.slice(half), ...bots]];
  const layout: Layout = Object.create(null);
  const placed: Array<Point & Size> = [];
  for (const item of items) {
    if (!Object.hasOwn(saved, item.id)) continue;
    const p = saved[item.id]!;
    layout[item.id] = p;
    placed.push({ ...p, w: item.w, h: item.h });
  }
  function place(item: MeasuredItem, preferred: Point) {
    if (layout[item.id]) return layout[item.id]!;
    const p = { ...preferred };
    // Existing hand-placed cards (including old model-only layouts) keep their exact coordinates.
    for (;;) {
      const hit = placed.find(b => p.x < b.x + b.w + 12 && p.x + item.w + 12 > b.x && p.y < b.y + b.h + 12 && p.y + item.h + 12 > b.y);
      if (!hit) break;
      p.y = hit.y + hit.h + 16;
    }
    placed.push({ ...p, w: item.w, h: item.h });
    return layout[item.id] = p;
  }

  const clusters = sides.map(side => side.map(card => {
    const leaves = items.filter(it => it.kind === "behavior" && it.target === card.id);
    const gap = leaves.length === 2 ? 74 : leaves.length <= 5 ? 38 : 18;
    const fan = leaves.reduce((sum, it) => sum + it.h + gap, -gap);
    return { card, leaves, fan, gap, height: Math.max(card.h, fan) };
  }));
  const heights = clusters.map(side => side.reduce((sum, c) => sum + c.height + 42, -42));
  const full = Math.max(465, ...heights);
  clusters.forEach((side, index) => {
    const spare = full - heights[index]!;
    let top = side.length === 1 ? spare / 2 : spare * .16;
    side.forEach(({ card, leaves, fan, gap, height }, i) => {
      const shift = (i % 2) * 45;
      const root = place(card, { x: index ? 321 + shift : shift, y: top + (height - card.h) / 2 });
      let y = root.y + (card.h - fan) / 2;
      leaves.forEach((leaf, n) => {
        const offset = 48 + ((n + i) % 2) * 34;
        const x = index ? root.x + card.w + offset : root.x - leaf.w - offset;
        place(leaf, { x, y: y + (leaves.length === 1 && card.kind === "model" ? 55 : 0) });
        y += leaf.h + gap;
      });
      top += height + 42 + spare * .68 / Math.max(1, side.length - 1);
    });
  });
  return layout;
}

export function fitRouting(items: readonly MeasuredItem[], layout: Layout, viewport: Size): View {
  const left = Math.min(...items.map(it => layout[it.id]!.x));
  const top = Math.min(...items.map(it => layout[it.id]!.y));
  const w = Math.max(...items.map(it => layout[it.id]!.x + it.w)) - left;
  const h = Math.max(...items.map(it => layout[it.id]!.y + it.h)) - top;
  const scale = Math.min(1.15, Math.max(1, viewport.w - 64) / w, Math.max(1, viewport.h - 104) / h);
  return { x: (viewport.w - w * scale) / 2 - left * scale, y: (viewport.h - 56 - h * scale) / 2 - top * scale, scale };
}

export function zoomRouting(view: View, next: number, pivot: Point): View {
  const scale = Math.max(.08, Math.min(2.6, next));
  const factor = 1 - scale / view.scale;
  return { scale, x: view.x + (pivot.x - view.x) * factor, y: view.y + (pivot.y - view.y) * factor };
}

type Box = Point & Size;
const center = (box: Box) => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

function port(box: Box, to: Point, pill: boolean) {
  const c = center(box);
  const dx = to.x - c.x, dy = to.y - c.y;
  const horizontal = Math.abs(dx) * box.h >= Math.abs(dy) * box.w || (pill && Math.abs(dx) > box.w / 2 + 30);
  const limit = (d: number, edge: number) => Math.sign(d) * Math.min(Math.abs(d), Math.max(0, edge / 2 - 22));
  if (horizontal) return {
    x: c.x + Math.sign(dx) * box.w / 2, y: c.y + (pill ? 0 : limit(dy * box.w / (2 * Math.max(1, Math.abs(dx))), box.h)),
    nx: Math.sign(dx), ny: 0,
  };
  return { x: c.x + limit(dx * box.h / (2 * Math.abs(dy)), box.w), y: c.y + Math.sign(dy) * box.h / 2, nx: 0, ny: Math.sign(dy) };
}

export function routingWire(card: Box, behavior: Box) {
  const from = port(card, center(behavior), false), to = port(behavior, center(card), true);
  const pull = Math.min(145, Math.max(26, Math.hypot(from.x - to.x, from.y - to.y) * .45));
  const path = `M${from.x} ${from.y} C${from.x + from.nx * pull} ${from.y + from.ny * pull} ${to.x + to.nx * pull} ${to.y + to.ny * pull} ${to.x} ${to.y}`;
  return { from, to, path };
}
