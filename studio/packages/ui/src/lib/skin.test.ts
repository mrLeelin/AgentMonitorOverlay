import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_SKINS, compileSkinCss, contrastRatio, customSkins, deriveSkin, ensureContrast, normalizeHex, normalizeSkin, type SkinConfig } from "./skin.js";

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
  it("writes nothing for the default skin, so the workbench looks as it does without skins", () => {
    expect(compileSkinCss(builtin("default"))).toBe("");
  });

  it("writes light-dark variables, the chat column and the shape", () => {
    const css = compileSkinCss(skin({ radius: 12, chatFontSize: 15 }));
    expect(css).toMatch(/--primary: light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\);/);
    expect(css).toContain("--r-m: 12px;");
    expect(css).toContain(".thread-col {");
    expect(css).toContain("font-size: 15px");
    // light-dark() takes colours only: no gradient or shadow inside it.
    expect(css).not.toMatch(/light-dark\([^)]*(gradient|px)/);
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
    expect(s.statusColors.running).toBe("#34d399");
    expect(s.id).toMatch(/^skin-/);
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
