import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const pi = Math.PI;
type Node = T.Object3D;
type Finish = string | T.Material;

export function placement(slot: number) {
  const col = slot % 4;
  return { x: (Math.floor(slot / 8) - 1) * 14 + [-5.48, -2.02, 2.02, 5.48][col]!, z: slot % 8 < 4 ? -6.8 : -2.75, turn: col % 2 ? -.9 : 1.02 };
}

// 装饰壁纸没有任务信息，换成真实预览时可保留原图供撤权或过期后恢复。
function wallpaper(zone: number, small = false) {
  const canvas = document.createElement("canvas");
  canvas.width = small ? 192 : 640;
  canvas.height = canvas.width * 9 / 16;
  const c = canvas.getContext("2d")!;
  c.scale(canvas.width / 640, canvas.width / 640);
  const [sky, horizon, ridge, shore] = ([
    ["#397dba", "#ffc6a4", "#647fa0", "#16556a"],
    ["#4745a8", "#e6b6da", "#7763a5", "#313f78"],
    ["#189c98", "#ffe5a8", "#438c85", "#185461"],
    ["#3a5366", "#b4ced2", "#658ba0", "#2f5668"],
  ] as const)[zone]!;
  const gradient = c.createLinearGradient(0, 0, 0, 243);
  gradient.addColorStop(0, sky);
  gradient.addColorStop(1, horizon);
  c.fillStyle = gradient;
  c.fillRect(0, 0, 640, 360);
  c.fillStyle = "#fff2c7";
  c.beginPath();
  c.arc(455, 138, 43, 0, pi * 2);
  c.fill();
  function polygon(color: string, ...points: number[]) {
    c.fillStyle = color;
    c.beginPath();
    for (let i = 0; i < points.length; i += 2) c.lineTo(points[i]!, points[i + 1]!);
    c.closePath();
    c.fill();
  }
  polygon(ridge, 0, 156, 83, 83, 227, 213, 318, 152, 412, 221, 560, 86, 640, 141, 640, 360, 0, 360);
  polygon("#ffefde", 34, 126, 83, 83, 131, 126, 89, 106, 72, 123, 69, 109);
  polygon("#ffe6d8", 506, 135, 560, 86, 616, 125, 571, 110, 552, 132, 547, 113);
  c.fillStyle = "#87d3dc";
  c.fillRect(0, 237, 640, 123);
  for (let i = 0; i < 24; i++) {
    c.fillStyle = i % 3 ? "#fff8d366" : "#d9f8ff77";
    c.fillRect((i * 147) % 600, 241 + 5 * i, 33 + i % 4 * 11, 3);
  }
  polygon(shore, 0, 142, 256, 264, 98, 306, 292, 360, 0, 360);
  polygon(shore, 640, 156, 396, 275, 564, 307, 446, 360, 640, 360);
  for (let i = 0; i < 19; i++) {
    const x = i * 11, y = 150 + x * .48, h = 18 + (i * 11 % 23);
    polygon(shore, x - 11, y, x, y - h, x + 11, y);
    polygon(shore, 640 - x - 11, y + 14, 640 - x, y - h + 14, 640 - x + 11, y + 14);
  }
  c.fillStyle = "white";
  c.font = "bold 42px Arial";
  c.textAlign = "center";
  c.fillText("A M O", 320, 104);
  return canvas;
}

export function furnish(stage: T.Scene, names: readonly string[], members: readonly { slot: number; color: string ;}[]) {
  const displays: T.MeshBasicMaterial[] = [];
  const reviewScreens: T.MeshBasicMaterial[] = [];
  const solids = new T.Group(); stage.add(solids);
  const materials = new Map<string, T.Material>(), shapes = new Map<string, T.BufferGeometry>();
  const ivory = "#fff9e9", wood = "#e5ac72", ink = "#243349", white = "#ffffff", pine = "#188c78", sea = "#74d9c7", gold = "#ffb12e";
  const texture = (canvas: HTMLCanvasElement) => {
    const tex = new T.CanvasTexture(canvas); tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = 4;
    return new T.MeshBasicMaterial({ map: tex });
  };
  function group(root: Node, x: number, y: number, z: number, a = 0) {
    const g = new T.Group(); root.add(g); g.position.set(x, y, z); g.rotation.y = a; return g;
  }
  function mesh(root: Node, key: string, make: () => T.BufferGeometry, color: Finish, x: number, y: number, z: number) {
    if (!shapes.has(key)) shapes.set(key, make());
    if (typeof color === "string" && !materials.has(color)) materials.set(color, new T.MeshStandardMaterial({ color, roughness: .75 }));
    const m = new T.Mesh(shapes.get(key), typeof color === "string" ? materials.get(color)! : color);
    m.position.set(x, y, z); m.castShadow = m.receiveShadow = !(m.material instanceof T.MeshBasicMaterial); root.add(m); return m;
  }
  function box(g: Node, c: Finish, x: number, y: number, z: number, w: number, h: number, d: number, r = 0) {
    if (r) return mesh(g, [w, h, d, r].join(), () => new RoundedBoxGeometry(w, h, d, r > .1 ? 2 : 1, r), c, x, y, z);
    const m = mesh(g, "cube", () => new T.BoxGeometry(), c, x, y, z); m.scale.set(w, h, d); return m;
  }
  function ball(g: Node, c: Finish, x: number, y: number, z: number, w: number, h = w, d = w) {
    const m = mesh(g, "sphere", () => new T.SphereGeometry(1, 14, 10), c, x, y, z); m.scale.set(w, h, d); return m;
  }
  function tube(g: Node, c: Finish, x: number, y: number, z: number, r: number, h: number, ratio = 1) {
    const m = mesh(g, "tube" + ratio, () => new T.CylinderGeometry(1, ratio, 1, 18), c, x, y, z); m.scale.set(r, h, r); return m;
  }
  function surface(g: Node, mat: Finish, x: number, y: number, z: number, w: number, h: number) {
    const m = mesh(g, "plane", () => new T.PlaneGeometry(), mat, x, y, z); m.scale.set(w, h, 1); return m;
  }
  const contact = document.createElement("canvas"); contact.width = contact.height = 128;
  const pen = contact.getContext("2d")!, grad = pen.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, "#31234177"); grad.addColorStop(.54, "#301e3729"); grad.addColorStop(1, "#341e3700");
  pen.fillStyle = grad; pen.fillRect(0, 0, 128, 128);
  const shade = texture(contact); shade.transparent = true; shade.depthWrite = false;
  function shadow(g: Node, x: number, y: number, z: number, w: number, h: number) {
    surface(g, shade, x, y, z, w, h).rotation.x = -pi / 2;
  }
  function plant(root: Node, x: number, y: number, z: number, s: number, col = ivory) {
    const g = group(root, x, y, z); g.scale.setScalar(s);
    shadow(g, 0, .009, 0, 1.45, 1.45);
    tube(g, col, 0, .3, 0, .39, .58, .78); tube(g, col, 0, .57, 0, .414, .1); tube(g, "#604037", 0, .623, 0, .35, .02);
    for (let i = 0; i < 12; i++) {
      const p = group(g, 0, .61, 0, i * 2.4);
      const leaf = ball(p, ["#117866", "#498f51", "#5eb854", "#288c69", "#86c653"][i % 5]!, 0, .39 + i * .028, .47 - i * .033, .16, .572 + i * .021, .09);
      leaf.rotation.x = 1.02 - i * .08;
    }
  }
  function cup(g: Node, x: number, y: number, z: number, co: Finish) {
    tube(g, co, x, y + .117, z, .105, .23); tube(g, "#713a26", x, y + .234, z, .087, .008);
    mesh(g, "handle", () => new T.TorusGeometry(.064, .018, 8, 16), co, x + .104, y + .12, z);
  }
  function books(g: Node, x: number, y: number, z: number, n: number) {
    for (let i = 0; i < n; i++) {
      const h = .44 + (i * 7 % 4) * .06;
      box(g, [pine, ivory, "#f48557", gold, "#376796"][i % 5]!, x + i * .155, y + h / 2, z, .148, h, .31, .013);
      box(g, "#fff2c2", x + i * .155, y + h * .75, z + .157, .111, .034, .008);
    }
  }
  function rooms() {
    const palette = ["#178b82", "#5773bd", "#d77f46"];
    const label = (g: Node, x: number, y: number, z: number, w: number, h: number, title: string, bg: string) => {
      const sheet = document.createElement("canvas"); sheet.width = 768; sheet.height = 180;
      const c = sheet.getContext("2d")!; c.fillStyle = bg; c.fillRect(0, 0, 768, 180);
      c.fillStyle = "#fff"; c.font = "bold 96px Microsoft YaHei"; c.textAlign = "center"; c.fillText(title, 384, 125, 706);
      surface(g, texture(sheet), x, y, z, w, h);
    };
    shadow(solids, 0, -.88, .4, 59, 32);
    box(solids, "#41637a", 0, -.43, 0, 42.6, .72, 20.3, .31);
    box(solids, ivory, 0, -.17, 0, 42.72, .31, 20.42, .14);
    for (let j = 0; j < 40; j++)box(solids, j % 3 ? "#f3d4a9" : "#f9dfbc", 0, -.043, -9.75 + j * .5, 42.35, .083, .493);
    box(solids, ivory, 0, 2, -9.86, 42.4, 4.1, .33, .125);
    for (const x of [-21, -7, 7, 21]) {
      box(solids, ivory, x, 1.37, -5.34, .23, 2.76, 9.06, .09);
      box(solids, "#bde1ed", x, 1.4, -5.34, .25, 1.87, 8.4);
      for (let j = 0; j < 5; j++)box(solids, white, x, 1.4, -9.52 + j * 2.1, .28, 2.2, .088);
    }
    for (let j = 0; j < 3; j++) {
      const name = names[j]?.trim();
      const g = group(solids, (j - 1) * 14, 0, 0), color = name ? palette[j]! : "#778b9c";
      box(g, name ? ["#78beba", "#93a9d7", "#efb379"][j]! : "#b5c8ce", 0, .012, -4.7, 13.25, .034, 8.04);
      box(g, ivory, 0, .032, -4.7, 1.33, .008, 8.05);
      box(g, color, 0, 2, -9.61, 6.65, 3.93, .21, .082);
      const display = texture(wallpaper(name ? j : 3));
      displays.push(display);
      surface(g, display, 0, 2, -9.49, 6.26, 3.51);
      for (const side of [-1, 1]) {
        box(g, wood, side * 4.99, 1.29, -9.32, 2.97, 2.55, .71, .08);
        for (const h of [.42, 1.17, 1.92]) {
          box(g, "#925f42", side * 4.99, h + .3, -8.954, 2.71, .61, .04);
          books(g, side * 4.99 - 1.14, h, -8.778, 6);
          plant(g, side * 4.99 + .65, h, -8.77, .38, sea);
        }
        plant(g, side * 6.25, 0, -.97, .88);
        box(g, color, side * 4.39, .398, -.57, 4.03, .791, .31, .073);
        label(g, side * 4.39, .43, -.404, 3.11, .63, side === 1 ? "AMO   /   0" + (j + 1) : (name || "未启用"), color);
      }
      box(g, color, 0, .002, .11, 13.95, .01, .097);
    }
    // 保持两排房间之间的巡视通道畅通。
    box(solids, "#f9f6e9", 0, .004, 1.88, 42.25, .014, 3.04);
    for (let i = -20; i <= 20; i++)box(solids, "#e3c496", i, .014, 1.88, .48, .012, .054);
    function sofa(g: Node, x: number, z: number, a: number, color: string) {
      const s = group(g, x, 0, z, a);
      shadow(s, 0, .065, 0, 5.1, 2.8);
      box(s, color, 0, .38, 0, 3.7, .6, 1.43, .25); box(s, color, 0, .89, -.54, 3.72, 1.42, .45, .192);
      for (const k of [-1, 1]) {
        box(s, color, k * 1.64, .71, 0, .42, .94, 1.45, .19);
        box(s, ivory, k * .98, 1, -.128, .68, .63, .27, .12).rotation.z = k * .22;
      }
    }
    const zones = ["创意会议室", "咖啡角", "中央大厅", "验收中心", "主控办公室"];
    for (let i = 0; i < 5; i++) {
      const g = group(solids, (i - 2) * 8.4, 0, 6.82);
      const accent = ["#287f82", "#c97740", "#163b50", "#4863ab", "#257760"][i]!;
      box(g, ["#a1d4ca", "#f0c69d", "#d3e6e5", "#a2bbde", "#a5cebc"][i]!, 0, .019, 0, 8.08, .036, 6.13);
      if (i === 2 || i === 4) {
        box(g, accent, 0, 1.4, -2.88, 5.65, 2.82, .26, .094);
        label(g, 0, 2.05, -2.733, 4.58, 1.13, i === 2 ? "A M O" : zones[i]!, accent);
        const back = group(g, 0, 1.56, -3.022, pi); label(back, 0, 0, 0, 4.54, 1.06, zones[i]!, accent);
      }
      box(g, accent, 0, .038, 2.61, 4.5, .03, .89);
      const plaque = group(g, 0, .068, 2.61); plaque.rotation.x = -pi / 2;
      label(plaque, 0, 0, 0, 4.4, .8, zones[i]!, accent);
      if (i !== 4) box(g, ivory, 4.19, .69, .21, .19, 1.43, 5.61, .073);
      plant(g, -3.43, 0, 1.54, .81); plant(g, 3.38, 0, -1.97, .95, gold);
      if (i === 0) {
        box(g, wood, 0, .86, -.16, 5.15, .21, 1.72, .104);
        for (const sign of [-1, 1]) {
          box(g, ink, sign * 1.95, .435, -.16, .15, .85, 1.08);
          for (const x of [-1.72, 0, 1.72]) {
            tube(g, ink, x, .34, sign * 1.52 - .16, .147, .64);
            box(g, accent, x, .62, sign * 1.52 - .16, .93, .24, .93, .101);
            box(g, accent, x, .99, sign * 1.94 - .16, .93, .99, .19, .081); cup(g, x, .975, sign * .51 - .16, ivory);
          }
        }
      } else if (i === 1) {
        sofa(g, -2.01, -.07, pi / 2, "#f69a47"); sofa(g, 2.01, -.07, -pi / 2, "#ef9358");
        tube(g, wood, 0, .45, 0, .94, .77, .76); plant(g, 0, .84, 0, .55);
      } else if (i === 3) {
        for (const k of [-1, 1]) {
          box(g, ink, k * 1.37, 1.25, -1.33, 2.72, 1.65, .21, .09);
          const monitor = texture(wallpaper(k === 1 ? 1 : 0));
          reviewScreens.push(monitor);
          surface(g, monitor, k * 1.37, 1.25, -1.21, 2.55, 1.43);
          tube(g, ink, k * 1.37, .32, -1.33, .14, .6);
        }
        sofa(g, 0, 1.25, pi, "#4667a6");
      } else {
        box(g, wood, 0, .66, .25, 5.33, 1.2, 1.34, .144);
        box(g, ivory, 0, 1.267, .25, 5.55, .159, 1.49, .075);
        label(g, 0, .692, .931, 3.79, .747, i === 2 ? "AMO  STUDIO" : "主控办公室", accent);
        plant(g, 2, 1.35, .2, .525); cup(g, -1.7, 1.35, .25, accent);
        box(g, ink, 0, 1.76, .189, 1.6, .79, .151, .071);
        surface(g, texture(wallpaper(3, true)), 0, 1.76, .275, 1.49, .697);
      }
    }
  }
  rooms();
  // 头壳、耳机和天线相对头部不动。共用同色头壳，眼睛仍可独立眨动。
  const helmets = new Map<string, T.BufferGeometry>();
  const enamel = new T.MeshStandardMaterial({ roughness: .75, vertexColors: true });
  function joinHelmet(head: T.Group, color: string) {
    const parts = head.children.filter((item): item is T.Mesh<T.BufferGeometry, T.MeshStandardMaterial> =>
      item instanceof T.Mesh && item.material instanceof T.MeshStandardMaterial);
    let geometry = helmets.get(color);
    if (!geometry) {
      geometry = mergeGeometries(parts.map(part => {
        part.updateMatrix();
        const shape = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
        shape.applyMatrix4(part.matrix);
        const colors = new T.BufferAttribute(new Float32Array(shape.getAttribute("position").count * 3), 3);
        for (let i = 0; i < colors.count; i++) part.material.color.toArray(colors.array, i * 3);
        return shape.setAttribute("color", colors);
      }));
      helmets.set(color, geometry);
    }
    head.remove(...parts);
    const shell = new T.Mesh(geometry, enamel);
    shell.receiveShadow = true;
    head.add(shell);
  }
  const actors = members.map(({ slot, color }) => {
    const { x, z, turn } = placement(slot);
    const seat = group(solids, x, 0, z, turn);
    const desk = group(seat, 0, 0, .85);
    shadow(desk, 0, .054, -.351, 4.16, 3.18);
    for (const dx of [-1.04, 1.04]) {
      box(desk, ivory, dx, .479, 0, .117, .85, .748, .037);
      box(desk, "#8798a7", dx, .097, 0, .182, .083, .887, .032);
    }
    box(desk, wood, 0, .923, 0, 2.58, .146, 1.046, .069);
    box(desk, ivory, 0, .985, 0, 2.61, .096, 1.068, .042);
    box(desk, "#364664", 0, 1.042, -.27, 1.3, .023, .44, .011);
    box(desk, "#8798a7", -.12, 1.08, -.257, .84, .064, .267, .029);
    for (let k = 0; k < 3; k++) for (let n = 0; n < 9; n++)box(desk, white, n * .088 - .472, 1.117, -.33 + k * .073, .07, .016, .052);
    ball(desk, color, .447, 1.094, -.274, .084, .059, .11);
    const panel = group(desk, turn > 0 ? .447 : -.414, 1.036, .298, pi + Math.sign(turn) * .46);
    box(panel, ink, 0, .036, 0, .54, .07, .273, .034); box(panel, ink, 0, .243, 0, .13, .45, .094);
    box(panel, ink, 0, .725, 0, 1.427, .913, .124, .059);
    box(panel, "#49576c", 0, .733, -.072, .711, .404, .084, .041);
    box(panel, color, 0, .741, -.121, .213, .052, .018);
    const screen = texture(wallpaper(Math.floor(slot / 8), true));
    surface(panel, screen, 0, .748, .065, 1.32, .7425);
    plant(desk, -Math.sign(turn) * .959, 1.036, .227, .351, color);
    cup(desk, Math.sign(turn) * .985, 1.036, -.232, color);
    tube(seat, "#374862", 0, .164, 0, .483, .129); tube(seat, ink, 0, .369, 0, .145, .45);
    box(seat, "#354561", 0, .566, 0, 1.105, .245, 1.058, .12);
    box(seat, "#34485c", 0, .899, -.421, 1.041, .825, .235, .107);
    const bot = group(stage, x, 0, z, turn);
    box(bot, color, 0, 1.064, 0, .81, .792, .655, .249);
    box(bot, ivory, 0, 1.05, .272, .521, .463, .212, .1);
    const head = group(bot, 0, 1.772, .018);
    box(head, ivory, 0, 0, 0, 1.29, 1.046, 1.047, .368);
    box(head, "#14233a", 0, .009, .336, 1.157, .81, .533, .257);
    const light = new T.MeshBasicMaterial({ color: slot % 4 === 0 ? "#ffdf88" : slot % 4 === 2 ? "#7affd1" : "#9eefff" });
    const eyes = [-1, 1].map(dir => {
      const pad = tube(head, color, dir * .644, -.01, 0, .286, .162); pad.rotation.z = pi / 2;
      tube(head, ivory, dir * .735, -.01, 0, .144, .034).rotation.z = pi / 2;
      ball(head, "#ed8677", dir * .332, -.157, .581, .071, .026, .029);
      return ball(head, light, dir * .212, .075, .602, .059, .12, .027);
    });
    box(head, light, 0, -.105, .61, .113, .026, .023, .011);
    tube(head, ink, 0, .611, 0, .028, .218);
    ball(head, color, 0, .737, 0, .105);
    joinHelmet(head, color);
    const arms = [-1, 1].map(dir => {
      const arm = group(bot, dir * .45, 1.215, .139);
      box(arm, ivory, 0, 0, .19, .234, .255, .511, .113);
      ball(arm, color, 0, 0, .433, .135);
      return arm;
    });
    const legs = [-1, 1].map(dir => {
      const leg = group(bot, dir * .203, .78, 0);
      tube(leg, ink, 0, -.284, 0, .106, .57);
      box(leg, ivory, 0, -.55, .065, .327, .268, .46, .114);
      leg.visible = false;
      return leg;
    });
    const mug = group(arms[1]!, 0, .04, .49);
    mug.visible = false;
    cup(mug, 0, 0, 0, "#ffb83a");
    const shadeNode = group(bot, 0, 0, 0);
    shadeNode.visible = false;
    shadow(shadeNode, 0, .082, 0, 1.91, 1.54);
    bot.traverse(obj => { if (obj instanceof T.Mesh) obj.castShadow = false; });
    return { bot, head, eyes, arms, seat, screen, legs, mug, shadeNode };
  });
  // 跨桌合批键帽、书架和植物。需要独立移动的关节及可换图的屏幕保留各自的对象。
  function batchGroup(root: Node) {
    const inverse = root.matrixWorld.clone().invert();
    const instancePaint = new T.MeshStandardMaterial({ roughness: .75 });
    const batches = new Map<string, T.Mesh[]>();
    root.traverse(obj => {
      if (!(obj instanceof T.Mesh)) return;
      const key = obj.geometry.uuid + (obj.material instanceof T.MeshStandardMaterial ? "" : obj.material.uuid);
      const batch = batches.get(key) ?? []; batch.push(obj); batches.set(key, batch);
    });
    for (const batch of batches.values()) {
      if (batch.length < 3) continue;
      const sample = batch[0]!;
      const painted = sample.material instanceof T.MeshStandardMaterial;
      const bundle = new T.InstancedMesh(sample.geometry, painted ? instancePaint : sample.material, batch.length);
      bundle.castShadow = sample.castShadow; bundle.receiveShadow = sample.receiveShadow;
      batch.forEach((m, i) => {
        bundle.setMatrixAt(i, m.matrixWorld.clone().premultiply(inverse));
        if (painted) bundle.setColorAt(i, (m.material as T.MeshStandardMaterial).color);
        m.removeFromParent();
      });
      root.add(bundle);
    }
  }
  stage.updateMatrixWorld(true);
  batchGroup(solids);
  return { actors, displays, reviewScreens };
}
