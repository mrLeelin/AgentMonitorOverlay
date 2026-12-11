import { useEffect, useState } from "react";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "./stored.js";

// 自定义外观（皮肤，2026-12-10 用户定，方案 plans/done/studio-custom-skin.md，原型 plans/done/studio-appearance-prototype.html）。
// 一套皮肤只配一次，深色和浅色两套颜色由它推导出来（主色、链接和正文保底 4.5:1），编成一段 CSS 变量覆盖写进
// <style id="amo-skin-vars">，用 light-dark() 跟着现有的主题（data-theme / 跟随系统）切换。皮肤存在这个窗口配置的
// localStorage 里，Studio 的各个窗口（工作台、Focus、Reviewer 页面……）共用，另一个窗口改了靠 storage 事件跟上。
// 「AMO 默认」不写任何覆盖：界面和没有皮肤时完全一样。

export type SkinBaseTone = "graphite" | "black" | "carbon" | "cool" | "warm" | "forest";
export type SkinSurfaceBg = "solid" | "glow" | "dots" | "image";
export type SkinPanelStyle = "flat" | "elevated" | "glass";
export type SkinBorderLevel = "subtle" | "standard" | "crisp";
export type SkinBubbleStyle = "tinted" | "neutral" | "outline" | "gradient";
export type SkinCodeStyle = "blended" | "card" | "bordered";
export type SkinFontPreset = "system" | "sans" | "editorial";
export type SkinMonoPreset = "jetbrains" | "cascadia" | "consolas" | "custom";
export type SkinDensity = "compact" | "standard" | "comfortable";
export type SkinMotion = "smooth" | "snappy";
export type SkinMode = "dark" | "light";

/** 某个模式下单独改的分区底色；enabled 关掉时保留填过的颜色，只是不用。 */
export interface SkinSurfaceOverrides {
  enabled: boolean;
  nav?: string;
  chat?: string;
  canvas?: string;
  dot?: string;
}

export interface SkinConfig {
  id: string;
  name: string;
  // 配色
  brand: string;
  base: SkinBaseTone;
  overrides: Record<SkinMode, SkinSurfaceOverrides>;
  statusColors: { running: string; attention: string; completed: string; selection: string };
  // 背景与层次
  surfaceBg: SkinSurfaceBg;
  /** 本地壁纸在 IndexedDB 里的 id（skinWallpaper.ts）；JSON 里不放图片本身。 */
  bgImageId?: string;
  bgOpacity: number; // 0..100
  bgBlur: number; // 0..24 px
  bgScrim: number; // 0..85 %
  panelStyle: SkinPanelStyle;
  borderLevel: SkinBorderLevel;
  // 阅读与对话
  linkMode: "brand" | "custom";
  linkColor: string;
  linkBrightness: number; // 0..100
  uiFont: SkinFontPreset;
  codeFont: SkinMonoPreset;
  customCodeFont?: string;
  chatFontSize: number; // 12..16 px
  chatLineHeight: number; // 1.45 / 1.6 / 1.8
  contrast: "standard" | "high";
  bubble: SkinBubbleStyle;
  codeStyle: SkinCodeStyle;
  // 形态与进阶
  radius: number; // 0 / 4 / 7 / 12 / 16
  density: SkinDensity;
  motion: SkinMotion;
  customCss: string;
  customCssEnabled: boolean;
}

type BasePalette = { bg: string; nav: string; panel: string; chat: string; canvas: string; dot: string };

/** 六种底色基调；graphite 就是工作台现在的苹果方向（base.css），black 是之前的 Carbon & Indigo。 */
export const SKIN_BASES: Record<SkinBaseTone, { label: string; dark: BasePalette; light: BasePalette }> = {
  graphite: { label: "石墨", dark: { bg: "#161618", nav: "#222225", panel: "#1c1c1e", chat: "#1c1c1e", canvas: "#141416", dot: "#2e2e32" }, light: { bg: "#f5f5f7", nav: "#eeeef2", panel: "#ffffff", chat: "#ffffff", canvas: "#f5f5f7", dot: "#d4d4da" } },
  black: { label: "纯黑", dark: { bg: "#040405", nav: "#0a0a0c", panel: "#0e0f12", chat: "#000000", canvas: "#000000", dot: "#22242c" }, light: { bg: "#f8f9fb", nav: "#f2f3f7", panel: "#ffffff", chat: "#ffffff", canvas: "#f4f5f8", dot: "#cdd2dc" } },
  carbon: { label: "炭灰", dark: { bg: "#141518", nav: "#191b1f", panel: "#1f2127", chat: "#121316", canvas: "#101114", dot: "#2d3038" }, light: { bg: "#f7f7f8", nav: "#efefef", panel: "#ffffff", chat: "#fafafa", canvas: "#f1f2f4", dot: "#c8cbd2" } },
  cool: { label: "冷灰", dark: { bg: "#0d141b", nav: "#121c26", panel: "#172330", chat: "#0a1016", canvas: "#090f15", dot: "#263749" }, light: { bg: "#f4f8fb", nav: "#e9f0f6", panel: "#ffffff", chat: "#f8fbfd", canvas: "#eef4f9", dot: "#bfd0e0" } },
  warm: { label: "暖灰", dark: { bg: "#181411", nav: "#201a16", panel: "#27201b", chat: "#14100d", canvas: "#120f0c", dot: "#3a3028" }, light: { bg: "#efede8", nav: "#e7e3db", panel: "#fbfaf7", chat: "#fbfaf7", canvas: "#eae6de", dot: "#c7bfb0" } },
  forest: { label: "护眼暗绿", dark: { bg: "#0d1512", nav: "#121d19", panel: "#172520", chat: "#09100d", canvas: "#080f0c", dot: "#253b32" }, light: { bg: "#f3f7f4", nav: "#e8efe9", panel: "#fbfdfb", chat: "#f8fbf9", canvas: "#ecf3ee", dot: "#bdd0c2" } },
};

export const SKIN_UI_FONTS: Record<SkinFontPreset, { label: string; css: string }> = {
  system: { label: "系统默认", css: '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif' },
  sans: { label: "无衬线", css: '"Noto Sans SC Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif' },
  editorial: { label: "纸感衬线标题", css: '"Segoe UI", "Microsoft YaHei UI", sans-serif' },
};
const EDITORIAL_DISPLAY = '"Noto Serif SC Variable", "Songti SC", "SimSun", serif';

export const SKIN_CODE_FONTS: Record<Exclude<SkinMonoPreset, "custom">, { label: string; css: string }> = {
  jetbrains: { label: "JetBrains Mono", css: '"JetBrains Mono Variable", "Cascadia Mono", Consolas, monospace' },
  cascadia: { label: "Cascadia Mono", css: '"Cascadia Mono", Consolas, monospace' },
  consolas: { label: "Consolas", css: "Consolas, monospace" },
};

// 苹果方向的五种强调色在前（原型 design/apple-shell 的「强调色」），原来的几种跟在后面。
export const SKIN_BRAND_PRESETS: [string, string][] = [["系统蓝", "#0a84ff"], ["靛紫", "#5e5ce6"], ["系统绿", "#30d158"], ["系统橙", "#ff9f0a"], ["石墨", "#8e8e93"], ["靛蓝", "#5b7cfa"], ["海蓝", "#2584ec"], ["亮青", "#1aabbc"], ["翠绿", "#2ea873"], ["琥珀", "#d98a2b"], ["玫红", "#d95b96"]];
export const SKIN_LINK_PRESETS: [string, string][] = [["亮青", "#22b8cf"], ["天蓝", "#4dabf7"], ["薄荷", "#38d9a9"], ["暖金", "#f0b44c"], ["淡紫", "#b197fc"]];

export const DEFAULT_SKIN_ID = "default";

const SHAPE: Omit<SkinConfig, "id" | "name" | "brand" | "base"> = {
  overrides: { dark: { enabled: false }, light: { enabled: false } },
  statusColors: { running: "#34d399", attention: "#f59e0b", completed: "#a78bfa", selection: "#374999" },
  surfaceBg: "solid",
  bgOpacity: 45,
  bgBlur: 8,
  bgScrim: 48,
  panelStyle: "flat",
  borderLevel: "standard",
  linkMode: "custom",
  linkColor: "#22b8cf",
  linkBrightness: 42,
  uiFont: "system",
  codeFont: "jetbrains",
  chatFontSize: 14,
  chatLineHeight: 1.6,
  contrast: "standard",
  bubble: "tinted",
  codeStyle: "blended",
  radius: 7,
  density: "standard",
  motion: "smooth",
  customCss: "",
  customCssEnabled: false,
};

function preset(patch: Partial<SkinConfig> & Pick<SkinConfig, "id" | "name" | "brand" | "base">): SkinConfig {
  return {
    ...structuredClone(SHAPE),
    ...patch,
    statusColors: { ...SHAPE.statusColors, ...patch.statusColors },
    overrides: { dark: { enabled: false, ...patch.overrides?.dark }, light: { enabled: false, ...patch.overrides?.light } },
  };
}

export const BUILTIN_SKINS: readonly SkinConfig[] = [
  preset({ id: DEFAULT_SKIN_ID, name: "AMO 默认", brand: "#0a84ff", base: "graphite" }),
  preset({ id: "paper", name: "纸感编辑部", brand: "#3d6cb9", base: "warm", uiFont: "editorial", linkMode: "brand", radius: 4, borderLevel: "crisp" }),
  preset({ id: "cyan", name: "深海青", brand: "#1aabbc", base: "cool", surfaceBg: "glow", panelStyle: "glass", linkMode: "brand", linkBrightness: 52, bubble: "gradient" }),
  preset({ id: "forest", name: "森林苔", brand: "#2ea873", base: "forest", surfaceBg: "dots", linkColor: "#38d9a9", linkBrightness: 40, codeStyle: "card" }),
  preset({ id: "amber", name: "暖琥珀", brand: "#d98a2b", base: "warm", linkColor: "#f0b44c", linkBrightness: 44, contrast: "high", bubble: "neutral", radius: 12, density: "comfortable", panelStyle: "elevated" }),
];

export const isBuiltinSkin = (id: string) => BUILTIN_SKINS.some((s) => s.id === id);

// ---- 颜色 ----------------------------------------------------------------------------------------------------------

/** #rgb / #rrggbb（大小写都行）→ 小写 #rrggbb；别的返回 null。 */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return "#" + [...v.slice(1)].map((c) => c + c).join("");
  return null;
}

const channels = (hex: string) => (hex.slice(1).match(/../g) ?? []).map((v) => parseInt(v, 16));

/** a 往 b 走 f（0..1）。 */
export function mix(a: string, b: string, f: number): string {
  const tb = channels(b);
  return "#" + channels(a).map((v, i) => Math.round(v + ((tb[i] ?? v) - v) * f).toString(16).padStart(2, "0")).join("");
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = channels(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function luminance(hex: string): number {
  const w = [0.2126, 0.7152, 0.0722];
  return channels(hex).reduce((s, c, i) => {
    const v = c / 255;
    return s + w[i]! * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
}

/** WCAG 对比度（1..21）。 */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** 颜色在 bg 上不够 min 时，往白或黑（哪个对 bg 对比更高往哪个）推，推到刚好够为止。 */
export function ensureContrast(color: string, bg: string, min: number): string {
  if (contrastRatio(color, bg) >= min) return color;
  const toward = contrastRatio("#ffffff", bg) > contrastRatio("#000000", bg) ? "#ffffff" : "#000000";
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    if (contrastRatio(mix(color, toward, mid), bg) >= min) hi = mid;
    else lo = mid;
  }
  return mix(color, toward, hi);
}

// ---- 推导 ----------------------------------------------------------------------------------------------------------

/** 一个模式下由皮肤推出来的全部颜色；编辑器的预览和写进窗口的 CSS 用的是同一份。 */
export interface SkinPalette {
  bg: string;
  /** 不透明的窗口底色（bg 在有光晕或壁纸时是半透明的）。 */
  bgSolid: string;
  header: string;
  nav: string;
  panel: string;
  raised: string;
  chip: string;
  chat: string;
  chatHex: string;
  canvas: string;
  canvasDot: string;
  accent: string;
  accentHover: string;
  cta: string;
  ctaHover: string;
  ctaInk: string;
  link: string;
  ink: string;
  reply: string;
  muted: string;
  faint: string;
  line: string;
  lineStrong: string;
  selected: string;
  tint: string;
  tintStrong: string;
  /** 气泡底色；渐变气泡时是渐变的起点，bubbleTo 是终点（其余风格两者相同）。 */
  bubble: string;
  bubbleTo: string;
  bubbleBorder: string;
  codeBg: string;
  codeInk: string;
  codeBorder: string;
  /** 轻投影的阴影色；扁平时为 transparent。 */
  shadow: string;
  running: string;
  runningText: string;
  attention: string;
  attentionBg: string;
  attentionBorder: string;
  completed: string;
  selection: string;
}

export function deriveSkin(skin: SkinConfig, mode: SkinMode): SkinPalette {
  const dark = mode === "dark";
  const toward = dark ? "#ffffff" : "#000000";
  const base = SKIN_BASES[skin.base][mode];
  const ov = skin.overrides[mode];
  const pick = (v: string | undefined, fallback: string) => (ov.enabled && normalizeHex(v)) || fallback;
  const navHex = pick(ov.nav, base.nav);
  const chatHex = pick(ov.chat, base.chat);
  const canvas = pick(ov.canvas, base.canvas);
  const canvasDot = pick(ov.dot, base.dot);

  const accent = ensureContrast(skin.brand, base.panel, 4.5);
  const linkBase = skin.linkMode === "custom" ? skin.linkColor : skin.brand;
  const link = mix(ensureContrast(linkBase, chatHex, 4.5), toward, skin.linkBrightness * 0.0065);
  const ctaInk = contrastRatio(skin.brand, "#ffffff") >= 3 ? "#ffffff" : "#111318";
  const high = skin.contrast === "high";
  const ink = dark ? (high ? "#ffffff" : "#f1f3f7") : high ? "#0d0f14" : "#1b2028";
  const reply = dark ? (high ? "#f5f7fa" : "#dcdde2") : high ? "#111318" : "#22262e";
  const muted = dark ? (high ? "#bac2d0" : "#969eab") : high ? "#3d434f" : "#555c6a";
  const faint = dark ? (high ? "#8a93a3" : "#6c727e") : high ? "#5c6370" : "#767d8a";

  const borderStep = skin.borderLevel === "subtle" ? (dark ? 0.08 : 0.07) : skin.borderLevel === "crisp" ? (dark ? 0.24 : 0.22) : dark ? 0.14 : 0.13;
  const line = mix(base.panel, toward, borderStep);
  const lineStrong = mix(base.panel, toward, Math.min(0.4, borderStep + 0.1));
  const selected = mix(navHex, skin.brand, dark ? 0.24 : 0.14);

  let bubble = mix(chatHex, skin.brand, dark ? 0.24 : 0.14);
  let bubbleTo = bubble;
  let bubbleBorder = "transparent";
  if (skin.bubble === "neutral") bubble = mix(chatHex, toward, dark ? 0.12 : 0.07);
  if (skin.bubble === "outline") {
    bubble = bubbleTo = "transparent";
    bubbleBorder = lineStrong;
  }
  if (skin.bubble === "gradient") {
    bubble = mix(chatHex, skin.brand, dark ? 0.34 : 0.2);
    bubbleTo = mix(chatHex, link, dark ? 0.2 : 0.12);
    bubbleBorder = rgba(accent, 0.35);
  }

  // 有光晕、点阵或壁纸时，底层要透出来：窗口底色半透明，毛玻璃再把面板也变成半透明。
  const textured = skin.surfaceBg !== "solid";
  const glass = skin.panelStyle === "glass" && textured;
  const see = (hex: string, alphaDark: number, alphaLight: number) => rgba(hex, dark ? alphaDark : alphaLight);

  let codeBg = dark ? mix(chatHex, "#ffffff", 0.09) : mix(chatHex, "#000000", 0.05);
  let codeBorder = "transparent";
  if (skin.codeStyle === "card") codeBg = dark ? "#07080a" : "#eceef3";
  if (skin.codeStyle === "bordered") codeBorder = lineStrong;

  const status = skin.statusColors;
  return {
    bg: textured ? see(base.bg, 0.55, 0.62) : base.bg,
    bgSolid: base.bg,
    header: glass ? see(base.bg, 0.72, 0.8) : base.bg,
    nav: glass ? see(navHex, 0.72, 0.8) : navHex,
    panel: glass ? see(base.panel, 0.72, 0.78) : base.panel,
    raised: mix(base.panel, toward, dark ? 0.05 : 0.035),
    chip: mix(base.panel, toward, dark ? 0.08 : 0.06),
    chat: textured ? see(chatHex, glass ? 0.56 : 0.76, glass ? 0.66 : 0.82) : chatHex,
    chatHex,
    canvas,
    canvasDot,
    accent,
    accentHover: mix(accent, toward, 0.18),
    cta: skin.brand,
    ctaHover: mix(skin.brand, toward, 0.12),
    ctaInk,
    link,
    ink,
    reply,
    muted,
    faint,
    line,
    lineStrong,
    selected,
    tint: mix(base.panel, skin.brand, dark ? 0.1 : 0.06),
    tintStrong: mix(base.panel, skin.brand, dark ? 0.18 : 0.12),
    bubble,
    bubbleTo,
    bubbleBorder,
    codeBg,
    codeInk: dark ? "#f4f6fa" : "#171a21",
    codeBorder,
    shadow: skin.panelStyle === "elevated" ? (dark ? "rgba(0, 0, 0, 0.45)" : "rgba(15, 23, 42, 0.1)") : "transparent",
    running: status.running,
    runningText: ensureContrast(status.running, base.panel, 4.5),
    attention: ensureContrast(status.attention, base.panel, 4.5),
    attentionBg: mix(base.panel, status.attention, dark ? 0.14 : 0.16),
    attentionBorder: mix(base.panel, status.attention, 0.4),
    completed: ensureContrast(status.completed, base.panel, 4.5),
    selection: dark ? status.selection : mix("#ffffff", status.selection, 0.3),
  };
}

// ---- 编成 CSS ------------------------------------------------------------------------------------------------------

const DENSITY: Record<SkinDensity, { s: number; m: number; l: number; px: number }> = {
  compact: { s: 24, m: 28, l: 32, px: 10 },
  standard: { s: 26, m: 30, l: 36, px: 12 },
  comfortable: { s: 28, m: 34, l: 40, px: 14 },
};

/** 字体名只留字母、数字、空格和连字符，免得用户填的东西把 CSS 写坏。 */
const safeFontName = (name: string) => name.replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 60);

function codeFontCss(skin: SkinConfig): string {
  if (skin.codeFont === "custom") {
    const name = safeFontName(skin.customCodeFont ?? "");
    return name ? `"${name}", ${SKIN_CODE_FONTS.jetbrains.css}` : SKIN_CODE_FONTS.jetbrains.css;
  }
  return SKIN_CODE_FONTS[skin.codeFont].css;
}

/**
 * 皮肤 → 一段 CSS。默认皮肤返回空串（不覆盖任何东西）。选择器都挂在 :root[data-skin] 下，特异性比 base.css 的
 * :root[data-theme] 和 workbench.css 的 .studio-workbench 高，不靠 !important。wallpaperUrl 是壁纸的 blob 地址。
 */
export function compileSkinCss(skin: SkinConfig, wallpaperUrl?: string): string {
  if (skin.id === DEFAULT_SKIN_ID) return "";
  const d = deriveSkin(skin, "dark");
  const l = deriveSkin(skin, "light");
  const ld = (k: keyof SkinPalette) => (l[k] === d[k] ? l[k] : `light-dark(${l[k]}, ${d[k]})`);
  const density = DENSITY[skin.density];
  const r = skin.radius;
  const ui = SKIN_UI_FONTS[skin.uiFont].css;
  const vars: [string, string][] = [
    ["--bg", ld("bg")],
    ["--bg-header", ld("header")],
    ["--bg-nav", ld("nav")],
    ["--panel", ld("panel")],
    ["--panel-raised", ld("raised")],
    ["--panel-float", ld("panel")],
    ["--menu-bg", ld("raised")],
    ["--menu-hover", ld("chip")],
    ["--chip", ld("chip")],
    ["--selected", ld("selected")],
    ["--tint", ld("tint")],
    ["--tint-strong", ld("tintStrong")],
    ["--border", ld("line")],
    ["--border-strong", ld("lineStrong")],
    ["--divider", ld("line")],
    ["--group-border", ld("lineStrong")],
    ["--text", ld("ink")],
    ["--text-dim", ld("muted")],
    ["--text-faint", ld("faint")],
    ["--primary", ld("accent")],
    ["--primary-hover", ld("accentHover")],
    ["--on-primary", ld("ctaInk")],
    ["--action-fill", ld("cta")],
    ["--action-fill-hover", ld("ctaHover")],
    ["--running", ld("running")],
    ["--running-text", ld("runningText")],
    ["--attention", ld("attention")],
    ["--attention-bg", ld("attentionBg")],
    ["--attention-border", ld("attentionBorder")],
    ["--completed-text", ld("completed")],
    ["--selection", ld("selection")],
    ["--canvas-bg", ld("canvas")],
    ["--canvas-dot", ld("canvasDot")],
    ["--chat-bubble", ld("bubble")],
    ["--chat-label", ld("ink")],
    ["--chat-dim", ld("muted")],
    ["--chat-caption", ld("faint")],
    ["--chat-brand", ld("accent")],
    ["--chat-brand-dim", ld("accentHover")],
    ["--chat-file-link", ld("link")],
    ["--chat-code-bg", ld("codeBg")],
    ["--chat-hairline", ld("line")],
    ["--chat-input-bg", ld("panel")],
    ["--chat-input-border", ld("lineStrong")],
    ["--font-ui", ui],
    ["--font-display", skin.uiFont === "editorial" ? EDITORIAL_DISPLAY : ui],
    ["--font-code", codeFontCss(skin)],
    ["--r-s", `${Math.round(r * 0.55)}px`],
    ["--r-m", `${r}px`],
    ["--r-l", `${Math.round(r * 1.4)}px`],
    ["--r-btn", `${r}px`],
    ["--ctl-s", `${density.s}px`],
    ["--ctl", `${density.m}px`],
    ["--ctl-l", `${density.l}px`],
    ["--ctl-px", `${density.px}px`],
  ];
  const out: string[] = [];
  // body 也要写：workbench.css 把工作台的变量挂在 body.studio-workbench 上，只写 :root 会被它盖住。:not(#…) 只为抬高
  // 特异性：base.css / chat.css 跟随系统浅色时用的是 :root:not([data-theme=…]):not(…)。
  out.push(`:root[data-skin]:not(#amo-no-skin), :root[data-skin]:not(#amo-no-skin) body {\n${vars.map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`);
  // 对话区：workbench.css 在深色下单独写死了底色、正文和代码块，这里一起接过来。
  // 设置窗口有自己的一套底色（settings.css 的 .modal.settings-modal），也接到皮肤上。
  out.push(`:root[data-skin] .modal.settings-modal { --settings-canvas: ${ld("bgSolid")}; --settings-card: ${ld("panel")}; --settings-card-hover: ${ld("raised")}; --settings-well: ${ld("chip")}; --settings-active: ${ld("selected")}; --settings-border: ${ld("line")}; --settings-border-strong: ${ld("lineStrong")}; --settings-divider: ${ld("line")}; }`);
  out.push(`:root[data-skin] .thread-col { background: ${ld("chat")}; --chat-file-link: ${ld("link")}; }`);
  out.push(`:root[data-skin] .thread-col .msg-agent { color: ${ld("reply")}; }`);
  out.push(`:root[data-skin] .thread-col .msg-agent .md-code:not(a *) { background: ${ld("codeBg")}; border-color: ${ld("codeBorder")}; color: ${ld("codeInk")}; }`);
  out.push(`:root[data-skin] .msg-agent .md-pre, :root[data-skin] .msg-agent .md-codeblock { background: ${ld("codeBg")}; border-color: ${ld("codeBorder")}; }`);
  const bubbleBg = skin.bubble === "gradient" ? `linear-gradient(135deg, ${ld("bubble")}, ${ld("bubbleTo")})` : ld("bubble");
  out.push(`:root[data-skin] :is(.msg-user, .q-reply) { background: ${bubbleBg}; border: 1px solid ${ld("bubbleBorder")}; }`);
  out.push(`:root[data-skin] .thread ::selection { background: ${ld("selection")}; color: ${ld("ink")}; }`);
  out.push(`:root[data-skin] .thread-inner { font-size: ${skin.chatFontSize}px; line-height: ${skin.chatLineHeight}; }`);
  if (skin.panelStyle === "elevated") out.push(`:root[data-skin] :is(.card, .canvas-card, .composer-card) { box-shadow: 0 5px 16px ${ld("shadow")}; }`);
  if (skin.panelStyle === "glass" && skin.surfaceBg !== "solid") out.push(`:root[data-skin] :is(.card, .canvas-card, .composer-card, .topbar, .thread-head) { backdrop-filter: blur(10px); }`);
  out.push(...surfaceCss(skin, d, l, wallpaperUrl));
  if (skin.motion === "snappy") out.push(`:root[data-skin] *, :root[data-skin] *::before, :root[data-skin] *::after { transition-duration: 0s !important; animation-duration: 0s !important; }`);
  return out.join("\n");
}

/** 光晕、点阵、壁纸画在工作台窗口最底下（Focus 和桌宠的窗口是透明的，不画）。 */
function surfaceCss(skin: SkinConfig, d: SkinPalette, l: SkinPalette, wallpaperUrl?: string): string[] {
  const layer = ":root[data-skin] body.studio-workbench::before";
  const pos = "content: \"\"; position: fixed; inset: 0; z-index: -1; pointer-events: none;";
  const out = [":root[data-skin] body.studio-workbench { isolation: isolate; background-color: light-dark(" + SKIN_BASES[skin.base].light.bg + ", " + SKIN_BASES[skin.base].dark.bg + "); }"];
  if (skin.surfaceBg === "glow") {
    out.push(`${layer} { ${pos} background: radial-gradient(circle at 18% 12%, light-dark(${rgba(skin.brand, 0.16)}, ${rgba(skin.brand, 0.28)}), transparent 55%), radial-gradient(circle at 88% 85%, light-dark(${rgba(l.link, 0.12)}, ${rgba(d.link, 0.22)}), transparent 50%); }`);
  } else if (skin.surfaceBg === "dots") {
    out.push(`${layer} { ${pos} background-image: radial-gradient(light-dark(${rgba(l.accent, 0.22)}, ${rgba(d.accent, 0.24)}) 1px, transparent 1px); background-size: 14px 14px; }`);
  } else if (skin.surfaceBg === "image" && wallpaperUrl && /^(blob:|data:image\/)/.test(wallpaperUrl)) {
    const scrim = skin.bgScrim / 100;
    out.push(`${layer} { ${pos} background: url("${wallpaperUrl.replace(/["\\\n]/g, "")}") center / cover no-repeat; opacity: ${skin.bgOpacity / 100}; filter: blur(${skin.bgBlur}px); transform: scale(1.06); }`);
    out.push(`:root[data-skin] body.studio-workbench::after { ${pos} background: light-dark(rgba(255, 255, 255, ${scrim}), rgba(0, 0, 0, ${scrim})); }`);
  } else return [];
  return out;
}

// ---- 存储 ----------------------------------------------------------------------------------------------------------

const ACTIVE_KEY = "amo.skin.active";
const CUSTOM_KEY = "amo.skin.custom";
const LOCAL_EVENT = "amo:skin";
const STYLE_ID = "amo-skin-vars";
const CUSTOM_STYLE_ID = "amo-skin-custom";

const oneOf = <T extends string>(v: unknown, list: readonly T[], fallback: T): T => (list.includes(v as T) ? (v as T) : fallback);
const num = (v: unknown, min: number, max: number, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
const hex = (v: unknown, fallback: string) => normalizeHex(v) ?? fallback;

function normalizeOverrides(v: unknown): SkinSurfaceOverrides {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out: SkinSurfaceOverrides = { enabled: o.enabled === true };
  for (const k of ["nav", "chat", "canvas", "dot"] as const) {
    const h = normalizeHex(o[k]);
    if (h) out[k] = h;
  }
  return out;
}

/** 存着的或导入的皮肤 → 完整的 SkinConfig；没有主色或底色基调不认识时返回 null，其余字段缺了或坏了用默认值。 */
export function normalizeSkin(raw: unknown): SkinConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const brand = normalizeHex(s.brand);
  if (!brand || typeof s.base !== "string" || !(s.base in SKIN_BASES)) return null;
  const st = (s.statusColors && typeof s.statusColors === "object" ? s.statusColors : {}) as Record<string, unknown>;
  const ov = (s.overrides && typeof s.overrides === "object" ? s.overrides : {}) as Record<string, unknown>;
  return {
    id: typeof s.id === "string" && s.id ? s.id.slice(0, 64) : newSkinId(),
    name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 24) : "我的皮肤",
    brand,
    base: s.base as SkinBaseTone,
    overrides: { dark: normalizeOverrides(ov.dark), light: normalizeOverrides(ov.light) },
    statusColors: {
      running: hex(st.running, SHAPE.statusColors.running),
      attention: hex(st.attention, SHAPE.statusColors.attention),
      completed: hex(st.completed, SHAPE.statusColors.completed),
      selection: hex(st.selection, SHAPE.statusColors.selection),
    },
    surfaceBg: oneOf(s.surfaceBg, ["solid", "glow", "dots", "image"], "solid"),
    ...(typeof s.bgImageId === "string" && s.bgImageId ? { bgImageId: s.bgImageId } : {}),
    bgOpacity: num(s.bgOpacity, 0, 100, SHAPE.bgOpacity),
    bgBlur: num(s.bgBlur, 0, 24, SHAPE.bgBlur),
    bgScrim: num(s.bgScrim, 0, 85, SHAPE.bgScrim),
    panelStyle: oneOf(s.panelStyle, ["flat", "elevated", "glass"], "flat"),
    borderLevel: oneOf(s.borderLevel, ["subtle", "standard", "crisp"], "standard"),
    linkMode: oneOf(s.linkMode, ["brand", "custom"], "custom"),
    linkColor: hex(s.linkColor, SHAPE.linkColor),
    linkBrightness: num(s.linkBrightness, 0, 100, SHAPE.linkBrightness),
    uiFont: oneOf(s.uiFont, ["system", "sans", "editorial"], "system"),
    codeFont: oneOf(s.codeFont, ["jetbrains", "cascadia", "consolas", "custom"], "jetbrains"),
    ...(typeof s.customCodeFont === "string" ? { customCodeFont: safeFontName(s.customCodeFont) } : {}),
    chatFontSize: num(s.chatFontSize, 12, 16, SHAPE.chatFontSize),
    chatLineHeight: num(s.chatLineHeight, 1.3, 2, SHAPE.chatLineHeight),
    contrast: oneOf(s.contrast, ["standard", "high"], "standard"),
    bubble: oneOf(s.bubble, ["tinted", "neutral", "outline", "gradient"], "tinted"),
    codeStyle: oneOf(s.codeStyle, ["blended", "card", "bordered"], "blended"),
    radius: num(s.radius, 0, 16, SHAPE.radius),
    density: oneOf(s.density, ["compact", "standard", "comfortable"], "standard"),
    motion: oneOf(s.motion, ["smooth", "snappy"], "smooth"),
    customCss: typeof s.customCss === "string" ? s.customCss.slice(0, 20000) : "",
    customCssEnabled: s.customCssEnabled === true,
  };
}

export const newSkinId = () => `skin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** 用户自己的皮肤（内置的不存）。 */
export function customSkins(): SkinConfig[] {
  const raw = readStoredJson(CUSTOM_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeSkin).filter((s): s is SkinConfig => s !== null && !isBuiltinSkin(s.id));
}

export const allSkins = (): SkinConfig[] => [...BUILTIN_SKINS, ...customSkins()];

export function activeSkinId(): string {
  const id = readStored(ACTIVE_KEY);
  return id && allSkins().some((s) => s.id === id) ? id : DEFAULT_SKIN_ID;
}

export function activeSkin(): SkinConfig {
  const id = activeSkinId();
  return allSkins().find((s) => s.id === id) ?? BUILTIN_SKINS[0]!;
}

function notify(): void {
  window.dispatchEvent(new Event(LOCAL_EVENT));
}

export function setActiveSkin(id: string): void {
  writeStored(ACTIVE_KEY, id === DEFAULT_SKIN_ID ? null : id);
  applySkin();
  notify();
}

/** 存一套自己的皮肤（同 id 覆盖）；内置的 id 不收。 */
export function saveCustomSkin(skin: SkinConfig): void {
  if (isBuiltinSkin(skin.id)) return;
  writeStoredJson(CUSTOM_KEY, [...customSkins().filter((s) => s.id !== skin.id), skin]);
  applySkin();
  notify();
}

export function deleteCustomSkin(id: string): void {
  writeStoredJson(CUSTOM_KEY, customSkins().filter((s) => s.id !== id));
  if (readStored(ACTIVE_KEY) === id) writeStored(ACTIVE_KEY, null);
  applySkin();
  notify();
}

// ---- 写进窗口 ------------------------------------------------------------------------------------------------------

// 壁纸：图片在 IndexedDB 里（skinWallpaper.ts），这里只记已经读出来的 blob 地址。套皮肤时遇到还没读的壁纸，交给
// 读取器异步去读，读好了再把刚才那套皮肤重新套一次。
const wallpaperUrls = new Map<string, string>();
let wallpaperLoader: ((id: string) => void) | null = null;
let current: SkinConfig | undefined;

export function setWallpaperLoader(load: (id: string) => void): void {
  wallpaperLoader = load;
}

/** 壁纸读出来了（或刚上传），记下它的地址并重新套一次当前的皮肤。 */
export function registerWallpaperUrl(id: string, url: string): void {
  if (wallpaperUrls.get(id) === url) return;
  wallpaperUrls.set(id, url);
  if (current?.bgImageId === id) applySkin(current);
}

export const wallpaperUrlFor = (id: string | undefined) => (id ? wallpaperUrls.get(id) : undefined);

// 附加 CSS 写坏了界面（连设置都点不开）时的出口：Ctrl+Alt+Shift+K 暂停所有皮肤的附加 CSS，记在本机，再按一次恢复。
const CSS_PAUSED_KEY = "amo.skin.cssPaused";
export const customCssPaused = () => readStored(CSS_PAUSED_KEY) === "1";

export function setCustomCssPaused(paused: boolean): void {
  writeStored(CSS_PAUSED_KEY, paused ? "1" : null);
  applySkin(current);
  notify();
}

export const isSkinRescueKey = (e: Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "metaKey" | "code">) => e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && e.code === "KeyK";

function styleEl(id: string): HTMLStyleElement {
  let el = document.getElementById(id) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = id;
    document.head.append(el);
  } else if (el !== document.head.lastElementChild) document.head.append(el); // 留在所有样式表后面
  return el;
}

/** 把一套皮肤（默认是正在用的）写进这个窗口；编辑器「同步预览到当前窗口」也走这里。 */
export function applySkin(skin: SkinConfig = activeSkin()): void {
  current = skin;
  const root = document.documentElement;
  const url = wallpaperUrlFor(skin.bgImageId);
  if (skin.surfaceBg === "image" && skin.bgImageId && !url) wallpaperLoader?.(skin.bgImageId);
  const css = compileSkinCss(skin, url);
  if (css) root.dataset.skin = skin.id;
  else delete root.dataset.skin;
  styleEl(STYLE_ID).textContent = css;
  // 附加 CSS 放在自己的 <style> 里，在皮肤变量后面；暂停时整段不写。
  styleEl(CUSTOM_STYLE_ID).textContent = css && skin.customCssEnabled && !customCssPaused() ? skin.customCss : "";
}

/** 另一个窗口换了皮肤或改了皮肤，这个窗口跟上；再装上暂停附加 CSS 的快捷键。 */
export function followSkinChanges(onRescue?: (paused: boolean) => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === ACTIVE_KEY || e.key === CUSTOM_KEY || e.key === CSS_PAUSED_KEY || e.key === null) {
      applySkin();
      notify();
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (!isSkinRescueKey(e)) return;
    e.preventDefault();
    const paused = !customCssPaused();
    setCustomCssPaused(paused);
    onRescue?.(paused);
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("keydown", onKey, true);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("keydown", onKey, true);
  };
}

/** 设置里的皮肤列表和当前皮肤，跟着本窗口和别的窗口的改动刷新。 */
export function useSkins(): { skins: SkinConfig[]; activeId: string; cssPaused: boolean } {
  const read = () => ({ skins: allSkins(), activeId: activeSkinId(), cssPaused: customCssPaused() });
  const [state, setState] = useState(read);
  useEffect(() => {
    const follow = () => setState(read());
    window.addEventListener(LOCAL_EVENT, follow);
    return () => window.removeEventListener(LOCAL_EVENT, follow);
  }, []);
  return state;
}
