import { mkdtemp, rm } from "node:fs/promises";
import { botChatSkill, studioWhoami } from "../../core/bot-chat-skill.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ModelProfile, ProfileChoices, SkinGenerateResult } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";

const hexColor = z.string().trim().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

const surfaceOverrideSchema = z.object({
  enabled: z.boolean(),
  nav: hexColor.optional(),
  chat: hexColor.optional(),
  canvas: hexColor.optional(),
  dot: hexColor.optional(),
}).partial();

const botStatusColorsSchema = z.object({
  help: hexColor.optional(),
  review: hexColor.optional(),
  archivable: hexColor.optional(),
  working: hexColor.optional(),
  queued: hexColor.optional(),
  waiting: hexColor.optional(),
  unread: hexColor.optional(),
}).partial();

const botStatusSchema = z.object({
  frame: z.enum(["circle", "squircle", "double", "none"]).optional(),
  style: z.enum(["ring", "badge", "split", "bar", "dock", "dots", "pill"]).optional(),
  thickness: z.number().min(1.2).max(3.8).optional(),
  gap: z.number().min(0).max(3.5).optional(),
  cutDeg: z.number().min(0).max(22).optional(),
  glow: z.number().min(0).max(100).optional(),
  maxSegments: z.number().int().min(3).max(8).optional(),
  spinSeconds: z.number().min(1.5).max(10).optional(),
  workingAnim: z.enum(["spin", "pulse", "none"]).optional(),
  helpPulse: z.boolean().optional(),
  expandedMulti: z.enum(["chips", "dots", "preview"]).optional(),
  expandedRing: z.boolean().optional(),
  colors: botStatusColorsSchema.optional(),
});

const linkColorsSchema = z.object({
  task: hexColor.optional(),
  topic: hexColor.optional(),
  project: hexColor.optional(),
  session: hexColor.optional(),
  bot: hexColor.optional(),
  file: hexColor.optional(),
  url: hexColor.optional(),
  skill: hexColor.optional(),
  action: hexColor.optional(),
  anno: hexColor.optional(),
}).partial();

const linkConfigSchema = z.object({
  style: z.enum(["ink-glyph", "soft-chip", "split-badge", "underline-accent", "prism-outline"]).optional(),
  palette: z.enum(["semantic", "brand", "dual"]).optional(),
  sessionMaxCh: z.number().int().min(12).max(44).optional(),
  showIcon: z.boolean().optional(),
  colors: linkColorsSchema.optional(),
});

const skinPayloadSchema = z.object({
  name: z.string().trim().min(1).max(24),
  mode: z.enum(["dark", "light"]),
  brand: hexColor,
  base: z.enum(["black", "carbon", "cool", "warm", "forest"]),
  overrides: z.object({
    dark: surfaceOverrideSchema.optional(),
    light: surfaceOverrideSchema.optional(),
  }).optional(),
  statusColors: z.object({
    running: hexColor.optional(),
    attention: hexColor.optional(),
    completed: hexColor.optional(),
    selection: hexColor.optional(),
  }).optional(),
  diffColors: z.object({
    add: hexColor.optional(),
    del: hexColor.optional(),
  }).optional(),
  surfaceBg: z.enum(["solid", "glow", "dots"]).optional(),
  brightness: z.number().min(85).max(135).optional(),
  glowIntensity: z.number().min(0).max(100).optional(),
  panelStyle: z.enum(["flat", "elevated", "glass"]).optional(),
  borderLevel: z.enum(["subtle", "standard", "crisp"]).optional(),
  canvasPattern: z.enum(["dots", "grid", "plain"]).optional(),
  canvasEdge: z.enum(["solid", "dashed", "glow"]).optional(),
  focusOpacity: z.number().min(65).max(100).optional(),
  focusGlow: z.boolean().optional(),
  linkMode: z.enum(["brand", "custom"]).optional(),
  linkColor: hexColor.optional(),
  linkBrightness: z.number().min(0).max(100).optional(),
  linkConfig: linkConfigSchema.optional(),
  uiFont: z.enum(["system", "sans", "editorial"]).optional(),
  codeFont: z.enum(["jetbrains", "cascadia", "consolas"]).optional(),
  chatFontSize: z.number().min(12).max(16).optional(),
  chatLineHeight: z.number().min(1.3).max(2).optional(),
  contrast: z.enum(["standard", "high"]).optional(),
  bubble: z.enum(["tinted", "neutral", "outline", "gradient"]).optional(),
  codeStyle: z.enum(["blended", "card", "bordered"]).optional(),
  composerStyle: z.enum(["floating", "flat", "accent"]).optional(),
  processStyle: z.enum(["minimal", "card", "rail"]).optional(),
  botStatus: botStatusSchema.optional(),
  navActiveStyle: z.enum(["fill", "bar", "outline"]).optional(),
  scrollbarStyle: z.enum(["thin", "hidden", "accent"]).optional(),
  petSkin: z.enum(["robot", "reader", "mascot"]).optional(),
  runnerMotion: z.enum(["system", "on"]).optional(),
  radius: z.number().min(0).max(16).optional(),
  density: z.enum(["compact", "standard", "comfortable"]).optional(),
  motion: z.enum(["smooth", "snappy"]).optional(),
  summary: z.string().trim().max(120).optional(),
});

const instructions = [
  "只返回一个纯 JSON 对象，不要输出 Markdown 代码块或任何额外解释。",
  "字段规范：",
  '- name: 2~10字中文皮肤名（贴合氛围，如「京都夜雨」「极简雪纸」「抹茶书房」）。',
  '- mode: "dark" 或 "light"（按用户描述判断明暗）。',
  '- brand: 6位十六进制主色（如 "#5b7cfa"）。',
  '- base: 底色基调，只能是 "black" | "carbon" | "cool" | "warm" | "forest"。',
  '- overrides: 可选，仅在用户明确指定特定底色时提供 { dark?: { enabled, nav, chat, canvas, dot }, light?: { enabled, nav, chat, canvas, dot } }。',
  '- statusColors: { running, attention, completed, selection }，全部为 6 位十六进制色，保证与主色协调且清晰可辨。',
  '- surfaceBg: "solid" | "glow" | "dots"（想要氛围光感选 glow，网格极客感选 dots，极简选 solid）；brightness: 85..135（整体亮度百分比，默认 100）；glowIntensity: 0..100（全局多层 Bloom 泛光强度）。',
  '- panelStyle: "flat" | "elevated" | "glass"（配合 glow/dots 时推荐 glass 或 elevated）。',
  '- borderLevel: "subtle" | "standard" | "crisp"。',
  '- linkMode: "brand" | "custom"；linkColor: 6位十六进制；linkBrightness: 0..100。',
  '- linkConfig: 统一超链接风格 { style: "ink-glyph"|"soft-chip"|"split-badge"|"underline-accent"|"prism-outline"（轻墨微标/柔和芯片/双段语义标/极简底线/微光棱镜）, palette: "semantic"|"brand"|"dual"（语义分色/品牌和谐/极简双色）, sessionMaxCh: 12..44, showIcon: boolean, colors?: { task, topic, project, session, bot, file, url, skill, action, anno } }。',
  '- uiFont: "system" | "sans" | "editorial"；codeFont: "jetbrains" | "cascadia" | "consolas"。',
  '- chatFontSize: 12..16；chatLineHeight: 1.45 | 1.6 | 1.8；contrast: "standard" | "high"。',
  '- bubble: "tinted" | "neutral" | "outline" | "gradient"；codeStyle: "blended" | "card" | "bordered"；composerStyle: "floating" | "flat" | "accent"；processStyle: "minimal" | "card" | "rail"。',
  '- diffColors: { add, del }（6位十六进制，代码与 Git Review 增删行配色）。',
  '- canvasPattern: "dots" | "grid" | "plain"；canvasEdge: "solid" | "dashed" | "glow"；focusOpacity: 65..100；focusGlow: boolean。',
  '- navActiveStyle: "fill" | "bar" | "outline"；scrollbarStyle: "thin" | "hidden" | "accent"；petSkin: "robot" | "reader" | "mascot"；runnerMotion: "system" | "on"。',
  '- radius: 0 | 4 | 7 | 10 | 12 | 16；density: "compact" | "standard" | "comfortable"；motion: "smooth" | "snappy"。',
  '- botStatus: 机器人状态配置 { frame: "circle"|"squircle"|"double"|"none"（常驻头像框风格）, style: "ring"|"badge"|"split"|"bar"|"dock"|"dots"|"pill", thickness: 1.2..3.8, gap: 0..3.5, cutDeg: 0..22, glow: 0..100, maxSegments: 3..8, spinSeconds: 1.5..10, workingAnim: "spin"|"pulse"|"none", helpPulse: boolean, expandedMulti: "chips"|"dots"|"preview", expandedRing: boolean, colors: { help, review, archivable, working, queued, waiting, unread } }。',
  '- summary: 一句 35 字以内的中文设计说明（概括这套皮肤的氛围、配色与机器人状态特点）。',
  "审美原则：配色有层次、不刺眼，深色皮肤底色沉稳通透，浅色皮肤柔和耐看；当传入 currentSkin（微调模式）时，仅修改用户要求调整的维度，其余尽量保留。",
].join("\n");

function invalid(reason: string) {
  return new HostError("runtime_error", `AI 返回的皮肤配置无效：${reason}。可修改描述或换一个生成渠道重试。`);
}

function parseSkinReply(reply: string) {
  if (reply.length > 60_000) throw invalid("回复过长");
  const trimmed = reply.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/iu, "$1").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  const rawJson = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw invalid("回复不是有效的 JSON");
  }
  const result = skinPayloadSchema.safeParse(parsed);
  if (!result.success) {
    throw invalid("部分颜色或枚举字段不符合格式");
  }
  return result.data;
}

export async function generateSkinConfig({ prompt, mode, currentSkin, generator, catalog, replyOnly }: {
  prompt: string;
  mode: "new" | "refine";
  currentSkin?: Record<string, unknown>;
  generator: ModelProfile;
  catalog?: ProfileChoices;
  replyOnly: (input: ReplyOnlyInput) => Promise<string>;
}): Promise<SkinGenerateResult> {
  const model = (catalog?.models.find((item) => item.isDefault) ?? catalog?.models[0])?.id ?? null;
  const deadline = AbortSignal.timeout(90_000);
  const cwd = await mkdtemp(join(tmpdir(), "amo-skin-ai-"));
  let reply: string;
  try {
    reply = await replyOnly({
      profileId: generator.id,
      options: model ? { model } : {},
      instructions:[studioWhoami("AMO Studio 桌面外观设计师",{入口:mode==="refine"?"微调现有皮肤":"生成皮肤",权限:"只提交外观草案，无工具"}),
        botChatSkill("proposal"),instructions].join("\n\n"),
      cwd,
      signal: deadline,
      text: JSON.stringify({
        prompt,
        task: mode === "refine" ? "基于 currentSkin 按用户要求微调皮肤" : "按用户要求全新设计一套皮肤",
        ...(mode === "refine" && currentSkin ? { currentSkin } : {}),
      }),
    });
    deadline.throwIfAborted();
  } catch (err) {
    if (deadline.aborted) throw new HostError("runtime_error", "AI 生成皮肤超时，请重试或换一个渠道。");
    throw err;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }

  const data = parseSkinReply(reply);
  const { summary, ...skin } = data;
  return {
    skin,
    summary: summary || `已生成${data.mode === "dark" ? "深色" : "浅色"}皮肤「${data.name}」，请查看右侧实时预览。`,
    generatedBy: { profileId: generator.id, model },
  };
}
