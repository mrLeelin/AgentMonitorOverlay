import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_SKINS, compileSkinCss, contrastRatio, customSkins, DEFAULT_LINK_COLORS, deriveSkin, ensureContrast, normalizeHex, normalizeSkin, SKIN_BOT_ASTROLABE_STYLES, SKIN_BOT_DRAG_STYLES, SKIN_BOT_ORBIT_STYLES, SKIN_BOT_WHEEL_STYLES, SKIN_LINK_STYLES, SKIN_TIMELINE_MOTIONS, type SkinConfig } from "./skin.js";

afterEach(() => vi.unstubAllGlobals());

const builtin = (id: string) => BUILTIN_SKINS.find((s) => s.id === id)!;
const skin = (patch: Partial<SkinConfig>): SkinConfig => ({ ...structuredClone(builtin("cyan")), id: "skin-test", ...patch });

describe("skin colours", () => {
  it("normalizes hex colours", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex(" #1AABBC ")).toBe("#1aabbc");
    expect(normalizeHex("red")).toBeNull();
    expect(normalizeHex("#12345")).toBeNull();
  });

  it("pushes a colour until it reaches the asked contrast", () => {
    const pushed = ensureContrast("#1a2b3c", "#000000", 4.5);
    expect(contrastRatio(pushed, "#000000")).toBeGreaterThanOrEqual(4.5);
    expect(ensureContrast("#ffffff", "#000000", 4.5)).toBe("#ffffff");
  });

  it("keeps the accent, links and reading text readable in both modes for every built-in skin", () => {
    for (const s of BUILTIN_SKINS) {
      for (const mode of ["dark", "light"] as const) {
        const p = deriveSkin(s, mode);
        expect(contrastRatio(p.link, p.chatHex), `${s.id} ${mode} link`).toBeGreaterThanOrEqual(4.5);
        for (const [kind, color] of Object.entries(p.links)) {
          expect(contrastRatio(color, p.chatHex), `${s.id} ${mode} link.${kind}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrastRatio(p.reply, p.chatHex), `${s.id} ${mode} text`).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(p.ink, p.chatHex), `${s.id} ${mode} ink`).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it("brighter link setting gives a brighter link on dark", () => {
    const dim = deriveSkin(skin({ linkBrightness: 0 }), "dark");
    const bright = deriveSkin(skin({ linkBrightness: 100 }), "dark");
    expect(contrastRatio(bright.link, bright.chatHex)).toBeGreaterThan(contrastRatio(dim.link, dim.chatHex));
  });

  it("uses a surface override only while it is turned on", () => {
    const off = skin({ overrides: { dark: { enabled: false, chat: "#202020" }, light: { enabled: false } } });
    const on = skin({ overrides: { dark: { enabled: true, chat: "#202020" }, light: { enabled: false } } });
    expect(deriveSkin(off, "dark").chatHex).not.toBe("#202020");
    expect(deriveSkin(on, "dark").chatHex).toBe("#202020");
    expect(deriveSkin(on, "light").chatHex).toBe(deriveSkin(off, "light").chatHex);
  });
});

describe("compileSkinCss", () => {
  it.each([
    [0, 0, 0, 0],
    [4, 6, 5, 4],
    [7, 11, 8, 7],
    [12, 18, 14, 7],
    [16, 24, 18, 7],
  ])("derives window, card and field corners from radius %i", (radius, windowRadius, card, field) => {
    const css = compileSkinCss(skin({ radius }));
    expect(css).toContain(`--r-window: ${windowRadius}px;`);
    expect(css).toContain(`--r-card: ${card}px;`);
    expect(css).toContain(`--settings-radius: ${card}px;`);
    expect(css).toContain(`--r-field: ${field}px;`);
    expect(css).toContain(`--r-btn: ${radius}px;`);
  });

  it("writes nothing for the default skin, so the workbench looks as it does without skins", () => {
    expect(compileSkinCss(builtin("default"))).toBe("");
  });

  it("writes light-dark variables, the chat column and the shape", () => {
    const css = compileSkinCss(skin({ radius: 12, chatFontSize: 15 }));
    expect(css).toMatch(/--primary: light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\);/);
    expect(css).toContain("--r-m: 12px;");
    expect(css).toContain("--amo-ref-task:");
    expect(css).toContain("--amo-ref-topic:");
    expect(css).toContain("--amo-ref-project:");
    expect(css).toContain("--amo-ref-session:");
    expect(css).toContain("--amo-ref-file:");
    expect(css).toContain("--amo-ref-url:");
    expect(css).toContain("--amo-ref-skill:");
    expect(css).toContain("--amo-ref-action:");
    expect(css).toContain("--amo-ref-anno:");
    expect(css).toContain("--amo-ref-session-max: 24ch;");
    expect(css).toContain(".thread-col {");
    expect(css).toContain("font-size: 15px");
    // light-dark() takes colours only: no gradient or shadow inside it.
    expect(css).not.toMatch(/light-dark\([^)]*(gradient|px)/);
  });

  it("switches the workbench texture and the canvas viewport together", () => {
    const css = (canvasPattern: SkinConfig["canvasPattern"]) => compileSkinCss(skin({ surfaceBg: "dots", canvasPattern }));
    expect(css("dots")).toContain("background-size: 14px 14px");
    expect(css("grid")).toMatch(/body\.studio-workbench::before [^\n]*linear-gradient/);
    expect(css("grid")).toContain(".canvas-viewport { background-image: linear-gradient");
    expect(css("plain")).not.toContain("body.studio-workbench::before");
    expect(css("plain")).toContain(".canvas-viewport { background-image: none");
  });

  it("paints glow, dots and a wallpaper only on the workbench", () => {
    expect(compileSkinCss(skin({ surfaceBg: "solid" }))).not.toContain("::before");
    expect(compileSkinCss(skin({ surfaceBg: "glow" }))).toContain("body.studio-workbench::before");
    expect(compileSkinCss(skin({ surfaceBg: "image" }))).not.toContain("url(");
    expect(compileSkinCss(skin({ surfaceBg: "image" }), "blob:file:///abc")).toContain('url("blob:file:///abc")');
    expect(compileSkinCss(skin({ surfaceBg: "image" }), "javascript:alert(1)")).not.toContain("url(");
  });

  it("keeps a custom code font name from breaking out of the CSS", () => {
    const css = compileSkinCss(skin({ codeFont: "custom", customCodeFont: 'Fira"; } body { display: none' }));
    expect(css).not.toContain("display: none");
    expect(css).toContain('"Fira  body  display none"');
  });
});

describe("normalizeSkin", () => {
  it("rejects what is not a skin", () => {
    expect(normalizeSkin(null)).toBeNull();
    expect(normalizeSkin({ brand: "#123456", base: "neon" })).toBeNull();
    expect(normalizeSkin({ brand: "blue", base: "warm" })).toBeNull();
  });

  it("fills missing or broken fields with defaults and clamps numbers", () => {
    const s = normalizeSkin({ brand: "#ABC", base: "warm", radius: 99, chatFontSize: "big", bubble: "huge", name: "  ", statusColors: { running: "x" } })!;
    expect(s.brand).toBe("#aabbcc");
    expect(s.radius).toBe(16);
    expect(s.chatFontSize).toBe(14);
    expect(s.bubble).toBe("tinted");
    expect(s.name).toBe("我的皮肤");
    expect(s.mode).toBe("dark");
    expect(s.botStatus.style).toBe("badge");
    expect(s.botStatus.railName).toBe("dock");
    expect(s.botStatus.maxSegments).toBe(6);
    expect(s.statusColors.running).toBe("#34d399");
    expect(s.id).toMatch(/^skin-/);
  });

  it("includes starlight indigo and carbon-cyan presets and normalizes custom botStatus config", () => {
    const starlight = builtin("starlight");
    expect(starlight.name).toBe("星夜靛蓝");
    expect(starlight.mode).toBe("dark");
    expect(compileSkinCss(starlight)).not.toContain("NaN");
    const carbonCyan = builtin("carbon-cyan");
    expect(carbonCyan.name).toBe("炭灰极简");
    expect(carbonCyan.mode).toBe("dark");
    const carbonCss = compileSkinCss(carbonCyan);
    expect(carbonCss).not.toContain("NaN");
    expect(carbonCss).toContain("--settings-radius: 18px;");
    expect(carbonCss).toContain(".settings-kpi-card[aria-pressed=\"true\"]");
    expect(carbonCss).toContain(":is(.composer-card, .draft-composer) { border-radius: 20px; }");
    expect(carbonCss).toContain(".md-table-wrap");
    expect(compileSkinCss(builtin("cyan"))).not.toContain("NaN");
    expect(builtin("default-light").mode).toBe("light");
    const s = normalizeSkin({
      brand: "#5b7cfa",
      base: "black",
      mode: "light",
      botStatus: { style: "split", railName: "drawer", dragStyle: "orbit", thickness: 99, glow: -10, maxSegments: 12, colors: { working: "#22D3EE", help: "bad" } },
    })!;
    expect(s.mode).toBe("light");
    expect(s.botStatus.style).toBe("split");
    expect(s.botStatus.railName).toBe("drawer");
    expect(s.botStatus.dragStyle).toBe("orbit");
    expect(SKIN_BOT_DRAG_STYLES.map((x) => x.id)).toEqual([
      "marching", "orbit", "hud", "radar", "pulse", "prism", "beacon", "stripe",
      "spotlight", "tether", "edge-magnet", "sonar", "compass", "rim-light", "firefly", "prism-caustics", "plasma-arc", "stardust", "aurora-ribbon", "holo-scan",
    ]);
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { dragStyle: "prism-caustics" } })!.botStatus.dragStyle).toBe("prism-caustics");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { dragStyle: "unknown" } })!.botStatus.dragStyle).toBe("marching");
    expect(SKIN_BOT_WHEEL_STYLES.map((x) => x.id)).toEqual(["airy-solid", "tactical", "pills", "orbs", "aurora-jewel"]);
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { wheelStyle: "aurora-jewel" } })!.botStatus.wheelStyle).toBe("aurora-jewel");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { wheelStyle: "bad" } })!.botStatus.wheelStyle).toBe("airy-solid");
    expect(SKIN_BOT_ASTROLABE_STYLES.map((x) => x.id)).toEqual(["eclipse", "constellation", "prism"]);
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { astrolabeStyle: "constellation" } })!.botStatus.astrolabeStyle).toBe("constellation");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { astrolabeStyle: "prism" } })!.botStatus.astrolabeStyle).toBe("prism");
    expect(SKIN_BOT_ORBIT_STYLES.map((x) => x.id)).toEqual(["vernier", "hairline", "bezier", "band", "constellation", "double-rail", "aperture"]);
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black" })!.botStatus.orbitStyle).toBe("vernier");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { orbitStyle: "aperture" } })!.botStatus.orbitStyle).toBe("aperture");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { orbitStyle: "bad" } })!.botStatus.orbitStyle).toBe("vernier");
    expect(SKIN_TIMELINE_MOTIONS.map((x) => x.id)).toEqual([
      "ecg", "monsoon", "pixel-snake", "matrix-rain", "pinball", "fiber", "comet", "heartbeat", "synapse", "none",
    ]);
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", timelineMotion: "pixel-snake" })!.timelineMotion).toBe("pixel-snake");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", timelineMotion: "invalid" })!.timelineMotion).toBe("fiber");
    expect(normalizeSkin({ brand: "#5b7cfa", base: "black", botStatus: { astrolabeStyle: "bad" } })!.botStatus.astrolabeStyle).toBe("eclipse");
    expect(s.botStatus.thickness).toBe(3.8);
    expect(s.botStatus.glow).toBe(0);
    expect(s.botStatus.maxSegments).toBe(8);
    expect(s.botStatus.colors.working).toBe("#22d3ee");
    expect(s.botStatus.colors.help).toBe("#f59e0b");
  });

  it("normalizes linkConfig across all 5 styles, 3 palettes and clamps sessionMaxCh", () => {
    expect(SKIN_LINK_STYLES.map((x) => x.id)).toEqual(["ink-glyph", "soft-chip", "split-badge", "underline-accent", "prism-outline"]);
    const s = normalizeSkin({
      brand: "#5b7cfa",
      base: "black",
      linkConfig: {
        style: "prism-outline",
        palette: "dual",
        sessionMaxCh: 99,
        showIcon: false,
        colors: { task: "#123456", topic: "bad", file: "#00AABB" },
      },
    })!;
    expect(s.linkConfig.style).toBe("prism-outline");
    expect(s.linkConfig.palette).toBe("dual");
    expect(s.linkConfig.sessionMaxCh).toBe(44);
    expect(s.linkConfig.showIcon).toBe(false);
    expect(s.linkConfig.colors.task).toBe("#123456");
    expect(s.linkConfig.colors.topic).toBe(DEFAULT_LINK_COLORS.topic);
    expect(s.linkConfig.colors.file).toBe("#00aabb");
    expect(s.linkColor).toBe("#00aabb");
    // 旧皮肤仅带 linkMode: "brand" 时自动推导为 brand 配色策略
    const legacy = normalizeSkin({ brand: "#3d6cb9", base: "warm", linkMode: "brand" })!;
    expect(legacy.linkConfig.palette).toBe("brand");
    expect(legacy.linkConfig.style).toBe("ink-glyph");
    // 三种配色策略均保底 4.5:1
    for (const palette of ["semantic", "brand", "dual"] as const) {
      const p = deriveSkin(skin({ linkConfig: { ...s.linkConfig, palette } }), "dark");
      if (palette === "dual") expect(new Set(Object.values(p.links)).size).toBe(2);
      for (const [k, c] of Object.entries(p.links)) {
        expect(contrastRatio(c, p.chatHex), `${palette}.${k}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("reads stored custom skins, dropping broken ones and built-in ids", () => {
    const map = new Map<string, string>([["amo.skin.custom", JSON.stringify([{ id: "a", name: "A", brand: "#112233", base: "cool" }, { id: "default", brand: "#112233", base: "cool" }, { nope: 1 }])]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v), removeItem: (k: string) => map.delete(k) });
    expect(customSkins().map((s) => s.id)).toEqual(["a"]);
  });
});

describe("skin rescue key and wallpaper sizing", () => {
  it("only Ctrl+Alt+Shift+K pauses custom CSS", async () => {
    const { isSkinRescueKey } = await import("./skin.js");
    const key = { ctrlKey: true, altKey: true, shiftKey: true, metaKey: false, code: "KeyK" };
    expect(isSkinRescueKey(key)).toBe(true);
    expect(isSkinRescueKey({ ...key, shiftKey: false })).toBe(false);
    expect(isSkinRescueKey({ ...key, code: "KeyJ" })).toBe(false);
  });

  it("shrinks a wallpaper to 1920 on its longest edge and never enlarges it", async () => {
    const { fitWithin } = await import("./skinWallpaper.js");
    expect(fitWithin(3840, 2160)).toEqual({ width: 1920, height: 1080 });
    expect(fitWithin(1000, 4000)).toEqual({ width: 480, height: 1920 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
});
