import * as T from "three";
import { afterEach, expect, it, vi } from "vitest";
import { furnish } from "./room.js";
import { outfit } from "./robot.js";

afterEach(() => { vi.unstubAllGlobals(); });

it("保留八款配饰，同色不同人的头饰不串用，换座重建后仍跟随本人", () => {
  // Electron covers the actual paint. Here we inspect the merged geometry and material bindings.
  const gradient = () => ({ addColorStop() {} });
  const context = new Proxy({ createLinearGradient: gradient, createRadialGradient: gradient }, {
    get: (target, key) => Reflect.get(target, key) ?? (() => {}),
  });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => context }) });
  const members = Array.from({ length: 8 }, (_, slot) => ({ id: "bot-" + slot, slot, color: slot === 3 ? "#33c8a7" : "#5598ff" }));
  expect(members.map(m => outfit(m.id))).toEqual(["bowtie", "beret", "glasses", "sprout", "cap", "beanie", "scarf", "headphones"]);
  function inspect(rows: typeof members) {
    const { actors, expressions } = furnish(new T.Scene(), ["设计", "开发"], rows);
    expect(actors).toHaveLength(rows.length);
    const heads = actors.map((actor, i) => {
      const shell = actor.head.children[0] as T.Mesh;
      const colors = shell.geometry.getAttribute("color");
      const paint = new T.Color(rows[i]!.color);
      const palette = new Set<number>();
      const sample = new T.Color();
      for (let n = 0; n < colors.count; n++) palette.add(sample.fromBufferAttribute(colors, n).getHex());
      expect(palette.has(paint.getHex())).toBe(true);
      expect(actor.face.parent).toBe(actor.head);
      expect(actor.face.material).toBe(expressions.normal);
      expect(actor.arms).toHaveLength(2);
      expect(actor.legs).toHaveLength(2);
      return shell.geometry;
    });
    expect(new Set(heads).size).toBe(rows.length);
    return heads.map(g => g.getAttribute("position").count);
  }
  const first = inspect(members);
  expect(inspect([{ ...members[3]!, slot: 0 }, { ...members[1]!, slot: 1 }])).toEqual([first[3], first[1]]);
});
