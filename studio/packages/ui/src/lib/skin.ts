import { useEffect, useState } from "react";
import { setRunnerMotion, type RunnerMotion } from "../board/runnerMotion.js";
import { writePetSkin, type PetSkin } from "../focus/petSkin.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "./stored.js";

// 自定义外观（皮肤，2026-12-10 用户定，方案 plans/done/studio-custom-skin.md，原型 plans/done/studio-appearance-prototype.html）。
// 一套皮肤只配一次，深色和浅色两套颜色由它推导出来（主色、链接和正文保底 4.5:1），编成一段 CSS 变量覆盖写进
// <style id="amo-skin-vars">，用 light-dark() 跟着现有的主题（data-theme / 跟随系统）切换。皮肤存在这个窗口配置的
// localStorage 里，Studio 的各个窗口（工作台、Focus、Reviewer 页面……）共用，另一个窗口改了靠 storage 事件跟上。
// 「AMO 默认」不写任何覆盖：界面和没有皮肤时完全一样。

export type SkinBaseTone = "black" | "carbon" | "cool" | "warm" | "forest";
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
export type SkinBotStatusStyle = "ring" | "badge" | "split" | "bar" | "dock" | "dots" | "pill";
export type SkinBotFrameStyle = "circle" | "squircle" | "double" | "none";
/** 收起态侧栏机器人名称识别方式（2026-12-16 用户定）：悬停浮层抽屉（V3）或 Dock 药丸 + Alt 全员亮牌（V10）。 */
export type SkinBotRailNameMode = "none" | "drawer" | "dock";
export type SkinBotWorkingAnim = "spin" | "pulse" | "none";
export type SkinBotExpandedMulti = "chips" | "dots" | "preview";
/** 拖动机器人时可投递区域与空间感应高亮的动态皮肤（原 V1–V8 + 空间降噪 S1–S12）。 */
export type SkinBotDragStyle =
  | "marching" | "orbit" | "hud" | "radar" | "pulse" | "prism" | "beacon" | "stripe"
  | "spotlight" | "tether" | "edge-magnet" | "sonar" | "compass" | "rim-light" | "firefly" | "prism-caustics" | "plasma-arc" | "stardust" | "aurora-ribbon" | "holo-scan";
export const SPATIAL_BOT_DRAG_STYLES: ReadonlySet<SkinBotDragStyle> = new Set([
  "spotlight", "tether", "edge-magnet", "sonar", "compass", "rim-light", "firefly", "prism-caustics", "plasma-arc", "stardust", "aurora-ribbon", "holo-scan",
]);
/** 拖动机器人时右键呼出的 GTA 风格径向轮盘皮肤（5 版）。 */
export type SkinBotWheelStyle = "tactical" | "pills" | "orbs" | "airy-solid" | "aurora-jewel";
/** 成长工坊星盘天赋树外观（2026-12-17 用户定，3 版精修：日食双轨 / 自由星座 / 琉璃天文馆）。 */
export type SkinBotAstrolabeStyle = "eclipse" | "constellation" | "prism";
/** 折叠侧栏机器人文件夹卫星轨道皮肤（2026-12-29 用户选定 7 版，默认 V11 游标卡尺弧）。 */
export type SkinBotOrbitStyle = "vernier" | "hairline" | "bezier" | "band" | "constellation" | "double-rail" | "aperture";
export type SkinCanvasPattern = "dots" | "grid" | "plain";
export type SkinCanvasEdge = "solid" | "dashed" | "glow";
export type SkinComposerStyle = "floating" | "flat" | "accent";
export type SkinProcessStyle = "minimal" | "card" | "rail";
/** 对话中计划任务左侧连续时间轴的运行态动效皮肤（2026-12-22 用户选定 9 版 + 静止）。 */
export type SkinTimelineMotion =
  | "ecg"
  | "monsoon"
  | "pixel-snake"
  | "matrix-rain"
  | "pinball"
  | "fiber"
  | "comet"
  | "heartbeat"
  | "synapse"
  | "none";
export type SkinNavActiveStyle = "fill" | "bar" | "outline";
export type SkinScrollbarStyle = "thin" | "hidden" | "accent";
export type SkinLinkStyle = "ink-glyph" | "soft-chip" | "split-badge" | "underline-accent" | "prism-outline";
export type SkinLinkPalette = "semantic" | "brand" | "dual";

export interface SkinLinkColors {
  task: string;
  topic: string;
  project: string;
  session: string;
  bot: string;
  file: string;
  url: string;
  skill: string;
  action: string;
  anno: string;
}

export interface SkinLinkConfig {
  /** 5 版统一超链接形态：轻墨微标 / 柔和芯片 / 双段语义标 / 极简底线 / 微光棱镜。 */
  style: SkinLinkStyle;
  /** 配色策略：semantic（10 类语义分色）/ brand（围绕品牌色相和谐偏移）/ dual（站内主色 + 文件外链青色）。 */
  palette: SkinLinkPalette;
  /** 长会话超链接最大宽度（12..44 ch），防止超长会话标题撑破行内排版。 */
  sessionMaxCh: number;
  /** 是否在超链接前缀显示类型图标。 */
  showIcon: boolean;
  /** 语义分色模式下各类超链接基础色（自动推导深浅并保底 WCAG 4.5:1）。 */
  colors: SkinLinkColors;
}

export interface SkinBotStatusColors {
  help: string;
  review: string;
  archivable: string;
  working: string;
  queued: string;
  waiting: string;
  unread: string;
}

export interface SkinBotStatusConfig {
  frame: SkinBotFrameStyle;
  railName: SkinBotRailNameMode;
  style: SkinBotStatusStyle;
  thickness: number; // 1.2..3.8 px
  gap: number; // 0..3.5 px
  cutDeg: number; // 0..22 deg
  glow: number; // 0..100 %
  maxSegments: number; // 3..8
  spinSeconds: number; // 1.5..10 s
  workingAnim: SkinBotWorkingAnim;
  helpPulse: boolean;
  expandedMulti: SkinBotExpandedMulti;
  expandedRing: boolean;
  dragStyle: SkinBotDragStyle;
  wheelStyle: SkinBotWheelStyle;
  astrolabeStyle: SkinBotAstrolabeStyle;
  orbitStyle: SkinBotOrbitStyle;
  colors: SkinBotStatusColors;
}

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
  /** 明暗归入皮肤本身（2026-12-15 用户定）：选皮肤即切深浅，不再在「界面 → 主题」重复设置。 */
  mode: SkinMode;
  // 配色
  brand: string;
  base: SkinBaseTone;
  overrides: Record<SkinMode, SkinSurfaceOverrides>;
  statusColors: { running: string; attention: string; completed: string; selection: string };
  diffColors: { add: string; del: string };
  // 背景与层次
  surfaceBg: SkinSurfaceBg;
  /** 本地壁纸在 IndexedDB 里的 id（skinWallpaper.ts）；JSON 里不放图片本身。 */
  bgImageId?: string;
  bgOpacity: number; // 0..100
  bgBlur: number; // 0..24 px
  bgScrim: number; // 0..85 %
  /** 全局界面亮度（85..135 %）：在 HDR 或偏暗屏幕上直接提亮整窗画面。 */
  brightness: number;
  /** 全局氛围泛光强度（0..100 %）：多层 Bloom 泛光，覆盖光晕、按钮、选中项、气泡与状态环。 */
  glowIntensity: number;
  panelStyle: SkinPanelStyle;
  borderLevel: SkinBorderLevel;
  canvasPattern: SkinCanvasPattern;
  canvasEdge: SkinCanvasEdge;
  focusOpacity: number; // 65..100 %
  focusGlow: boolean;
  // 阅读与对话
  linkMode: "brand" | "custom";
  linkColor: string;
  linkBrightness: number; // 0..100
  /** 统一超链接系统（2026-12-16）：覆盖任务/专题/项目/会话/Bot/文件/目录/网页/技能/指令/批注的形态与语义色板。 */
  linkConfig: SkinLinkConfig;
  uiFont: SkinFontPreset;
  codeFont: SkinMonoPreset;
  customCodeFont?: string;
  chatFontSize: number; // 12..16 px
  chatLineHeight: number; // 1.45 / 1.6 / 1.8
  contrast: "standard" | "high";
  bubble: SkinBubbleStyle;
  codeStyle: SkinCodeStyle;
  composerStyle: SkinComposerStyle;
  processStyle: SkinProcessStyle;
  /** 计划任务左侧连续时间轴的运行态动效皮肤。 */
  timelineMotion: SkinTimelineMotion;
  // 机器人状态（折叠态 + 展开态自由定制）
  botStatus: SkinBotStatusConfig;
  // 形态与进阶（含侧栏、滚动条、桌宠与状态小人）
  navActiveStyle: SkinNavActiveStyle;
  scrollbarStyle: SkinScrollbarStyle;
  petSkin: PetSkin;
  runnerMotion: RunnerMotion;
  radius: number; // 0 / 4 / 7 / 12 / 16
  density: SkinDensity;
  motion: SkinMotion;
  customCss: string;
  customCssEnabled: boolean;
}

type BasePalette = { bg: string; nav: string; panel: string; chat: string; canvas: string; dot: string };

/** 五种底色基调；black 的深色值就是工作台现在的 Carbon & Indigo。 */
export const SKIN_BASES: Record<SkinBaseTone, { label: string; dark: BasePalette; light: BasePalette }> = {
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

export const SKIN_BRAND_PRESETS: [string, string][] = [["靛蓝", "#5b7cfa"], ["海蓝", "#2584ec"], ["亮青", "#1aabbc"], ["翠绿", "#2ea873"], ["琥珀", "#d98a2b"], ["玫红", "#d95b96"]];
export const SKIN_LINK_PRESETS: [string, string][] = [["亮青", "#22b8cf"], ["天蓝", "#4dabf7"], ["薄荷", "#38d9a9"], ["暖金", "#f0b44c"], ["淡紫", "#b197fc"]];

export const SKIN_LINK_STYLES: ReadonlyArray<{ id: SkinLinkStyle; code: string; name: string; desc: string }> = [
  { id: "ink-glyph", code: "V1", name: "轻墨微标", desc: "无外框，专属图标 + 语义色 + 柔和下划线" },
  { id: "soft-chip", code: "V2", name: "柔和芯片", desc: "淡色圆角标签，多实体混排一目了然" },
  { id: "split-badge", code: "V3", name: "双段语义标", desc: "左侧类型短标 + 右侧名称，同名也不混" },
  { id: "underline-accent", code: "V4", name: "极简底线", desc: "高对比亮字 + 图标 + 底部语义指示线" },
  { id: "prism-outline", code: "V5", name: "微光棱镜", desc: "玻璃基底 + 左侧类型色棱，联动皮肤泛光" },
];

export const DEFAULT_LINK_COLORS: SkinLinkColors = {
  task: "#5b8cff",
  topic: "#a875ff",
  project: "#2cc88a",
  session: "#38bdf8",
  bot: "#ec6fa0",
  file: "#22b8cf",
  url: "#60a5fa",
  skill: "#f59e0b",
  action: "#d946ef",
  anno: "#eab308",
};

export const DEFAULT_LINK_CONFIG: SkinLinkConfig = {
  style: "ink-glyph",
  palette: "semantic",
  sessionMaxCh: 24,
  showIcon: true,
  colors: DEFAULT_LINK_COLORS,
};

export const DEFAULT_SKIN_ID = "default";
export const DEFAULT_LIGHT_SKIN_ID = "default-light";

export const SKIN_BOT_DRAG_STYLES: ReadonlyArray<{ id: SkinBotDragStyle; code: string; name: string; desc: string }> = [
  { id: "marching", code: "V1", name: "行进虚线", desc: "四边虚线顺时针流动，悬停加速并点亮底雾" },
  { id: "orbit", code: "V2", name: "流光环绕", desc: "品牌流光沿框边丝滑绕行，悬停亮起双光束" },
  { id: "hud", code: "V3", name: "战术瞄准", desc: "四角 L 形取景框呼吸起伏，悬停向内精准锁紧" },
  { id: "radar", code: "V4", name: "全息扫描", desc: "斜向柔光束周期掠过，悬停提速增亮" },
  { id: "pulse", code: "V5", name: "磁吸光晕", desc: "柔和呼吸双层辉光，悬停凝聚成稳态亮框" },
  { id: "prism", code: "V6", name: "炫彩霓虹", desc: "高饱和多色光谱粗框高速流转，极高辨识度" },
  { id: "beacon", code: "V7", name: "能量信标", desc: "强对比实框 + 内外双环雷达波纹持续脉冲" },
  { id: "stripe", code: "V8", name: "警戒斜纹", desc: "机甲风高对比流动斜纹光带框 + 能量斜纹底" },
  { id: "spotlight", code: "S1", name: "聚光探照灯", desc: "空间降噪：230px 距离衰减场，远处静默、近处浮现细框" },
  { id: "tether", code: "S2", name: "最近三项雷达", desc: "空间降噪：最多只亮最近的 3 个目标并轻虚线牵引，绝不爆框" },
  { id: "edge-magnet", code: "S3", name: "单边磁吸", desc: "空间降噪：只点亮目标面向机器人的那一条边，告别嵌套网格" },
  { id: "sonar", code: "S4", name: "声呐水波纹", desc: "空间降噪：周期发出声呐环，波峰扫过目标短暂亮起余晖即灭" },
  { id: "compass", code: "S5", name: "径向罗盘仪", desc: "空间降噪：远处零边框，机器人周围微罗盘刻度针指向最近目标" },
  { id: "rim-light", code: "S6", name: "物理受光边", desc: "空间降噪：点光源打光，只照亮周围目标朝向光标的受光边缘" },
  { id: "firefly", code: "S7", name: "流萤粒子桥", desc: "空间降噪：向最近 2 个目标释放沿弧线飞行的微光流萤粒子" },
  { id: "prism-caustics", code: "S8", name: "棱镜折射光场", desc: "绚丽降噪：彩虹点光源折射朝光边，命中绽放完整彩虹流光与星芒" },
  { id: "plasma-arc", code: "S9", name: "赛博电弧充能", desc: "绚丽降噪：向最近 2 个目标射出跳动霓虹电弧，命中化为等离子护盾" },
  { id: "stardust", code: "S10", name: "星尘彗尾星环", desc: "绚丽降噪：拖动洒出流金紫粉星尘彗尾，命中绽放流金旋转星环" },
  { id: "aurora-ribbon", code: "S11", name: "极光磁力丝带", desc: "绚丽降噪：向最近 3 个目标飘出青紫品红极光丝带，命中绽放极光流边" },
  { id: "holo-scan", code: "S12", name: "全息脉冲扫描仪", desc: "绚丽降噪：自带青/品红全息雷达环与旋转扇叶，扫过目标短暂亮起残影" },
];

export const SKIN_BOT_WHEEL_STYLES: ReadonlyArray<{ id: SkinBotWheelStyle; code: string; name: string; desc: string }> = [
  { id: "airy-solid", code: "R7", name: "零黑幕实心亮", desc: "不压暗背景，轻磨砂扇区 + 高对比实心高亮选中" },
  { id: "tactical", code: "R1", name: "经典 GTA 盘", desc: "深色磨砂环形扇区，选中外弹高亮，辨识度高" },
  { id: "pills", code: "R2", name: "玻璃胶囊环", desc: "围绕机器人头像的 4 颗悬浮圆角胶囊 + 指向光束" },
  { id: "orbs", code: "R6", name: "能量星盘", desc: "4 颗悬浮能量球环绕，滑向即放大发光，遮挡最小" },
  { id: "aurora-jewel", code: "R9", name: "极光宝石", desc: "深邃暗紫玻璃底 + 青紫粉极光渐变流光选中" },
];

export const SKIN_BOT_ASTROLABE_STYLES: ReadonlyArray<{ id: SkinBotAstrolabeStyle; code: string; name: string; desc: string }> = [
  { id: "eclipse", code: "A01", name: "日食双轨星盘", desc: "深空曜蓝 + 60 分度天文刻环：内环阳轨放生效星核，外环月蚀暗轨承接休眠星核，单击丝滑跃迁" },
  { id: "constellation", code: "A04", name: "自由星座星群", desc: "三色丝绸星云底幕（项目金 / 插件紫 / 全局青）+ 星座光丝连线，休眠星核缩为蚀月暗星自动断线" },
  { id: "prism", code: "A05", name: "琉璃天文馆", desc: "Carbon & Indigo × 72 分度精密表盘与光学折射玻璃星核，深浅双主题均克制耐看" },
];

export const SKIN_BOT_ORBIT_STYLES: ReadonlyArray<{ id: SkinBotOrbitStyle; code: string; name: string; desc: string }> = [
  { id: "vernier", code: "V11", name: "游标卡尺弧", desc: "无底盘单色刻度标尺弧 + 径向短引线，悬停亮出对应游标段（默认）" },
  { id: "hairline", code: "V01", name: "极简单线星轨", desc: "无底板 1px 中性灰弧线，文件夹标题收在弧顶不挡卫星" },
  { id: "bezier", code: "V04", name: "贝塞尔树枝连线", desc: "去掉圆弧，从文件夹长出平滑中性灰分支连线指向每个机器人" },
  { id: "band", code: "V09", name: "镂空环形轨道带", desc: "中间完全镂空透出背景，仅保留一条暗灰环形轨道带承载卫星" },
  { id: "constellation", code: "V12", name: "极简星座连线", desc: "无底盘无圆弧，节点间用极细低透明灰线连成星座折链，悬停点亮归属丝线" },
  { id: "double-rail", code: "V13", name: "镂空双线轨道环", desc: "两条平行极细同心弧线夹住卫星头像，两端短封口线，100% 透出背景" },
  { id: "aperture", code: "V15", name: "镜头对焦环", desc: "极淡断续主弧 + 每颗卫星自带四象限对焦细框，悬停微旋 45° 锁定" },
];

export const SKIN_TIMELINE_MOTIONS: ReadonlyArray<{ id: SkinTimelineMotion; code: string; name: string; desc: string }> = [
  { id: "ecg", code: "T1", name: "心跳示波器", desc: "竖线嵌入心电折线波，高亮荧光点沿尖峰波形实时描边游走" },
  { id: "monsoon", code: "T2", name: "气象微雨幕", desc: "三道错落速率的青蓝细雨丝滑落，当前节点泛起水洼涟漪" },
  { id: "pixel-snake", code: "T3", name: "像素贪吃蛇", desc: "离散像素格 + 步进爬行的 5 节像素蛇，奔向闪动金色像素果" },
  { id: "matrix-rain", code: "T4", name: "矩阵微代码雨", desc: "极细等宽符号瀑布流沿时间轴垂落，当前节点化作闪烁终端光标" },
  { id: "pinball", code: "T5", name: "液态金属弹珠", desc: "高亮弹珠沿竖线往返弹射，掠过每个历史节点时撞亮回弹" },
  { id: "fiber", code: "T6", name: "光纤流束", desc: "高亮光束沿时间轴自上而下滑落，触达当前运行节点时点亮反馈" },
  { id: "comet", code: "T7", name: "彗星尾迹", desc: "高亮拖尾流光快速划过竖线，底部渐隐表达持续生长" },
  { id: "heartbeat", code: "T8", name: "极简心电", desc: "超克制双拍心跳节律（lub-dub），仅微微点亮周围局部竖线" },
  { id: "synapse", code: "T9", name: "突触连锁", desc: "历史节点依次泛起微光波，汇入底部当前节点轻盈回弹" },
  { id: "none", code: "关", name: "默认静止", desc: "关闭时间轴动效，仅保留静态竖线与当前节点标记" },
];
const SKIN_TIMELINE_MOTION_IDS: readonly SkinTimelineMotion[] = SKIN_TIMELINE_MOTIONS.map((m) => m.id);

export const DEFAULT_BOT_STATUS: SkinBotStatusConfig = {
  frame: "circle",
  railName: "dock",
  style: "badge",
  thickness: 1.8,
  gap: 2,
  cutDeg: 10,
  glow: 0,
  maxSegments: 6,
  spinSeconds: 5,
  workingAnim: "pulse",
  helpPulse: false,
  expandedMulti: "dots",
  expandedRing: false,
  dragStyle: "marching",
  wheelStyle: "airy-solid",
  astrolabeStyle: "eclipse",
  orbitStyle: "vernier",
  colors: {
    help: "#f59e0b",
    review: "#a78bfa",
    archivable: "#5eead4",
    working: "#34d399",
    queued: "#7dd3fc",
    waiting: "#94a3b8",
    unread: "#ff3b30",
  },
};

const SHAPE: Omit<SkinConfig, "id" | "name" | "brand" | "base"> = {
  mode: "dark",
  overrides: { dark: { enabled: false }, light: { enabled: false } },
  statusColors: { running: "#34d399", attention: "#f59e0b", completed: "#a78bfa", selection: "#374999" },
  diffColors: { add: "#34d399", del: "#f87171" },
  surfaceBg: "solid",
  bgOpacity: 45,
  bgBlur: 8,
  bgScrim: 48,
  brightness: 100,
  glowIntensity: 35,
  panelStyle: "flat",
  borderLevel: "standard",
  canvasPattern: "dots",
  canvasEdge: "solid",
  focusOpacity: 96,
  focusGlow: false,
  linkMode: "custom",
  linkColor: "#22b8cf",
  linkBrightness: 42,
  linkConfig: DEFAULT_LINK_CONFIG,
  uiFont: "system",
  codeFont: "jetbrains",
  chatFontSize: 14,
  chatLineHeight: 1.6,
  contrast: "standard",
  bubble: "tinted",
  codeStyle: "blended",
  composerStyle: "floating",
  processStyle: "minimal",
  timelineMotion: "fiber",
  botStatus: DEFAULT_BOT_STATUS,
  navActiveStyle: "fill",
  scrollbarStyle: "thin",
  petSkin: "robot",
  runnerMotion: "system",
  radius: 7,
  density: "standard",
  motion: "smooth",
  customCss: "",
  customCssEnabled: false,
};

function preset(patch: Partial<Omit<SkinConfig, "linkConfig">> & Pick<SkinConfig, "id" | "name" | "brand" | "base"> & { linkConfig?: Partial<Omit<SkinLinkConfig, "colors">> & { colors?: Partial<SkinLinkColors> } }): SkinConfig {
  const fileColor = patch.linkConfig?.colors?.file ?? patch.linkColor ?? DEFAULT_LINK_COLORS.file;
  return {
    ...structuredClone(SHAPE),
    ...patch,
    statusColors: { ...SHAPE.statusColors, ...patch.statusColors },
    diffColors: { ...SHAPE.diffColors, ...patch.diffColors },
    linkConfig: {
      ...structuredClone(DEFAULT_LINK_CONFIG),
      ...patch.linkConfig,
      colors: { ...DEFAULT_LINK_COLORS, file: fileColor, ...patch.linkConfig?.colors },
    },
    botStatus: {
      ...structuredClone(DEFAULT_BOT_STATUS),
      ...patch.botStatus,
      colors: { ...DEFAULT_BOT_STATUS.colors, ...patch.botStatus?.colors },
    },
    overrides: { dark: { enabled: false, ...patch.overrides?.dark }, light: { enabled: false, ...patch.overrides?.light } },
  };
}

export const BUILTIN_SKINS: readonly SkinConfig[] = [
  preset({ id: DEFAULT_SKIN_ID, name: "AMO 暗夜", mode: "dark", brand: "#5b7cfa", base: "black", linkConfig: { style: "ink-glyph", palette: "semantic" } }),
  preset({
    id: "starlight",
    name: "星夜靛蓝",
    mode: "dark",
    brand: "#5b7cfa",
    base: "black",
    surfaceBg: "glow",
    brightness: 108,
    glowIntensity: 75,
    panelStyle: "glass",
    borderLevel: "standard",
    canvasPattern: "dots",
    canvasEdge: "glow",
    focusOpacity: 90,
    focusGlow: true,
    linkMode: "custom",
    linkColor: "#38bdf8",
    linkBrightness: 56,
    linkConfig: { style: "prism-outline", palette: "semantic" },
    bubble: "gradient",
    codeStyle: "card",
    composerStyle: "accent",
    processStyle: "rail",
    navActiveStyle: "bar",
    scrollbarStyle: "accent",
    radius: 10,
    botStatus: { ...DEFAULT_BOT_STATUS },
  }),
  preset({ id: DEFAULT_LIGHT_SKIN_ID, name: "AMO 浅灰", mode: "light", brand: "#4361ee", base: "black", linkMode: "brand", linkConfig: { style: "soft-chip", palette: "semantic" } }),
  preset({ id: "paper", name: "纸感编辑部", mode: "light", brand: "#3d6cb9", base: "warm", uiFont: "editorial", linkMode: "brand", linkConfig: { style: "underline-accent", palette: "brand" }, radius: 4, borderLevel: "crisp" }),
  preset({ id: "cyan", name: "深海青", mode: "dark", brand: "#1aabbc", base: "cool", surfaceBg: "glow", panelStyle: "glass", linkMode: "brand", linkBrightness: 52, linkConfig: { style: "prism-outline", palette: "brand" }, bubble: "gradient" }),
  preset({ id: "forest", name: "森林苔", mode: "dark", brand: "#2ea873", base: "forest", surfaceBg: "dots", linkColor: "#38d9a9", linkBrightness: 40, linkConfig: { style: "split-badge", palette: "semantic" }, codeStyle: "card" }),
  preset({ id: "amber", name: "暖琥珀", mode: "dark", brand: "#d98a2b", base: "warm", linkColor: "#f0b44c", linkBrightness: 44, linkConfig: { style: "soft-chip", palette: "semantic" }, contrast: "high", bubble: "neutral", radius: 12, density: "comfortable", panelStyle: "elevated" }),
  preset({
    id: "carbon-cyan",
    name: "炭灰极简",
    mode: "dark",
    brand: "#2dd4bf",
    base: "carbon",
    surfaceBg: "solid",
    brightness: 100,
    glowIntensity: 10,
    panelStyle: "elevated",
    borderLevel: "subtle",
    canvasPattern: "dots",
    canvasEdge: "solid",
    focusOpacity: 96,
    focusGlow: false,
    linkMode: "custom",
    linkColor: "#2dd4bf",
    linkBrightness: 45,
    linkConfig: { style: "ink-glyph", palette: "dual" },
    bubble: "neutral",
    codeStyle: "card",
    composerStyle: "floating",
    processStyle: "minimal",
    navActiveStyle: "fill",
    scrollbarStyle: "thin",
    radius: 16,
    density: "comfortable",
    statusColors: { running: "#22c55e", attention: "#eab308", completed: "#a78bfa", selection: "#1e4b4f" },
    diffColors: { add: "#22c55e", del: "#f4435c" },
  }),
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

function hexToHsl(hex: string): [number, number, number] {
  const [r = 0, g = 0, b = 0] = channels(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h * 360, s * 100, l * 100];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const lit = l / 100;
  const a = sat * Math.min(lit, 1 - lit);
  const f = (n: number) => {
    const k = (n + hue / 30) % 12;
    return lit - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
  };
  return "#" + [f(0), f(8), f(4)].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
}

const BRAND_LINK_SHIFTS: Record<keyof SkinLinkColors, number> = {
  task: 0,
  topic: 38,
  project: -58,
  session: -24,
  bot: 105,
  file: -42,
  url: 16,
  skill: 155,
  action: 72,
  anno: 142,
};

function deriveLinkColors(skin: SkinConfig, mode: SkinMode, chatHex: string, liftColor: (c: string) => string): SkinLinkColors {
  const dark = mode === "dark";
  const toward = dark ? "#ffffff" : "#000000";
  const lc = skin.linkConfig ?? DEFAULT_LINK_CONFIG;
  const [bh, bs] = hexToHsl(skin.brand);
  const baseL = dark ? 64 : 42;
  const raw = {} as SkinLinkColors;
  const keys = Object.keys(DEFAULT_LINK_COLORS) as (keyof SkinLinkColors)[];
  if (lc.palette === "brand") {
    for (const k of keys) raw[k] = hslToHex(bh + BRAND_LINK_SHIFTS[k], Math.min(78, Math.max(46, bs)), baseL);
  } else if (lc.palette === "dual") {
    for (const k of keys) raw[k] = k === "file" || k === "url" ? lc.colors.file : skin.brand;
  } else {
    for (const k of keys) raw[k] = lc.colors[k];
  }
  const out = {} as SkinLinkColors;
  for (const k of keys) {
    const safe = ensureContrast(raw[k], chatHex, 4.5);
    out[k] = ensureContrast(liftColor(mix(safe, toward, skin.linkBrightness * 0.0065)), chatHex, 4.5);
  }
  return out;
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
  links: SkinLinkColors;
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

  const lift = Math.max(-0.15, Math.min(0.35, (skin.brightness - 100) / 100));
  const liftColor = (c: string) => (lift > 0 ? mix(c, "#ffffff", lift * 0.45) : lift < 0 ? mix(c, "#000000", -lift * 0.35) : c);
  const accent = liftColor(ensureContrast(skin.brand, base.panel, 4.5));
  const linkBase = skin.linkMode === "custom" ? skin.linkColor : skin.brand;
  const link = liftColor(mix(ensureContrast(linkBase, chatHex, 4.5), toward, skin.linkBrightness * 0.0065));
  const links = deriveLinkColors(skin, mode, chatHex, liftColor);
  const ctaInk = contrastRatio(skin.brand, "#ffffff") >= 3 ? "#ffffff" : "#111318";
  const high = skin.contrast === "high";
  const ink = dark ? liftColor(high ? "#ffffff" : "#f1f3f7") : high ? "#0d0f14" : "#1b2028";
  const reply = dark ? liftColor(high ? "#f5f7fa" : "#dcdde2") : high ? "#111318" : "#22262e";
  const muted = dark ? liftColor(high ? "#bac2d0" : "#969eab") : high ? "#3d434f" : "#555c6a";
  const faint = dark ? liftColor(high ? "#8a93a3" : "#6c727e") : high ? "#5c6370" : "#767d8a";

  const borderStep = skin.borderLevel === "subtle" ? (dark ? 0.08 : 0.07) : skin.borderLevel === "crisp" ? (dark ? 0.24 : 0.22) : dark ? 0.14 : 0.13;
  const line = mix(base.panel, toward, borderStep);
  const lineStrong = mix(base.panel, toward, Math.min(0.4, borderStep + 0.1));
  // 炭灰 + 微立体 + 弱边框（如「炭灰极简」）保持纯中性炭灰选中态，不往侧栏/列表底色里混品牌色，只在 KPI 卡片和链接上用青色点缀。
  const neutralSelected = skin.base === "carbon" && skin.panelStyle === "elevated" && skin.borderLevel === "subtle";
  const selected = neutralSelected ? mix(navHex, toward, dark ? 0.11 : 0.08) : mix(navHex, skin.brand, dark ? 0.24 : 0.14);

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
    links,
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
  const dPanel = SKIN_BASES[skin.base].dark.panel;
  const lPanel = SKIN_BASES[skin.base].light.panel;
  const ld = (k: Exclude<keyof SkinPalette, "links">) => (l[k] === d[k] ? l[k] : `light-dark(${l[k]}, ${d[k]})`);
  const ldLink = (k: keyof SkinLinkColors) => (l.links[k] === d.links[k] ? l.links[k] : `light-dark(${l.links[k]}, ${d.links[k]})`);
  const density = DENSITY[skin.density];
  const r = skin.radius;
  // 与按钮共用皮肤的圆角档位。外层窗口和卡片逐级放大，窄输入框保留较小弧度。
  const cardRadius = Math.round(r * 1.125);
  const ui = SKIN_UI_FONTS[skin.uiFont].css;
  const lc = skin.linkConfig ?? DEFAULT_LINK_CONFIG;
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
    ["--group-bg", `light-dark(${rgba(lPanel, 0.78)}, ${rgba(dPanel, 0.82)})`],
    ["--group-bar", ld("chip")],
    ["--group-border", ld("lineStrong")],
    ["--edge", ld("muted")],
    ["--muted-dot", ld("faint")],
    ["--shadow", ld("shadow")],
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
    ["--error", `light-dark(${ensureContrast(skin.diffColors.del, lPanel, 4.5)}, ${ensureContrast(skin.diffColors.del, dPanel, 4.5)})`],
    ["--error-text", `light-dark(${ensureContrast(skin.diffColors.del, lPanel, 4.5)}, ${ensureContrast(skin.diffColors.del, dPanel, 4.5)})`],
    ["--error-bg", `light-dark(${mix(lPanel, skin.diffColors.del, 0.14)}, ${mix(dPanel, skin.diffColors.del, 0.16)})`],
    ["--error-border", `light-dark(${mix(lPanel, skin.diffColors.del, 0.36)}, ${mix(dPanel, skin.diffColors.del, 0.42)})`],
    ["--chat-error", `light-dark(${ensureContrast(skin.diffColors.del, l.chatHex, 4.5)}, ${ensureContrast(skin.diffColors.del, d.chatHex, 4.5)})`],
    ["--chat-cmd", ld("link")],
    ["--selection", ld("selection")],
    ["--canvas-bg", ld("canvas")],
    ["--canvas-dot", ld("canvasDot")],
    ["--nebula-bg", ld("canvas")],
    ["--nebula-dot", ld("canvasDot")],
    ["--nebula-card-bg", ld("panel")],
    ["--nebula-card-hover", ld("raised")],
    ["--chat-diff-add-mark", `light-dark(${ensureContrast(skin.diffColors.add, l.chatHex, 4.5)}, ${ensureContrast(skin.diffColors.add, d.chatHex, 4.5)})`],
    ["--chat-diff-add-bg", `light-dark(${mix(l.chatHex, skin.diffColors.add, 0.16)}, ${mix(d.chatHex, skin.diffColors.add, 0.18)})`],
    ["--chat-diff-del-mark", `light-dark(${ensureContrast(skin.diffColors.del, l.chatHex, 4.5)}, ${ensureContrast(skin.diffColors.del, d.chatHex, 4.5)})`],
    ["--chat-diff-del-bg", `light-dark(${mix(l.chatHex, skin.diffColors.del, 0.16)}, ${mix(d.chatHex, skin.diffColors.del, 0.2)})`],
    ["--chat-bubble", ld("bubble")],
    ["--chat-label", ld("ink")],
    ["--chat-dim", ld("muted")],
    ["--chat-caption", ld("faint")],
    ["--chat-brand", ld("accent")],
    ["--chat-brand-dim", ld("accentHover")],
    ["--chat-mention", ldLink("task")],
    ["--chat-file-link", ldLink("file")],
    ["--amo-ref-task", ldLink("task")],
    ["--amo-ref-topic", ldLink("topic")],
    ["--amo-ref-project", ldLink("project")],
    ["--amo-ref-session", ldLink("session")],
    ["--amo-ref-bot", ldLink("bot")],
    ["--amo-ref-file", ldLink("file")],
    ["--amo-ref-folder", ldLink("file")],
    ["--amo-ref-image", ldLink("file")],
    ["--amo-ref-url", ldLink("url")],
    ["--amo-ref-skill", ldLink("skill")],
    ["--amo-ref-action", ldLink("action")],
    ["--amo-ref-anno", ldLink("anno")],
    ["--amo-ref-session-max", `${lc.sessionMaxCh}ch`],
    ["--amo-ref-glow", (skin.glowIntensity / 100).toFixed(2)],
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
    ["--r-window", `${Math.round(r * 1.5)}px`],
    ["--r-card", `${cardRadius}px`],
    ["--r-field", `${Math.min(7, r)}px`],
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
  out.push(`:root[data-skin] .modal.settings-modal { --settings-canvas: ${ld("bgSolid")}; --settings-card: ${ld("panel")}; --settings-card-hover: ${ld("raised")}; --settings-well: ${ld("chip")}; --settings-active: ${ld("selected")}; --settings-border: ${ld("line")}; --settings-border-strong: ${ld("lineStrong")}; --settings-divider: ${ld("line")}; --settings-radius: ${cardRadius}px; }`);
  out.push(`:root[data-skin] .thread-col { background: ${ld("chat")}; --chat-file-link: ${ldLink("file")}; --chat-mention: ${ldLink("task")}; }`);
  out.push(`:root[data-skin] .thread-col .msg-agent { color: ${ld("reply")}; }`);
  out.push(`:root[data-skin] .thread-col .msg-agent .md-code:not(a *) { background: ${ld("codeBg")}; border-color: ${ld("codeBorder")}; color: ${ld("codeInk")}; }`);
  out.push(`:root[data-skin] .msg-agent .md-pre, :root[data-skin] .msg-agent .md-codeblock { background: ${ld("codeBg")}; border-color: ${ld("codeBorder")}; }`);
  const bubbleBg = skin.bubble === "gradient" ? `linear-gradient(135deg, ${ld("bubble")}, ${ld("bubbleTo")})` : ld("bubble");
  out.push(`:root[data-skin] :is(.msg-user, .q-reply) { background: ${bubbleBg}; border: 1px solid ${ld("bubbleBorder")}; }`);
  out.push(`:root[data-skin] .thread ::selection { background: ${ld("selection")}; color: ${ld("ink")}; }`);
  out.push(`:root[data-skin] .thread-inner { font-size: ${skin.chatFontSize}px; line-height: ${skin.chatLineHeight}; }`);
  if (skin.panelStyle === "elevated") {
    const subtleEdge = skin.borderLevel === "subtle" ? " border-color: light-dark(rgba(24, 24, 27, 0.06), rgba(255, 255, 255, 0.035));" : "";
    out.push(`:root[data-skin] :is(.card, .canvas-card, .composer-card, .draft-composer, .focus-panel, .settings-card-body, .settings-kpi-card, .settings-page-inner > .settings-section, .worktree-toolbar, .worktree-shared-project, .stats-card, .duty-item, .bot-request, .models-nav, .models-detail > .settings-section, .channel-page > .settings-section) {${subtleEdge} box-shadow: 0 8px 24px ${ld("shadow")}, inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.5), rgba(255, 255, 255, 0.035)); }`);
    // 微立体卡片的选中态：保持干净炭灰底色 + 1.5px 亮青描边与克制外发光（其余侧栏/筛选保持中性底色不抢戏）。
    out.push(`:root[data-skin] :is(.settings-kpi-card[aria-pressed="true"], .settings-kpi-card.is-selected, .settings-visual-card[aria-checked="true"], .card[aria-current="true"], .card.selected, .canvas-card.selected) { background: var(--panel); border: 1.5px solid var(--primary); box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary) 18%, transparent), 0 0 16px color-mix(in srgb, var(--primary) 12%, transparent); }`);
  }
  if (r >= 14) {
    out.push(`:root[data-skin] :is(.stats-card, .duty-item, .bot-request) { border-radius: ${cardRadius}px; }`);
    out.push(`:root[data-skin] :is(.card, .canvas-card) { border-radius: ${Math.min(16, r)}px; }`);
    out.push(`:root[data-skin] .md-table-wrap { border: 1px solid ${ld("line")}; border-radius: 12px; overflow: hidden; }`);
    out.push(`:root[data-skin] .md-table th, :root[data-skin] .md-table td { border-left: 0; border-right: 0; border-top: 0; border-bottom: 1px solid ${ld("line")}; }`);
    out.push(`:root[data-skin] .md-table tr:last-child td { border-bottom: 0; }`);
  }
  if (r >= 14 && skin.bubble === "neutral") {
    out.push(`:root[data-skin] :is(.composer-card, .draft-composer) { border-radius: 20px; }`);
    out.push(`:root[data-skin] .draft-composer > .draft-foot { border-radius: 0 0 19px 19px; }`);
    out.push(`:root[data-skin] :is(.msg-user, .q-reply) { border-radius: 18px; border-color: transparent; }`);
  }
  if (skin.panelStyle === "glass" && skin.surfaceBg !== "solid") out.push(`:root[data-skin] :is(.card, .canvas-card, .composer-card, .topbar, .thread-head) { backdrop-filter: blur(10px); }`);
  // 精致紧致辉光（0..100 %）：顶部 1px 玻璃高光 + 克制外晕，不再给 body 加 filter 破坏 fixed 层级或洗灰黑底。
  if (skin.glowIntensity > 0) {
    const g = skin.glowIntensity / 100;
    const r = Math.round(6 + g * 14);
    const a = Math.round(18 + g * 38);
    const crispGlow = `inset 0 1px 0 rgba(255, 255, 255, ${(0.12 + g * 0.16).toFixed(2)}), 0 0 ${r}px color-mix(in srgb, ${ld("accent")} ${a}%, transparent)`;
    out.push(`:root[data-skin] .btn-primary { box-shadow: ${crispGlow}; }`);
    out.push(`:root[data-skin] :is(.nav-row[aria-current="true"], .nav-rail-btn[aria-current="true"]) { box-shadow: 0 0 ${Math.round(r * 0.75)}px color-mix(in srgb, ${ld("accent")} ${Math.round(a * 0.65)}%, transparent); }`);
    out.push(`:root[data-skin] .composer-card:focus-within { box-shadow: ${crispGlow}; }`);
  }
  // 画布纹理 & 连线风格
  if (skin.canvasPattern === "plain") out.push(`:root[data-skin] .canvas-viewport { background-image: none; }`);
  else if (skin.canvasPattern === "grid") out.push(`:root[data-skin] .canvas-viewport { background-image: ${skinGridImage(ld("line"))}; }`);
  if (skin.canvasEdge === "dashed") out.push(`:root[data-skin] .canvas-edge { stroke-dasharray: 5 4; }`);
  else if (skin.canvasEdge === "glow") out.push(`:root[data-skin] .canvas-edge { stroke: ${ld("accent")}; filter: drop-shadow(0 0 4px ${ld("accent")}); }`);
  // 对话输入框 & 思考/工具卡
  if (skin.composerStyle === "flat") out.push(`:root[data-skin] .composer-card { box-shadow: none; background: ${ld("raised")}; }`);
  else if (skin.composerStyle === "accent") out.push(`:root[data-skin] .composer-card { border-color: color-mix(in srgb, ${ld("accent")} 48%, ${ld("lineStrong")}); box-shadow: 0 6px 20px color-mix(in srgb, ${ld("accent")} 14%, transparent); }`);
  if (skin.processStyle === "card") out.push(`:root[data-skin] .pr-row { padding: 5px 8px; border-radius: var(--r-m); background: ${ld("raised")}; border: 1px solid ${ld("line")}; }`);
  else if (skin.processStyle === "rail") out.push(`:root[data-skin] .pr-row { padding-inline-start: 8px; border-inline-start: 2px solid color-mix(in srgb, ${ld("accent")} 48%, ${ld("line")}); }`);
  // Focus 悬浮窗质感
  if (skin.focusOpacity < 100) out.push(`:root[data-skin] .focus-panel { background: color-mix(in srgb, ${ld("panel")} ${skin.focusOpacity}%, transparent); backdrop-filter: blur(12px); }`);
  if (skin.focusGlow) out.push(`:root[data-skin] .focus-panel { border-color: color-mix(in srgb, ${ld("accent")} 52%, ${ld("lineStrong")}); box-shadow: 0 10px 30px color-mix(in srgb, ${ld("accent")} 22%, rgba(0, 0, 0, 0.45)); }`);
  // 侧栏选中态、任务状态点、Bots 工作台状态徽章 & 滚动条
  out.push(`:root[data-skin] .nav-task-dot { background: var(--running); } :root[data-skin] .nav-task-dot[data-status="review"] { background: var(--attention); }`);
  out.push(`:root[data-skin] :is(.bot-nav-status, .bot-wb-badge)[data-state="review"] { color: ${skin.botStatus.colors.review}; background: color-mix(in srgb, ${skin.botStatus.colors.review} 16%, transparent); }`);
  out.push(`:root[data-skin] :is(.bot-nav-status, .bot-wb-badge)[data-state="archivable"] { color: ${skin.botStatus.colors.archivable}; background: color-mix(in srgb, ${skin.botStatus.colors.archivable} 16%, transparent); }`);
  if (skin.navActiveStyle === "bar") out.push(`:root[data-skin] .nav-row[aria-current="true"] { border-inline-start: 2.5px solid var(--primary); }`);
  else if (skin.navActiveStyle === "outline") {
    out.push(`:root[data-skin] .nav-row[aria-current="true"] { background: var(--panel); border: 1.5px solid var(--primary); box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary) 18%, transparent), 0 0 14px color-mix(in srgb, var(--primary) 14%, transparent); }`);
    out.push(`:root[data-skin] :is(.settings-tab[aria-selected="true"], .settings-foot-btn[aria-current="page"], .models-nav-item[aria-current="page"], .worktree-tab[aria-selected="true"], .worktree-filter-pill[aria-pressed="true"], .wt-view-btn[aria-pressed="true"]) { background: var(--settings-card); border: 1.5px solid var(--primary); color: var(--text); box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary) 18%, transparent), 0 0 14px color-mix(in srgb, var(--primary) 14%, transparent); }`);
    out.push(`:root[data-skin] :is(.settings-kpi-card[aria-pressed="true"], .settings-kpi-card.is-selected, .wt-kpi-card[aria-pressed="true"], .settings-visual-card[aria-checked="true"], .settings-page .chip[aria-checked="true"], .settings-page .chip[aria-pressed="true"]) { background: var(--settings-card); border: 1.5px solid var(--primary); box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary) 22%, transparent), 0 0 18px color-mix(in srgb, var(--primary) 14%, transparent); }`);
    out.push(`:root[data-skin] :is(.settings-switch, .settings-page .feature-row input[type="checkbox"], .settings-page .quota-row input[type="checkbox"], .settings-page .duty-toggle input[type="checkbox"], .settings-page .mcp-actions input[type="checkbox"], .settings-page .channel-hide input[type="checkbox"], .settings-page .model-default-fast input[type="checkbox"]):checked { background: color-mix(in srgb, var(--primary) 18%, var(--settings-well)); border-color: var(--primary); box-shadow: 0 0 10px color-mix(in srgb, var(--primary) 20%, transparent); }`);
  }
  if (skin.scrollbarStyle === "hidden") out.push(`:root[data-skin] * { scrollbar-width: none; }`);
  else if (skin.scrollbarStyle === "accent") out.push(`:root[data-skin] * { scrollbar-color: color-mix(in srgb, var(--primary) 45%, var(--border-strong)) transparent; }`);
  out.push(...surfaceCss(skin, d, l, wallpaperUrl));
  if (skin.motion === "snappy") out.push(`:root[data-skin] *, :root[data-skin] *::before, :root[data-skin] *::after { transition-duration: 0s !important; animation-duration: 0s !important; }`);
  return out.join("\n");
}

export function skinGridImage(color: string): string {
  return `linear-gradient(to right, ${color} 1px, transparent 1px), linear-gradient(to bottom, ${color} 1px, transparent 1px)`;
}

/** 光晕、点阵、壁纸画在工作台窗口最底下（Focus 和桌宠的窗口是透明的，不画）。 */
function surfaceCss(skin: SkinConfig, d: SkinPalette, l: SkinPalette, wallpaperUrl?: string): string[] {
  const layer = ":root[data-skin] body.studio-workbench::before";
  const pos = "content: \"\"; position: fixed; inset: 0; z-index: -1; pointer-events: none;";
  const out = [":root[data-skin] body.studio-workbench { isolation: isolate; background-color: light-dark(" + SKIN_BASES[skin.base].light.bg + ", " + SKIN_BASES[skin.base].dark.bg + "); }"];
  if (skin.surfaceBg === "glow") {
    const k = Math.max(0.08, skin.glowIntensity / 100);
    out.push(`${layer} { ${pos} background: radial-gradient(circle at 16% 10%, light-dark(${rgba(skin.brand, +(0.34 * k).toFixed(2))}, ${rgba(skin.brand, +(0.68 * k).toFixed(2))}), transparent 58%), radial-gradient(circle at 86% 84%, light-dark(${rgba(l.link, +(0.26 * k).toFixed(2))}, ${rgba(d.link, +(0.54 * k).toFixed(2))}), transparent 54%); }`);
  } else if (skin.surfaceBg === "dots") {
    if (skin.canvasPattern === "plain") return out;
    if (skin.canvasPattern === "grid") {
      out.push(`${layer} { ${pos} background-image: ${skinGridImage(`light-dark(${l.line}, ${d.line})`)}; background-size: 24px 24px; }`);
      return out;
    }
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

function normalizeBotStatus(v: unknown): SkinBotStatusConfig {
  const b = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const c = (b.colors && typeof b.colors === "object" ? b.colors : {}) as Record<string, unknown>;
  return {
    frame: oneOf(b.frame, ["circle", "squircle", "double", "none"], DEFAULT_BOT_STATUS.frame),
    railName: oneOf(b.railName, ["none", "drawer", "dock"], DEFAULT_BOT_STATUS.railName),
    style: oneOf(b.style, ["ring", "badge", "split", "bar", "dock", "dots", "pill"], DEFAULT_BOT_STATUS.style),
    thickness: num(b.thickness, 1.2, 3.8, DEFAULT_BOT_STATUS.thickness),
    gap: num(b.gap, 0, 3.5, DEFAULT_BOT_STATUS.gap),
    cutDeg: num(b.cutDeg, 0, 22, DEFAULT_BOT_STATUS.cutDeg),
    glow: num(b.glow, 0, 100, DEFAULT_BOT_STATUS.glow),
    maxSegments: Math.round(num(b.maxSegments, 3, 8, DEFAULT_BOT_STATUS.maxSegments)),
    spinSeconds: num(b.spinSeconds, 1.5, 10, DEFAULT_BOT_STATUS.spinSeconds),
    workingAnim: oneOf(b.workingAnim, ["spin", "pulse", "none"], DEFAULT_BOT_STATUS.workingAnim),
    helpPulse: b.helpPulse === true,
    expandedMulti: oneOf(b.expandedMulti, ["chips", "dots", "preview"], DEFAULT_BOT_STATUS.expandedMulti),
    expandedRing: b.expandedRing !== false,
    dragStyle: oneOf(b.dragStyle, SKIN_BOT_DRAG_STYLES.map((x) => x.id), DEFAULT_BOT_STATUS.dragStyle),
    wheelStyle: oneOf(b.wheelStyle, SKIN_BOT_WHEEL_STYLES.map((x) => x.id), DEFAULT_BOT_STATUS.wheelStyle),
    astrolabeStyle: oneOf(b.astrolabeStyle, SKIN_BOT_ASTROLABE_STYLES.map((x) => x.id), DEFAULT_BOT_STATUS.astrolabeStyle),
    orbitStyle: oneOf(b.orbitStyle, SKIN_BOT_ORBIT_STYLES.map((x) => x.id), DEFAULT_BOT_STATUS.orbitStyle),
    colors: {
      help: hex(c.help, DEFAULT_BOT_STATUS.colors.help),
      review: hex(c.review, DEFAULT_BOT_STATUS.colors.review),
      archivable: hex(c.archivable, DEFAULT_BOT_STATUS.colors.archivable),
      working: hex(c.working, DEFAULT_BOT_STATUS.colors.working),
      queued: hex(c.queued, DEFAULT_BOT_STATUS.colors.queued),
      waiting: hex(c.waiting, DEFAULT_BOT_STATUS.colors.waiting),
      unread: hex(c.unread, DEFAULT_BOT_STATUS.colors.unread),
    },
  };
}

function normalizeLinkConfig(v: unknown, fallbackLinkMode: "brand" | "custom", fallbackLinkColor: string): SkinLinkConfig {
  const lc = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const c = (lc.colors && typeof lc.colors === "object" ? lc.colors : {}) as Record<string, unknown>;
  const fallbackPalette: SkinLinkPalette = fallbackLinkMode === "brand" ? "brand" : "semantic";
  return {
    style: oneOf(lc.style, ["ink-glyph", "soft-chip", "split-badge", "underline-accent", "prism-outline"], DEFAULT_LINK_CONFIG.style),
    palette: oneOf(lc.palette, ["semantic", "brand", "dual"], fallbackPalette),
    sessionMaxCh: Math.round(num(lc.sessionMaxCh, 12, 44, DEFAULT_LINK_CONFIG.sessionMaxCh)),
    showIcon: lc.showIcon !== false,
    colors: {
      task: hex(c.task, DEFAULT_LINK_COLORS.task),
      topic: hex(c.topic, DEFAULT_LINK_COLORS.topic),
      project: hex(c.project, DEFAULT_LINK_COLORS.project),
      session: hex(c.session, DEFAULT_LINK_COLORS.session),
      bot: hex(c.bot, DEFAULT_LINK_COLORS.bot),
      file: hex(c.file, fallbackLinkColor),
      url: hex(c.url, DEFAULT_LINK_COLORS.url),
      skill: hex(c.skill, DEFAULT_LINK_COLORS.skill),
      action: hex(c.action, DEFAULT_LINK_COLORS.action),
      anno: hex(c.anno, DEFAULT_LINK_COLORS.anno),
    },
  };
}

/** 存着的或导入的皮肤 → 完整的 SkinConfig；没有主色或底色基调不认识时返回 null，其余字段缺了或坏了用默认值。 */
export function normalizeSkin(raw: unknown): SkinConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const brand = normalizeHex(s.brand);
  if (!brand || typeof s.base !== "string" || !(s.base in SKIN_BASES)) return null;
  const st = (s.statusColors && typeof s.statusColors === "object" ? s.statusColors : {}) as Record<string, unknown>;
  const df = (s.diffColors && typeof s.diffColors === "object" ? s.diffColors : {}) as Record<string, unknown>;
  const ov = (s.overrides && typeof s.overrides === "object" ? s.overrides : {}) as Record<string, unknown>;
  const linkMode = oneOf(s.linkMode, ["brand", "custom"], "custom");
  const linkColor = hex(s.linkColor, SHAPE.linkColor);
  const linkConfig = normalizeLinkConfig(s.linkConfig, linkMode, linkColor);
  return {
    id: typeof s.id === "string" && s.id ? s.id.slice(0, 64) : newSkinId(),
    name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 24) : "我的皮肤",
    mode: oneOf(s.mode, ["dark", "light"], "dark"),
    brand,
    base: s.base as SkinBaseTone,
    overrides: { dark: normalizeOverrides(ov.dark), light: normalizeOverrides(ov.light) },
    statusColors: {
      running: hex(st.running, SHAPE.statusColors.running),
      attention: hex(st.attention, SHAPE.statusColors.attention),
      completed: hex(st.completed, SHAPE.statusColors.completed),
      selection: hex(st.selection, SHAPE.statusColors.selection),
    },
    diffColors: {
      add: hex(df.add, SHAPE.diffColors.add),
      del: hex(df.del, SHAPE.diffColors.del),
    },
    surfaceBg: oneOf(s.surfaceBg, ["solid", "glow", "dots", "image"], "solid"),
    ...(typeof s.bgImageId === "string" && s.bgImageId ? { bgImageId: s.bgImageId } : {}),
    bgOpacity: num(s.bgOpacity, 0, 100, SHAPE.bgOpacity),
    bgBlur: num(s.bgBlur, 0, 24, SHAPE.bgBlur),
    bgScrim: num(s.bgScrim, 0, 85, SHAPE.bgScrim),
    brightness: num(s.brightness, 85, 135, SHAPE.brightness),
    glowIntensity: num(s.glowIntensity, 0, 100, SHAPE.glowIntensity),
    panelStyle: oneOf(s.panelStyle, ["flat", "elevated", "glass"], "flat"),
    borderLevel: oneOf(s.borderLevel, ["subtle", "standard", "crisp"], "standard"),
    canvasPattern: oneOf(s.canvasPattern, ["dots", "grid", "plain"], "dots"),
    canvasEdge: oneOf(s.canvasEdge, ["solid", "dashed", "glow"], "solid"),
    focusOpacity: num(s.focusOpacity, 65, 100, SHAPE.focusOpacity),
    focusGlow: s.focusGlow === true,
    linkMode,
    linkColor: linkConfig.colors.file,
    linkBrightness: num(s.linkBrightness, 0, 100, SHAPE.linkBrightness),
    linkConfig,
    uiFont: oneOf(s.uiFont, ["system", "sans", "editorial"], "system"),
    codeFont: oneOf(s.codeFont, ["jetbrains", "cascadia", "consolas", "custom"], "jetbrains"),
    ...(typeof s.customCodeFont === "string" ? { customCodeFont: safeFontName(s.customCodeFont) } : {}),
    chatFontSize: num(s.chatFontSize, 12, 16, SHAPE.chatFontSize),
    chatLineHeight: num(s.chatLineHeight, 1.3, 2, SHAPE.chatLineHeight),
    contrast: oneOf(s.contrast, ["standard", "high"], "standard"),
    bubble: oneOf(s.bubble, ["tinted", "neutral", "outline", "gradient"], "tinted"),
    codeStyle: oneOf(s.codeStyle, ["blended", "card", "bordered"], "blended"),
    composerStyle: oneOf(s.composerStyle, ["floating", "flat", "accent"], "floating"),
    processStyle: oneOf(s.processStyle, ["minimal", "card", "rail"], "minimal"),
    timelineMotion: oneOf(s.timelineMotion, SKIN_TIMELINE_MOTION_IDS, SHAPE.timelineMotion),
    botStatus: normalizeBotStatus(s.botStatus),
    navActiveStyle: oneOf(s.navActiveStyle, ["fill", "bar", "outline"], "fill"),
    scrollbarStyle: oneOf(s.scrollbarStyle, ["thin", "hidden", "accent"], "thin"),
    petSkin: oneOf(s.petSkin, ["robot", "reader", "mascot"], "robot"),
    runnerMotion: oneOf(s.runnerMotion, ["system", "on"], "system"),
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

const LAST_DARK_KEY = "amo.skin.lastDark";
const LAST_LIGHT_KEY = "amo.skin.lastLight";
const PREVIEW_EVENT = "amo:skin-preview";

export function setActiveSkin(id: string): void {
  const skin = allSkins().find((s) => s.id === id) ?? BUILTIN_SKINS[0]!;
  writeStored(ACTIVE_KEY, skin.id === DEFAULT_SKIN_ID ? null : skin.id);
  writeStored(skin.mode === "dark" ? LAST_DARK_KEY : LAST_LIGHT_KEY, skin.id);
  writeStored("amo.theme", skin.mode);
  writePetSkin(skin.petSkin);
  setRunnerMotion(skin.runnerMotion);
  applySkin(skin);
  notify();
}

/** Focus 顶栏太阳按钮一键切明暗时，在最近使用的深色皮肤与浅色皮肤之间切换。 */
export function toggleSkinMode(): void {
  const cur = activeSkin();
  const target: SkinMode = cur.mode === "dark" ? "light" : "dark";
  const remembered = readStored(target === "dark" ? LAST_DARK_KEY : LAST_LIGHT_KEY);
  const all = allSkins();
  const next = (remembered ? all.find((s) => s.id === remembered && s.mode === target) : undefined)
    ?? all.find((s) => s.id === (target === "dark" ? DEFAULT_SKIN_ID : DEFAULT_LIGHT_SKIN_ID))
    ?? all.find((s) => s.mode === target)
    ?? BUILTIN_SKINS[0]!;
  setActiveSkin(next.id);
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
  root.dataset.theme = skin.mode;
  const lc = skin.linkConfig ?? DEFAULT_LINK_CONFIG;
  root.dataset.linkStyle = lc.style;
  root.dataset.linkIcons = lc.showIcon ? "on" : "off";
  const bs = skin.botStatus ?? DEFAULT_BOT_STATUS;
  root.dataset.botDragStyle = bs.dragStyle;
  root.dataset.botWheelStyle = bs.wheelStyle;
  root.dataset.botAstrolabeStyle = bs.astrolabeStyle;
  root.dataset.timelineMotion = skin.timelineMotion ?? SHAPE.timelineMotion;
  if (typeof window !== "undefined") {
    const solidBg = deriveSkin(skin, skin.mode).bgSolid;
    (window as Window & { amo?: { setWindowBg?: (hex: string) => void } }).amo?.setWindowBg?.(solidBg);
  }
  const url = wallpaperUrlFor(skin.bgImageId);
  if (skin.surfaceBg === "image" && skin.bgImageId && !url) wallpaperLoader?.(skin.bgImageId);
  const css = compileSkinCss(skin, url);
  if (css) root.dataset.skin = skin.id;
  else delete root.dataset.skin;
  styleEl(STYLE_ID).textContent = css;
  // 附加 CSS 放在自己的 <style> 里，在皮肤变量后面；暂停时整段不写。
  styleEl(CUSTOM_STYLE_ID).textContent = css && skin.customCssEnabled && !customCssPaused() ? skin.customCss : "";
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREVIEW_EVENT));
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

/** 当前窗口正在展示的皮肤（包含编辑器「同步到当前窗口」时的草稿预览），供侧栏机器人状态等组件实时响应。 */
export function useActiveSkin(): SkinConfig {
  const read = () => current ?? activeSkin();
  const [skin, setSkin] = useState(read);
  useEffect(() => {
    const follow = () => setSkin(read());
    window.addEventListener(LOCAL_EVENT, follow);
    window.addEventListener(PREVIEW_EVENT, follow);
    return () => {
      window.removeEventListener(LOCAL_EVENT, follow);
      window.removeEventListener(PREVIEW_EVENT, follow);
    };
  }, []);
  return skin;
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
