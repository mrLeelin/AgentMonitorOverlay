import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { supportsIsolatedReply, type ModelProfile } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { PET_SKINS } from "../focus/petSkin.js";
import { BOT_STATUS_PRESETS, BOT_STATUS_STYLES } from "../bots/botStatusVisual.js";
import { floatPeriod, orbitPeriods } from "../bots/astrolabeMotion.js";
import {
  activeSkin, applySkin, BUILTIN_SKINS, DEFAULT_LINK_COLORS, DEFAULT_SKIN_ID, deleteCustomSkin, isBuiltinSkin, newSkinId, normalizeSkin, saveCustomSkin, setActiveSkin,
  setCustomCssPaused, SKIN_BASES, SKIN_BOT_ASTROLABE_STYLES, SKIN_BOT_DRAG_STYLES, SKIN_BOT_ORBIT_STYLES, SKIN_BOT_WHEEL_STYLES, SKIN_BRAND_PRESETS, SKIN_CODE_FONTS, SKIN_LINK_STYLES, SKIN_TIMELINE_MOTIONS, SKIN_UI_FONTS, useSkins,
  type SkinBotStatusColors, type SkinBotStatusConfig, type SkinConfig, type SkinLinkColors, type SkinLinkConfig, type SkinSurfaceOverrides,
} from "../lib/skin.js";
import "../bots/botDrag.css";
import { compressWallpaper, loadWallpaper, pruneWallpapers, putWallpaper } from "../lib/skinWallpaper.js";
import { SettingsPageActions } from "./PageActions.js";
import { SkinPreview, SkinSwatch } from "./SkinPreview.js";
import "./appearance.css";

// 设置 → 通用 → 外观皮肤（2026-12-10 用户定，方案 plans/done/studio-custom-skin.md）：上面是皮肤库，左栏四个分页调参数，
// 右栏同时预览深色和浅色。改动先只在这一页（和打开「同步到当前窗口」时的这个窗口），点「保存并应用」才存下来；
// 改内置预设保存时另存为一套自己的皮肤。

type TabId = "colors" | "surface" | "reading" | "links" | "bots" | "shape";
const TABS: [TabId, string][] = [["colors", "配色"], ["surface", "背景层次"], ["reading", "阅读对话"], ["links", "超链接"], ["bots", "机器人"], ["shape", "形态进阶"]];
type PreviewSide = "rail" | "expanded";

const sameSkin = (a: SkinConfig, b: SkinConfig | undefined) => !!b && JSON.stringify(a) === JSON.stringify(b);

/** 一排互斥按钮（设置里的 settings-seg）。 */
function Seg<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return (
    <div className="settings-seg" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={String(v)} type="button" role="radio" className="chip" aria-checked={value === v} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

/** 编辑区的一行：标题（可带右侧的值或按钮）在上，控件在下。 */
function Row({ title, htmlFor, aside, hint, children }: { title: string; htmlFor?: string; aside?: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="skin-row">
      <div className="skin-row-title">
        {htmlFor ? <label htmlFor={htmlFor}>{title}</label> : <span>{title}</span>}
        {aside}
      </div>
      {children}
      {hint && <p className="settings-hint">{hint}</p>}
    </div>
  );
}

/** 预设色点加一个「自选」色盘。 */
function Swatches({ label, value, presets, onChange }: { label: string; value: string; presets: [string, string][]; onChange: (v: string) => void }) {
  return (
    <div className="skin-colors" role="group" aria-label={label}>
      {presets.map(([name, hex]) => (
        <button key={hex} type="button" className="skin-dot" style={{ background: hex }} title={name} aria-label={name} aria-pressed={value === hex} onClick={() => onChange(hex)} />
      ))}
      <label className="skin-picker">
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} aria-label={`${label}：自选`} />
        自选
      </label>
    </div>
  );
}

function ColorCell({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="skin-kv">
      <span>{label}</span>
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} />
    </label>
  );
}

function Range({ id, value, min, max, step = 1, onChange }: { id: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void }) {
  return <input id={id} className="skin-range" type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />;
}

type Edit = <K extends keyof SkinConfig>(key: K, value: SkinConfig[K]) => void;

function ColorsTab({ draft, edit }: { draft: SkinConfig; edit: Edit }) {
  const nameId = useId();
  const mode = draft.mode;
  const ov = draft.overrides[mode];
  const base = SKIN_BASES[draft.base][mode];
  const setOv = (patch: Partial<SkinSurfaceOverrides>) => edit("overrides", { ...draft.overrides, [mode]: { ...ov, ...patch } });
  const status = draft.statusColors;
  const setStatus = (k: keyof SkinConfig["statusColors"], v: string) => edit("statusColors", { ...status, [k]: v });
  return (
    <>
      <Row title="皮肤名称" htmlFor={nameId}>
        <input id={nameId} className="field" maxLength={24} value={draft.name} onChange={(e) => edit("name", e.target.value)} />
      </Row>
      <Row title="明暗风格" hint="深色和浅色各自作为独立皮肤，选中皮肤即切换明暗。">
        <Seg label="明暗风格" value={draft.mode} options={[["dark", "深色皮肤"], ["light", "浅色皮肤"]]} onChange={(v) => edit("mode", v)} />
      </Row>
      <Row title="品牌主色" hint="按钮、选中项和强调色都从它推出来，自动保证文字可读对比度。">
        <Swatches label="品牌主色" value={draft.brand} presets={SKIN_BRAND_PRESETS} onChange={(v) => edit("brand", v)} />
      </Row>
      <Row title="底色基调">
        <Seg label="底色基调" value={draft.base} options={Object.entries(SKIN_BASES).map(([k, b]) => [k as SkinConfig["base"], b.label] as const)} onChange={(v) => edit("base", v)} />
      </Row>
      <Row title="分区底色">
        <label className="skin-switch-row">
          <span>单独设置分区底色（不勾时按底色基调自动推导）</span>
          <input type="checkbox" className="settings-switch" checked={ov.enabled} onChange={(e) => setOv({ enabled: e.target.checked })} />
        </label>
        <div className="skin-kv-grid" data-off={!ov.enabled || undefined}>
          <ColorCell label="侧栏底色" value={ov.nav ?? base.nav} onChange={(v) => setOv({ enabled: true, nav: v })} />
          <ColorCell label="对话底色" value={ov.chat ?? base.chat} onChange={(v) => setOv({ enabled: true, chat: v })} />
          <ColorCell label="画布底色" value={ov.canvas ?? base.canvas} onChange={(v) => setOv({ enabled: true, canvas: v })} />
          <ColorCell label="画布网格点" value={ov.dot ?? base.dot} onChange={(v) => setOv({ enabled: true, dot: v })} />
        </div>
      </Row>
      <Row title="状态色与文字选中">
        <div className="skin-kv-grid">
          <ColorCell label="运行中" value={status.running} onChange={(v) => setStatus("running", v)} />
          <ColorCell label="待处理" value={status.attention} onChange={(v) => setStatus("attention", v)} />
          <ColorCell label="已完成" value={status.completed} onChange={(v) => setStatus("completed", v)} />
          <ColorCell label="文字选中" value={status.selection} onChange={(v) => setStatus("selection", v)} />
        </div>
      </Row>
      <Row title="代码 Diff 增删配色" hint="同时影响聊天里的改动对比、文件预览和 Git Review。">
        <div className="skin-kv-grid">
          <ColorCell label="新增行" value={draft.diffColors.add} onChange={(v) => edit("diffColors", { ...draft.diffColors, add: v })} />
          <ColorCell label="删除行" value={draft.diffColors.del} onChange={(v) => edit("diffColors", { ...draft.diffColors, del: v })} />
        </div>
      </Row>
    </>
  );
}

/** 选本地图片当壁纸：压缩后存进本机，皮肤里只记它的 id。 */
function WallpaperPicker({ draft, edit, wallpaper, onStatus }: { draft: SkinConfig; edit: Edit; wallpaper?: string; onStatus: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function pick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      const id = await putWallpaper(await compressWallpaper(file));
      edit("bgImageId", id);
      onStatus(`已载入壁纸「${file.name}」，保存后生效。`);
    } catch (e) {
      onStatus(e instanceof Error ? e.message : "壁纸没能存下来，请再试一次。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="skin-wallpaper">
      <span className="skin-wallpaper-thumb" style={wallpaper ? { backgroundImage: `url("${wallpaper}")` } : undefined} aria-hidden="true" />
      <label className="btn-ghost small skin-file" aria-disabled={busy || undefined}>
        {busy ? "正在压缩…" : draft.bgImageId ? "换一张图片…" : "选择本地图片…"}
        <input type="file" accept="image/*" disabled={busy} data-testid="skin-wallpaper-file" onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
      </label>
      {draft.bgImageId && <button type="button" className="btn-ghost small" onClick={() => edit("bgImageId", undefined)}>不用壁纸</button>}
    </div>
  );
}

function SurfaceTab({ draft, edit, wallpaper, onStatus }: { draft: SkinConfig; edit: Edit; wallpaper?: string; onStatus: (text: string) => void }) {
  const opacityId = useId();
  const blurId = useId();
  const scrimId = useId();
  const brightId = useId();
  const glowId = useId();
  const focusOpId = useId();
  return (
    <>
      <Row title="背景材质" hint={draft.surfaceBg !== "solid" ? "光晕、纹理和壁纸画在工作台最底层，面板会变成半透明让它透出来。" : undefined}>
        <Seg label="背景材质" value={draft.surfaceBg} options={[["solid", "纯色"], ["glow", "品牌光晕"], ["dots", "跟随画布纹理"], ["image", "自定义壁纸"]]} onChange={(v) => edit("surfaceBg", v)} />
      </Row>
      {draft.surfaceBg === "image" && (
        <Row title="壁纸与文字保护" hint={draft.bgImageId ? "图片压到最长边 1920px 存在这台电脑上，导出 JSON 时不带图片。" : "还没选图片，预览里先用示例底图。"}>
          <WallpaperPicker draft={draft} edit={edit} wallpaper={wallpaper} onStatus={onStatus} />
          <div className="skin-row-title"><label htmlFor={opacityId}>壁纸不透明度</label><output>{draft.bgOpacity}%</output></div>
          <Range id={opacityId} value={draft.bgOpacity} min={10} max={100} onChange={(v) => edit("bgOpacity", v)} />
          <div className="skin-row-title"><label htmlFor={blurId}>模糊度</label><output>{draft.bgBlur}px</output></div>
          <Range id={blurId} value={draft.bgBlur} min={0} max={24} onChange={(v) => edit("bgBlur", v)} />
          <div className="skin-row-title"><label htmlFor={scrimId}>文字保护遮罩</label><output>{draft.bgScrim}%</output></div>
          <Range id={scrimId} value={draft.bgScrim} min={0} max={85} onChange={(v) => edit("bgScrim", v)} />
        </Row>
      )}
      <Row title="整体亮度" htmlFor={brightId} aside={<output>{draft.brightness}%</output>} hint="在 HDR 或偏暗屏幕上觉得不够亮时，直接向右拉高即可实时提亮整窗，无需重启。">
        <Range id={brightId} value={draft.brightness} min={85} max={135} step={5} onChange={(v) => edit("brightness", v)} />
      </Row>
      <Row title="泛光强度" htmlFor={glowId} aside={<output>{draft.glowIntensity}%</output>} hint="控制背景品牌光晕、主按钮、选中项、气泡与状态环的多层 Bloom 泛光；拉到 0% 关闭泛光。">
        <Range id={glowId} value={draft.glowIntensity} min={0} max={100} step={5} onChange={(v) => edit("glowIntensity", v)} />
      </Row>
      <Row title="面板层次" hint={draft.panelStyle === "glass" && draft.surfaceBg === "solid" ? "毛玻璃要配合光晕、纹理或壁纸才看得出来。" : undefined}>
        <Seg label="面板层次" value={draft.panelStyle} options={[["flat", "扁平"], ["elevated", "轻投影"], ["glass", "微妙毛玻璃"]]} onChange={(v) => edit("panelStyle", v)} />
      </Row>
      <Row title="边框清晰度">
        <Seg label="边框清晰度" value={draft.borderLevel} options={[["subtle", "极隐"], ["standard", "标准"], ["crisp", "清晰"]]} onChange={(v) => edit("borderLevel", v)} />
      </Row>
      <Row title="画布纹理与连线" hint={draft.surfaceBg === "dots" ? "纹理同时用于看板背景和专题画布。" : "仅影响专题画布。看板背景可在上方选择「跟随画布纹理」。"}>
        <Seg label="画布纹理" value={draft.canvasPattern} options={[["dots", "点阵"], ["grid", "细网格"], ["plain", "纯净"]]} onChange={(v) => edit("canvasPattern", v)} />
        <Seg label="画布连线" value={draft.canvasEdge} options={[["solid", "柔和实线"], ["dashed", "虚线"], ["glow", "霓虹发光"]]} onChange={(v) => edit("canvasEdge", v)} />
      </Row>
      <Row title="Focus 悬浮窗质感" htmlFor={focusOpId} aside={<output>{draft.focusOpacity}%</output>}>
        <Range id={focusOpId} value={draft.focusOpacity} min={65} max={100} step={5} onChange={(v) => edit("focusOpacity", v)} />
        <label className="skin-switch-row">
          <span>给 Focus 浮窗加一圈品牌色微光边框</span>
          <input type="checkbox" className="settings-switch" checked={draft.focusGlow} onChange={(e) => edit("focusGlow", e.target.checked)} />
        </label>
      </Row>
    </>
  );
}

function ReadingTab({ draft, edit, onOpenLinks }: { draft: SkinConfig; edit: Edit; onOpenLinks: () => void }) {
  const uiFontId = useId();
  const codeFontId = useId();
  const customFontId = useId();
  const sizeId = useId();
  const currentStyle = SKIN_LINK_STYLES.find((s) => s.id === draft.linkConfig.style) ?? SKIN_LINK_STYLES[0]!;
  return (
    <>
      <Row
        title="超链接与引用风格"
        aside={<button type="button" className="btn-ghost small" onClick={onOpenLinks}>去「超链接」细调 →</button>}
        hint="任务、专题、项目、会话、Bot、文件、网页、技能、指令与批注均已纳入统一超链接体系。"
      >
        <div className="skin-inline" style={{ alignItems: "center" }}>
          <span className="settings-hint">当前：{currentStyle.code} {currentStyle.name} · {draft.linkConfig.palette === "semantic" ? "语义分色" : draft.linkConfig.palette === "brand" ? "品牌和谐" : "极简双色"}</span>
        </div>
      </Row>
      <div className="skin-row skin-two">
        <div>
          <label className="skin-row-title" htmlFor={uiFontId}>界面字体</label>
          <select id={uiFontId} className="field" value={draft.uiFont} onChange={(e) => edit("uiFont", e.target.value as SkinConfig["uiFont"])}>
            {Object.entries(SKIN_UI_FONTS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
          </select>
        </div>
        <div>
          <label className="skin-row-title" htmlFor={codeFontId}>代码字体</label>
          <select id={codeFontId} className="field" value={draft.codeFont} onChange={(e) => edit("codeFont", e.target.value as SkinConfig["codeFont"])}>
            {Object.entries(SKIN_CODE_FONTS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
            <option value="custom">自定义…</option>
          </select>
        </div>
      </div>
      {draft.codeFont === "custom" && (
        <Row title="自定义代码字体名" htmlFor={customFontId} hint="填本机已安装的字体名，没装时退回 JetBrains Mono。">
          <input id={customFontId} className="field" maxLength={60} placeholder="例如 Fira Code" value={draft.customCodeFont ?? ""} onChange={(e) => edit("customCodeFont", e.target.value)} />
        </Row>
      )}
      <Row title="对话正文字号" htmlFor={sizeId} aside={<output>{draft.chatFontSize}px</output>}>
        <Range id={sizeId} value={draft.chatFontSize} min={12} max={16} onChange={(v) => edit("chatFontSize", v)} />
      </Row>
      <Row title="行距与正文对比度">
        <div className="skin-inline">
          <Seg label="行距" value={draft.chatLineHeight} options={[[1.45, "紧凑"], [1.6, "标准"], [1.8, "宽松"]]} onChange={(v) => edit("chatLineHeight", v)} />
          <Seg label="正文对比度" value={draft.contrast} options={[["standard", "标准"], ["high", "高对比"]]} onChange={(v) => edit("contrast", v)} />
        </div>
      </Row>
      <Row title="你的消息气泡">
        <Seg label="你的消息气泡" value={draft.bubble} options={[["tinted", "品牌淡色"], ["neutral", "中性灰"], ["outline", "极简边框"], ["gradient", "渐变微光"]]} onChange={(v) => edit("bubble", v)} />
      </Row>
      <Row title="代码块风格">
        <Seg label="代码块风格" value={draft.codeStyle} options={[["blended", "柔和融底"], ["card", "独立深底"], ["bordered", "清晰边框"]]} onChange={(v) => edit("codeStyle", v)} />
      </Row>
      <Row title="底部输入框风格">
        <Seg label="底部输入框风格" value={draft.composerStyle} options={[["floating", "悬浮轻影"], ["flat", "贴底柔和"], ["accent", "品牌描边"]]} onChange={(v) => edit("composerStyle", v)} />
      </Row>
      <Row title="思考与工具调用行">
        <Seg label="思考与工具调用行" value={draft.processStyle} options={[["minimal", "极简行"], ["card", "柔和卡片"], ["rail", "左侧竖线"]]} onChange={(v) => edit("processStyle", v)} />
      </Row>
      <Row title="任务时间轴动效（9 版皮肤）" hint="作用于运行中计划任务的左侧连续时间轴，完成后自动静默；右侧预览实时联动。">
        <div className="skin-link-styles" role="radiogroup" aria-label="任务时间轴动效">
          {SKIN_TIMELINE_MOTIONS.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              className="skin-link-style-card"
              aria-checked={draft.timelineMotion === m.id}
              data-testid={`skin-timeline-motion-${m.id}`}
              onClick={() => edit("timelineMotion", m.id)}
            >
              <span className="skin-link-style-head">
                <span className="skin-link-style-code">{m.code}</span>
                <strong>{m.name}</strong>
              </span>
              <span className="skin-link-style-desc">{m.desc}</span>
            </button>
          ))}
        </div>
      </Row>
    </>
  );
}

const LINK_COLOR_ITEMS: ReadonlyArray<[keyof SkinLinkColors, string]> = [
  ["task", "任务 @"], ["topic", "专题 @"],
  ["project", "项目 @"], ["session", "会话 @"],
  ["bot", "机器人 @"], ["file", "文件与目录"],
  ["url", "外部网页"], ["skill", "技能 $"],
  ["action", "快捷指令"], ["anno", "对话批注"],
];

function LinksTab({ draft, edit }: { draft: SkinConfig; edit: Edit }) {
  const lc = draft.linkConfig;
  const brightId = useId();
  const maxChId = useId();
  const patch = (next: Partial<SkinLinkConfig>) => {
    const merged: SkinLinkConfig = { ...lc, ...next, colors: { ...lc.colors, ...next.colors } };
    edit("linkConfig", merged);
    if (next.palette === "brand") edit("linkMode", "brand");
    else if (next.palette === "semantic" || next.palette === "dual") edit("linkMode", "custom");
    if (next.colors?.file) edit("linkColor", next.colors.file);
  };
  const setColor = (k: keyof SkinLinkColors, v: string) => {
    patch({ palette: "semantic", colors: { ...lc.colors, [k]: v } });
  };
  return (
    <>
      <Row title="超链接视觉形态（5 版自由切换）" hint="同时作用于消息气泡、AI 回复与底部输入框草稿态，右侧实时预览同步联动。">
        <div className="skin-link-styles" role="radiogroup" aria-label="超链接视觉形态">
          {SKIN_LINK_STYLES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              className="skin-link-style-card"
              aria-checked={lc.style === s.id}
              data-testid={`skin-link-style-${s.id}`}
              onClick={() => patch({ style: s.id })}
            >
              <span className="skin-link-style-head">
                <span className="skin-link-style-code">{s.code}</span>
                <strong>{s.name}</strong>
              </span>
              <span className="skin-link-style-desc">{s.desc}</span>
            </button>
          ))}
        </div>
      </Row>
      <Row title="配色策略" hint="所有类型的最终颜色都会按当前对话底色自动保底 WCAG 4.5:1 对比度。">
        <Seg
          label="超链接配色策略"
          value={lc.palette}
          options={[["semantic", "语义分色"], ["brand", "品牌和谐"], ["dual", "极简双色"]]}
          onChange={(v) => patch({ palette: v })}
        />
      </Row>
      <Row title="图标与排版细节">
        <label className="skin-switch-row">
          <span>在超链接前显示专属类型图标</span>
          <input type="checkbox" className="settings-switch" checked={lc.showIcon} onChange={(e) => patch({ showIcon: e.target.checked })} />
        </label>
        <div className="skin-slider-grid">
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={brightId}>超链接亮度</label><output>{draft.linkBrightness}%</output></div>
            <Range id={brightId} value={draft.linkBrightness} min={0} max={100} onChange={(v) => edit("linkBrightness", v)} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={maxChId}>长会话截断宽度</label><output>{lc.sessionMaxCh} ch</output></div>
            <Range id={maxChId} value={lc.sessionMaxCh} min={12} max={44} step={2} onChange={(v) => patch({ sessionMaxCh: v })} />
          </div>
        </div>
      </Row>
      <Row
        title="各类型独立语义色"
        aside={<button type="button" className="btn-ghost small" onClick={() => patch({ palette: "semantic", colors: { ...DEFAULT_LINK_COLORS } })}>恢复推荐色</button>}
        hint={lc.palette !== "semantic" ? "当前为自动推导模式；点选任意颜色会自动切回「语义分色」。" : "区分任务、专题、项目、会话、Bot、文件、网页、技能、快捷指令与批注。"}
      >
        <div className="skin-kv-grid" data-off={lc.palette !== "semantic" || undefined}>
          {LINK_COLOR_ITEMS.map(([k, label]) => (
            <ColorCell key={k} label={label} value={lc.colors[k]} onChange={(v) => setColor(k, v)} />
          ))}
        </div>
      </Row>
    </>
  );
}

const BOT_COLOR_ITEMS: ReadonlyArray<[keyof SkinBotStatusColors, string]> = [
  ["help", "需要你"], ["review", "待验收"], ["archivable", "待归档"],
  ["working", "工作中"], ["queued", "排队中"], ["waiting", "等发起人"], ["unread", "未读红点"],
];

function BotsTab({
  draft,
  edit,
  dragPreview,
  onDragPreview,
  dragDroppedSeq,
  onTestDrop,
}: {
  draft: SkinConfig;
  edit: Edit;
  dragPreview: "ready" | "over";
  onDragPreview: (v: "ready" | "over") => void;
  dragDroppedSeq: number;
  onTestDrop: () => void;
}) {
  const bs = draft.botStatus;
  const thickId = useId();
  const gapId = useId();
  const cutId = useId();
  const glowId = useId();
  const maxId = useId();
  const speedId = useId();
  // 2026-12-18 用户反馈刷新后星盘缩略图从头转：按挂载时的墙钟时间换算负延迟，刷新或切页都接着当前角度转。
  const [astroStart] = useState(Date.now);
  const patch = (next: Partial<SkinBotStatusConfig>) => edit("botStatus", { ...bs, ...next, colors: { ...bs.colors, ...next.colors } });
  const setColor = (k: keyof SkinBotStatusColors, v: string) => patch({ colors: { ...bs.colors, [k]: v } });
  return (
    <>
      <Row
        title="拖动框选样式（20 版动态切换）"
        hint="拖动机器人时的目标框选样式：V1–V8 为全局高亮；S1–S12 为空间感应降噪版（仅在机器人附近按距离、单边、声呐、光影或粒子动态浮现，避免满屏套娃眼花）。"
      >
        <div className="skin-drag-preview-tools">
          <Seg label="框选预览状态" value={dragPreview} options={[["ready", "待投递"], ["over", "拖入悬停"]]} onChange={onDragPreview} />
          <button type="button" className="btn-ghost small" onClick={onTestDrop}>试看落地</button>
        </div>
        <div className="skin-drag-styles" role="radiogroup" aria-label="机器人拖动框选样式">
          {SKIN_BOT_DRAG_STYLES.map((s) => {
            const active = bs.dragStyle === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="radio"
                className="skin-link-style-card skin-drag-style-card"
                aria-checked={active}
                data-testid={`skin-bot-drag-${s.id}`}
                onClick={() => {
                  patch({ dragStyle: s.id });
                  onTestDrop();
                }}
              >
                <span className="skin-link-style-head">
                  <span className="skin-link-style-code">{s.code}</span>
                  <strong>{s.name}</strong>
                </span>
                <span className="skin-link-style-desc skin-drag-desc" title={s.desc}>{s.desc}</span>
                <span
                  key={active && dragDroppedSeq > 0 ? `drop-${dragDroppedSeq}` : "idle"}
                  className="bot-drag-zone skin-drag-demo"
                  data-drag-style={s.id}
                  data-bot-over={dragPreview === "over" ? "message" : undefined}
                  data-bot-dropped={active && dragDroppedSeq > 0 ? "message" : undefined}
                  aria-hidden="true"
                >
                  <span>{dragPreview === "over" ? "松手插入" : "拖入框选"}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Row>
      <Row
        title="拖动右键轮盘样式（5 版切换）"
        hint="左键拖动机器人途中按住右键，在机器人头像周围展开轮盘，可选桌面助手、窗外取材、框选截图、黑洞取消和工位。"
      >
        <div className="skin-drag-styles" role="radiogroup" aria-label="机器人右键轮盘样式">
          {SKIN_BOT_WHEEL_STYLES.map((s) => {
            const active = bs.wheelStyle === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="radio"
                className="skin-link-style-card skin-drag-style-card"
                aria-checked={active}
                data-testid={`skin-bot-wheel-${s.id}`}
                onClick={() => patch({ wheelStyle: s.id })}
              >
                <span className="skin-link-style-head">
                  <span className="skin-link-style-code">{s.code}</span>
                  <strong>{s.name}</strong>
                </span>
                <span className="skin-link-style-desc skin-drag-desc" title={s.desc}>{s.desc}</span>
                <span className={`bot-wheel-mini style-${s.id}`} aria-hidden="true">
                  <i /><i /><i /><i /><i />
                  <b />
                </span>
              </button>
            );
          })}
        </div>
      </Row>
      <Row
        title="成长工坊星盘样式（3 版切换）"
        hint="控制成长工坊里 RPG 技能星盘的视觉与轨道形态。技能拖入星盘自动挂载生效，单击星核可切为挂载休眠（留在星盘但暂不生效），拖回右侧星库彻底卸下。"
      >
        <div className="skin-drag-styles" role="radiogroup" aria-label="成长工坊星盘样式">
          {SKIN_BOT_ASTROLABE_STYLES.map((s) => {
            const active = bs.astrolabeStyle === s.id;
            const periods = s.id === "constellation" ? { inner: floatPeriod, outer: floatPeriod } : orbitPeriods[s.id];
            const astroPhase = {
              "--inner-period": `${periods.inner}ms`, "--inner-delay": `-${astroStart % periods.inner}ms`,
              "--outer-period": `${periods.outer}ms`, "--outer-delay": `-${astroStart % periods.outer}ms`,
            } as CSSProperties;
            return (
              <button
                key={s.id}
                type="button"
                role="radio"
                className="skin-link-style-card skin-drag-style-card"
                aria-checked={active}
                data-testid={`skin-bot-astrolabe-${s.id}`}
                onClick={() => patch({ astrolabeStyle: s.id })}
              >
                <span className="skin-link-style-head">
                  <span className="skin-link-style-code">{s.code}</span>
                  <strong>{s.name}</strong>
                </span>
                <span className="skin-link-style-desc skin-drag-desc" title={s.desc}>{s.desc}</span>
                <span className={`bot-astrolabe-mini style-${s.id}`} style={astroPhase} aria-hidden="true">
                  <i /><i /><i /><i />
                  <b />
                </span>
              </button>
            );
          })}
        </div>
      </Row>
      <Row title="灵感预设" hint="一键切换组合方案，之后可继续自由调整任意滑块与颜色。">
        <div className="skin-bot-presets">
          {BOT_STATUS_PRESETS.map((p) => (
            <button key={p.id} type="button" className="skin-bot-preset" onClick={() => patch(p.patch)}>
              <strong>{p.name}</strong>
              <span>{p.desc}</span>
            </button>
          ))}
        </div>
      </Row>
      <Row title="头像框风格" hint="给机器人头像加上常驻底座框（折叠态与展开态同步），有状态时边框自然着色。">
        <Seg label="头像框风格" value={bs.frame} options={[["circle", "精致圆框"], ["squircle", "圆角方框"], ["double", "双层底座"], ["none", "无框"]]} onChange={(v) => patch({ frame: v })} />
      </Row>
      <Row title="收起态名称提示" hint="左栏收起后识别同名或同头像机器人：悬停浮层抽屉（整列展开）或 Dock 药丸（悬停伸出，按住 Alt 全员亮牌）。">
        <Seg label="收起态名称提示" value={bs.railName} options={[["dock", "Dock 药丸 + Alt"], ["drawer", "悬停浮层抽屉"], ["none", "原生气泡"]]} onChange={(v) => patch({ railName: v })} />
      </Row>
      <Row title="折叠态文件夹卫星皮肤" hint="鼠标靠近左侧折叠栏文件夹时展开的卫星轨道视觉风格（默认 V11 游标卡尺弧）。">
        <div className="skin-bot-presets" role="radiogroup" aria-label="折叠态文件夹卫星皮肤">
          {SKIN_BOT_ORBIT_STYLES.map((s) => (
            <button key={s.id} type="button" role="radio" className="skin-bot-preset" aria-checked={bs.orbitStyle === s.id}
              style={bs.orbitStyle === s.id ? { borderColor: "var(--primary)", background: "var(--selected)" } : undefined}
              onClick={() => patch({ orbitStyle: s.id })}>
              <strong>{s.code} · {s.name}</strong>
              <span>{s.desc}</span>
            </button>
          ))}
        </div>
      </Row>
      <Row title="折叠态指示形态">
        <div className="skin-bot-styles" role="radiogroup" aria-label="折叠态指示形态">
          {BOT_STATUS_STYLES.map((s) => (
            <button key={s.id} type="button" role="radio" className="chip" aria-checked={bs.style === s.id} onClick={() => patch({ style: s.id })}>
              {s.name}
            </button>
          ))}
        </div>
      </Row>
      <Row title="几何与发光">
        <div className="skin-slider-grid">
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={thickId}>粗细</label><output>{bs.thickness.toFixed(1)}px</output></div>
            <Range id={thickId} value={bs.thickness} min={1.2} max={3.8} step={0.2} onChange={(v) => patch({ thickness: v })} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={gapId}>离头像间隙</label><output>{bs.gap.toFixed(1)}px</output></div>
            <Range id={gapId} value={bs.gap} min={0} max={3.5} step={0.5} onChange={(v) => patch({ gap: v })} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={cutId}>分段切口</label><output>{bs.cutDeg}°</output></div>
            <Range id={cutId} value={bs.cutDeg} min={0} max={22} step={2} onChange={(v) => patch({ cutDeg: v })} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={glowId}>发光强度</label><output>{bs.glow}%</output></div>
            <Range id={glowId} value={bs.glow} min={0} max={100} step={5} onChange={(v) => patch({ glow: v })} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={maxId}>最多分段数</label><output>{bs.maxSegments} 段</output></div>
            <Range id={maxId} value={bs.maxSegments} min={3} max={8} step={1} onChange={(v) => patch({ maxSegments: v })} />
          </div>
          <div className="skin-slider-cell">
            <div className="skin-row-title"><label htmlFor={speedId}>旋转周期</label><output>{bs.spinSeconds.toFixed(1)}s</output></div>
            <Range id={speedId} value={bs.spinSeconds} min={1.5} max={10} step={0.5} onChange={(v) => patch({ spinSeconds: v })} />
          </div>
        </div>
      </Row>
      <Row title="动效表达">
        <Seg label="工作中动效" value={bs.workingAnim} options={[["spin", "工作中：旋转"], ["pulse", "工作中：呼吸"], ["none", "工作中：静止"]]} onChange={(v) => patch({ workingAnim: v })} />
        <label className="skin-switch-row">
          <span>「需要你」状态开启柔和呼吸提醒</span>
          <input type="checkbox" className="settings-switch" checked={bs.helpPulse} onChange={(e) => patch({ helpPulse: e.target.checked })} />
        </label>
      </Row>
      <Row title="展开态多聊天汇总">
        <Seg label="展开态多聊天汇总" value={bs.expandedMulti} options={[["chips", "彩色计数芯片"], ["dots", "极简圆点"], ["preview", "仅保留预览"]]} onChange={(v) => patch({ expandedMulti: v })} />
        <label className="skin-switch-row">
          <span>展开态头像同步显示外环</span>
          <input type="checkbox" className="settings-switch" checked={bs.expandedRing} onChange={(e) => patch({ expandedRing: e.target.checked })} />
        </label>
      </Row>
      <Row title="各状态独立配色">
        <div className="skin-kv-grid">
          {BOT_COLOR_ITEMS.map(([k, label]) => (
            <ColorCell key={k} label={label} value={bs.colors[k]} onChange={(v) => setColor(k, v)} />
          ))}
        </div>
      </Row>
    </>
  );
}

function ShapeTab({ draft, edit, cssPaused }: { draft: SkinConfig; edit: Edit; cssPaused: boolean }) {
  const cssId = useId();
  return (
    <>
      <Row title="圆角">
        <Seg label="圆角" value={draft.radius} options={[[0, "直角"], [4, "利落"], [7, "标准"], [12, "圆润"], [16, "胶囊感"]]} onChange={(v) => edit("radius", v)} />
      </Row>
      <Row title="界面密度" hint="改按钮和输入框的高度。">
        <Seg label="界面密度" value={draft.density} options={[["compact", "紧凑"], ["standard", "标准"], ["comfortable", "舒展"]]} onChange={(v) => edit("density", v)} />
      </Row>
      <Row title="过渡动效">
        <Seg label="过渡动效" value={draft.motion} options={[["smooth", "柔和过渡"], ["snappy", "利落无延迟"]]} onChange={(v) => edit("motion", v)} />
      </Row>
      <Row title="侧栏选中态与滚动条">
        <Seg label="侧栏选中态" value={draft.navActiveStyle} options={[["fill", "整块高亮"], ["bar", "左侧竖条"], ["outline", "极简边框"]]} onChange={(v) => edit("navActiveStyle", v)} />
        <Seg label="滚动条样式" value={draft.scrollbarStyle} options={[["thin", "标准细条"], ["accent", "品牌微亮"], ["hidden", "极简隐藏"]]} onChange={(v) => edit("scrollbarStyle", v)} />
      </Row>
      <Row title="Focus 桌宠与工作状态小人" hint="保存并应用皮肤时同步切换本机桌宠与状态小人动画。">
        <Seg label="桌宠形象" value={draft.petSkin} options={Object.entries(PET_SKINS).map(([k, v]) => [k as SkinConfig["petSkin"], v.replace(/（.*）/, "")] as const)} onChange={(v) => edit("petSkin", v)} />
        <Seg label="工作状态小人" value={draft.runnerMotion} options={[["system", "小人：跟随系统"], ["on", "小人：始终播放"]]} onChange={(v) => edit("runnerMotion", v)} />
      </Row>
      <Row
        title="附加 CSS"
        htmlFor={cssId}
        aside={<button type="button" className="btn-ghost small" disabled={!draft.customCss} onClick={() => { edit("customCss", ""); edit("customCssEnabled", false); }}>清空</button>}
        hint="写在这里的 CSS 加在整个 Studio 窗口上，跟着这套皮肤走。写坏了界面、连设置都点不开时，按 Ctrl+Alt+Shift+K 暂停所有附加 CSS。"
      >
        {cssPaused && (
          <div className="skin-paused" role="status">
            <span>附加 CSS 已暂停（Ctrl+Alt+Shift+K），现在哪套皮肤的附加 CSS 都不生效。</span>
            <button type="button" className="btn-ghost small" onClick={() => setCustomCssPaused(false)}>恢复</button>
          </div>
        )}
        <label className="skin-switch-row">
          <span>启用附加 CSS</span>
          <input type="checkbox" className="settings-switch" checked={draft.customCssEnabled} onChange={(e) => edit("customCssEnabled", e.target.checked)} />
        </label>
        <textarea
          id={cssId}
          className="field skin-css"
          spellCheck={false}
          value={draft.customCss}
          placeholder={"/* 例：给对话里的文件链接加一层淡底色 */\na.file-link-code { background: rgba(56, 217, 169, .14); border-radius: 4px; }"}
          onChange={(e) => { edit("customCss", e.target.value); if (!draft.customCssEnabled && e.target.value) edit("customCssEnabled", true); }}
        />
      </Row>
    </>
  );
}

/** 皮肤库：默认单行横向滚动轨道（避免平铺占满高度），支持按来源/明暗筛选、滚轮横滑与按需展开全览。 */
function SkinLibrary({ skins, activeId, selectedId, onPick }: { skins: SkinConfig[]; activeId: string; selectedId: string | null; onPick: (s: SkinConfig) => void }) {
  const [filter, setFilter] = useState<"all" | "custom" | "builtin" | "dark" | "light">("all");
  const [expanded, setExpanded] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);

  const counts = useMemo(() => {
    let custom = 0, builtin = 0, dark = 0, light = 0;
    for (const s of skins) {
      if (isBuiltinSkin(s.id)) builtin++; else custom++;
      if (s.mode === "dark") dark++; else light++;
    }
    return { all: skins.length, custom, builtin, dark, light };
  }, [skins]);

  const visible = useMemo(() => skins.filter((s) => {
    if (filter === "custom") return !isBuiltinSkin(s.id);
    if (filter === "builtin") return isBuiltinSkin(s.id);
    if (filter === "dark") return s.mode === "dark";
    if (filter === "light") return s.mode === "light";
    return true;
  }), [skins, filter]);

  const scrollByCards = (dir: -1 | 1) => {
    const el = trackRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(260, el.clientWidth * 0.7), behavior: "smooth" });
  };

  return (
    <section className={`skin-library-wrap${expanded ? " is-expanded" : ""}`} aria-label="皮肤库">
      <div className="skin-library-bar">
        <div className="skin-library-filters" role="group" aria-label="筛选皮肤">
          {([
            ["all", `全部 ${counts.all}`],
            ...(counts.custom > 0 ? [["custom", `我的 ${counts.custom}`] as const] : []),
            ["builtin", `内置 ${counts.builtin}`],
            ["dark", `深色 ${counts.dark}`],
            ["light", `浅色 ${counts.light}`],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" className={`skin-lib-pill${filter === key ? " is-active" : ""}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        <div className="skin-library-controls">
          {!expanded && (
            <>
              <button type="button" className="btn-ghost small skin-lib-nav" aria-label="向左滚动皮肤库" onClick={() => scrollByCards(-1)}>‹</button>
              <button type="button" className="btn-ghost small skin-lib-nav" aria-label="向右滚动皮肤库" onClick={() => scrollByCards(1)}>›</button>
            </>
          )}
          <button type="button" className="btn-ghost small" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起单行" : "展开全部"}
          </button>
        </div>
      </div>

      <div
        ref={trackRef}
        className={`skin-library${expanded ? " is-expanded" : ""}`}
        onWheel={(e) => {
          if (expanded || !trackRef.current || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
          if (trackRef.current.scrollWidth <= trackRef.current.clientWidth) return;
          e.preventDefault();
          trackRef.current.scrollLeft += e.deltaY;
        }}
      >
        {visible.map((s) => (
          <button key={s.id} type="button" className="skin-card" aria-pressed={selectedId === s.id} onClick={() => onPick(s)} data-testid={`skin-card-${s.id}`}>
            <SkinSwatch skin={s} />
            <span className="skin-card-name">
              <span>{s.name}</span>
              <span className="skin-tag" data-active={s.id === activeId || undefined}>{s.id === activeId ? "使用中" : s.mode === "dark" ? "深色" : "浅色"}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** 导入 / 导出：导出当前编辑的皮肤（不含壁纸图片），或粘贴别人给的 JSON 导入成新皮肤。 */
function ImportExport({ draft, onImport, onClose }: { draft: SkinConfig; onImport: (text: string) => string | null; onClose: () => void }) {
  const textId = useId();
  const [text, setText] = useState(() => {
    const { id: _id, bgImageId: _img, ...rest } = draft;
    return JSON.stringify(rest, null, 2);
  });
  const [note, setNote] = useState<string | null>(null);
  return (
    <section className="skin-io" aria-label="导入或导出皮肤">
      <label htmlFor={textId} className="settings-hint">复制下面的 JSON 发给同事；或粘贴别人分享的配置，点「导入为新皮肤」。壁纸图片不随 JSON 导出。</label>
      <textarea id={textId} className="field skin-css" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="settings-row">
        {note && <span className="settings-hint" role="status">{note}</span>}
        <span className="skin-spacer" />
        <button type="button" className="btn-ghost small" onClick={() => void navigator.clipboard?.writeText(text).then(() => setNote("已复制。"), () => setNote("复制失败，请手动选中复制。"))}>复制 JSON</button>
        <button type="button" className="btn-ghost small" onClick={onClose}>关闭</button>
        <button type="button" className="btn-primary small" onClick={() => setNote(onImport(text))}>导入为新皮肤</button>
      </div>
    </section>
  );
}

const AI_SKIN_PROMPTS: readonly [string, string][] = [
  ["京都夜雨", "午夜京都雨巷感，深邃暗蓝底色配柔和靛紫光晕、毛玻璃面板、机器人用微发光分段环"],
  ["极简雪纸", "极简苹果浅色纸感风，干净利落 4px 圆角、高对比度正文、机器人用极简底座灯条"],
  ["抹茶书房", "护眼暗绿抹茶书房，低饱和暖白正文、柔和衬线标题、机器人用主标加卫星点"],
  ["赛博霓虹", "纯黑 OLED 赛博霓虹风，青蓝与玫红高对比撞色、渐变气泡、机器人用强发光双通道状态"],
];

/** AI 自动配置皮肤面板：一句自然语言生成全新皮肤或在当前皮肤上微调。 */
function AiSkinPanel({ link, profiles, draft, onApplied, onClose }: {
  link: HostLink;
  profiles: readonly ModelProfile[];
  draft: SkinConfig;
  onApplied: (skin: SkinConfig, mode: "new" | "refine", summary: string) => void;
  onClose: () => void;
}) {
  const usable = useMemo(
    () => profiles.filter((p) => !p.hidden && !p.unavailable && supportsIsolatedReply(p.runtime)),
    [profiles],
  );
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<"new" | "refine">("new");
  const [profileId, setProfileId] = useState(() => usable[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  useEffect(() => {
    if (!usable.some((p) => p.id === profileId)) setProfileId(usable[0]?.id ?? "");
  }, [usable, profileId]);

  async function run() {
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { id: _id, bgImageId: _img, customCss: _css, customCssEnabled: _en, ...cleanDraft } = draft;
      const res = await call(link, "POST /api/skin/generate", {}, {
        prompt: text,
        mode,
        ...(mode === "refine" ? { currentSkin: cleanDraft } : {}),
        ...(profileId ? { profileId } : {}),
      });
      const baseSeed = mode === "refine" ? draft : { ...draft, id: newSkinId(), bgImageId: undefined, customCss: "", customCssEnabled: false };
      const merged = {
        ...baseSeed,
        ...res.skin,
        overrides: {
          dark: { ...baseSeed.overrides.dark, ...((res.skin.overrides as Record<string, unknown> | undefined)?.dark as object | undefined) },
          light: { ...baseSeed.overrides.light, ...((res.skin.overrides as Record<string, unknown> | undefined)?.light as object | undefined) },
        },
        statusColors: { ...baseSeed.statusColors, ...(res.skin.statusColors as object | undefined) },
        diffColors: { ...baseSeed.diffColors, ...(res.skin.diffColors as object | undefined) },
        linkConfig: {
          ...baseSeed.linkConfig,
          ...(res.skin.linkConfig as object | undefined),
          colors: { ...baseSeed.linkConfig.colors, ...((res.skin.linkConfig as Record<string, unknown> | undefined)?.colors as object | undefined) },
        },
        botStatus: {
          ...baseSeed.botStatus,
          ...(res.skin.botStatus as object | undefined),
          colors: { ...baseSeed.botStatus.colors, ...((res.skin.botStatus as Record<string, unknown> | undefined)?.colors as object | undefined) },
        },
        id: mode === "refine" ? draft.id : newSkinId(),
      };
      const normalized = normalizeSkin(merged);
      if (!normalized) {
        setError("生成的皮肤数据缺少必要配色，请重试。");
        return;
      }
      onApplied(normalized, mode, res.summary);
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI 生成皮肤失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="skin-ai" aria-label="AI 自动配置皮肤">
      <div className="skin-row-title">
        <label htmlFor={inputId}>AI 自动配置皮肤</label>
        <button type="button" className="btn-ghost small" onClick={onClose}>收起</button>
      </div>
      <div className="skin-ai-chips">
        {AI_SKIN_PROMPTS.map(([label, text]) => (
          <button key={label} type="button" className="chip" disabled={busy} onClick={() => setPrompt(text)}>{label}</button>
        ))}
      </div>
      <div className="skin-ai-input">
        <input
          id={inputId}
          className="field"
          maxLength={600}
          disabled={busy}
          placeholder="描述想要的氛围、明暗、主色或机器人状态风格，回车即可生成…"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void run(); }}
        />
        <button type="button" className="btn-primary small" disabled={busy || !prompt.trim() || !usable.length} onClick={() => void run()}>
          {busy ? "AI 正在配色…" : "生成皮肤"}
        </button>
      </div>
      <div className="skin-ai-foot">
        <Seg label="AI 生成模式" value={mode} options={[["new", "全新生成"], ["refine", "微调当前皮肤"]]} onChange={setMode} />
        {usable.length > 0 ? (
          <select className="field skin-ai-profile" aria-label="生成模型渠道" value={profileId} disabled={busy} onChange={(e) => setProfileId(e.target.value)}>
            {usable.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        ) : (
          <span className="settings-hint">暂无可用的 Codex / Claude 渠道</span>
        )}
      </div>
      {error && <p className="settings-hint skin-ai-error" role="alert">{error}</p>}
    </section>
  );
}

/** 设置 → 外观皮肤。 */
export function AppearancePage({ link, profiles = [] }: { link?: HostLink; profiles?: readonly ModelProfile[] } = {}) {
  const { skins, activeId, cssPaused } = useSkins();
  const [selectedId, setSelectedId] = useState<string | null>(activeId);
  const [draft, setDraft] = useState<SkinConfig>(() => structuredClone(activeSkin()));
  const [tab, setTab] = useState<TabId>("colors");
  const [previewSide, setPreviewSide] = useState<PreviewSide>("rail");
  const [dragPreview, setDragPreview] = useState<"ready" | "over">("ready");
  const [dragDroppedSeq, setDragDroppedSeq] = useState(0);
  useEffect(() => {
    if (!dragDroppedSeq) return;
    const t = window.setTimeout(() => setDragDroppedSeq(0), 580);
    return () => window.clearTimeout(t);
  }, [dragDroppedSeq]);
  const [live, setLive] = useState(true);
  const [aiOpen, setAiOpen] = useState(false);
  const [ioOpen, setIoOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [status, setStatus] = useState("选一套皮肤，或在下面六个分页里自由调整；点「保存并应用」后生效。");
  const source = useMemo(() => skins.find((s) => s.id === selectedId), [skins, selectedId]);
  const dirty = !sameSkin(draft, source);
  const builtin = selectedId !== null && isBuiltinSkin(selectedId);
  const [wallpaper, setWallpaper] = useState<string | undefined>();
  useEffect(() => {
    let alive = true;
    setWallpaper(undefined);
    if (draft.bgImageId) void loadWallpaper(draft.bgImageId).then((url) => alive && setWallpaper(url), () => undefined);
    return () => { alive = false; };
  }, [draft.bgImageId]);

  // 同步预览：这个窗口直接换上正在编辑的皮肤；关掉或离开这一页时换回已保存的。改过的「AMO 默认」换个 id，否则
  // compileSkinCss 会把它当成没有皮肤。
  useEffect(() => {
    if (!live) {
      applySkin();
      return;
    }
    applySkin(draft.id === DEFAULT_SKIN_ID && dirty ? { ...draft, id: "skin-draft" } : draft);
  }, [live, draft, dirty]);
  useEffect(() => () => applySkin(), []);

  const edit: Edit = (key, value) => setDraft((d) => ({ ...d, [key]: value }));
  const load = (skin: SkinConfig, note?: string) => {
    setSelectedId(skin.id);
    setDraft(structuredClone(skin));
    setConfirmDelete(false);
    setStatus(note ?? (skin.id === activeId ? "正在编辑使用中的皮肤。" : "已载入预览，点「保存并应用」生效。"));
  };

  function save() {
    const name = draft.name.trim();
    if (!name) {
      setTab("colors");
      setStatus("请先填写皮肤名称。");
      return;
    }
    // 没改过的预设直接用；改过的预设另存为副本；自己的皮肤原地保存。
    if (builtin && !dirty) {
      setActiveSkin(draft.id);
      setStatus(`已应用「${name}」。`);
      return;
    }
    const preset = builtin ? BUILTIN_SKINS.find((s) => s.id === selectedId) : undefined;
    const saved: SkinConfig = { ...draft, name: preset && name === preset.name ? `${name} 副本` : name, id: builtin || selectedId === null ? newSkinId() : draft.id };
    saveCustomSkin(saved);
    void pruneWallpapers().catch(() => undefined);
    setActiveSkin(saved.id);
    setSelectedId(saved.id);
    setDraft(structuredClone(saved));
    setStatus(`已保存并应用「${saved.name}」。`);
  }

  function remove() {
    if (!selectedId || builtin) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      setStatus("再点一次「删除」确认，删除后不能恢复。");
      return;
    }
    const name = draft.name;
    deleteCustomSkin(selectedId);
    void pruneWallpapers().catch(() => undefined);
    load(activeSkin(), `已删除「${name}」。`);
  }

  function importSkin(text: string): string | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return "不是有效的 JSON，请检查后重试。";
    }
    const skin = normalizeSkin(parsed && typeof parsed === "object" ? { ...parsed, id: newSkinId(), bgImageId: undefined } : parsed);
    if (!skin) return "缺少品牌主色（brand）或底色基调（base），无法导入。";
    saveCustomSkin(skin);
    setActiveSkin(skin.id);
    setIoOpen(false);
    load(skin, `已导入并应用「${skin.name}」。`);
    return null;
  }

  function randomize() {
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(Math.random() * arr.length)]!;
    const style = pick(BOT_STATUS_STYLES).id;
    setConfirmDelete(false);
    setDraft((d) => ({
      ...d,
      brand: pick(SKIN_BRAND_PRESETS)[1],
      base: pick(Object.keys(SKIN_BASES) as SkinConfig["base"][]),
      surfaceBg: pick(["solid", "glow", "dots"] as const),
      panelStyle: pick(["flat", "elevated", "glass"] as const),
      bubble: pick(["tinted", "neutral", "outline", "gradient"] as const),
      radius: pick([0, 4, 7, 12, 16]),
      linkConfig: { ...d.linkConfig, style: pick(SKIN_LINK_STYLES).id, palette: pick(["semantic", "brand", "dual"] as const) },
      botStatus: { ...d.botStatus, style, glow: pick([0, 25, 55, 80]) },
    }));
    setStatus("已生成一组随机灵感配色与状态样式，不满意可点「撤销修改」。");
  }

  return (
    <div className="skin-page" data-testid="skin-page">
      <SettingsPageActions>
        <label className="skin-live" title="在这个窗口里直接换上正在编辑的皮肤；不保存的话，离开这一页就换回来">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          同步到当前窗口
        </label>
        {link && <button type="button" className="btn-primary small" aria-expanded={aiOpen} onClick={() => setAiOpen((v) => !v)}>AI 自动配置</button>}
        <button type="button" className="btn-ghost small" onClick={randomize}>随机灵感</button>
        <button type="button" className="btn-ghost small" aria-expanded={ioOpen} onClick={() => setIoOpen((v) => !v)}>导入 / 导出</button>
        <button type="button" className="btn-ghost small" onClick={() => { setSelectedId(null); setDraft({ ...structuredClone(draft), id: newSkinId(), name: "我的皮肤" }); setTab("colors"); setStatus("以当前设置为起点新建皮肤，改好后保存。"); }}>新建皮肤</button>
      </SettingsPageActions>

      {aiOpen && link && (
        <AiSkinPanel
          link={link}
          profiles={profiles}
          draft={draft}
          onClose={() => setAiOpen(false)}
          onApplied={(skin, mode, summary) => {
            setConfirmDelete(false);
            if (mode === "new") setSelectedId(null);
            setDraft(skin);
            setStatus(`${summary} 点「保存并应用」即可留存。`);
          }}
        />
      )}
      <SkinLibrary skins={skins} activeId={activeId} selectedId={selectedId} onPick={(s) => load(s)} />
      {ioOpen && <ImportExport key={draft.id} draft={draft} onImport={importSkin} onClose={() => setIoOpen(false)} />}

      <div className="skin-work">
        <section className="skin-panel" aria-label="编辑皮肤">
          <div className="skin-panel-head">
            <h3>编辑皮肤</h3>
            <span className="settings-pill">{selectedId === null ? "新建皮肤" : builtin ? "预设 · 修改会另存" : "自定义皮肤"}</span>
          </div>
          <div className="skin-tabs" role="tablist" aria-label="编辑分组">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" className="skin-tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
            ))}
          </div>
          <div className="skin-controls" role="tabpanel" aria-label={TABS.find(([id]) => id === tab)![1]}>
            {tab === "colors" && <ColorsTab draft={draft} edit={edit} />}
            {tab === "surface" && <SurfaceTab draft={draft} edit={edit} wallpaper={wallpaper} onStatus={setStatus} />}
            {tab === "reading" && <ReadingTab draft={draft} edit={edit} onOpenLinks={() => setTab("links")} />}
            {tab === "links" && <LinksTab draft={draft} edit={edit} />}
            {tab === "bots" && (
              <BotsTab
                draft={draft}
                edit={edit}
                dragPreview={dragPreview}
                onDragPreview={setDragPreview}
                dragDroppedSeq={dragDroppedSeq}
                onTestDrop={() => setDragDroppedSeq((n) => n + 1)}
              />
            )}
            {tab === "shape" && <ShapeTab draft={draft} edit={edit} cssPaused={cssPaused} />}
          </div>
        </section>

        <section className="skin-panel" aria-label="实时预览">
          <div className="skin-panel-head">
            <h3>实时预览</h3>
            {tab === "bots" ? (
              <Seg label="预览侧栏形态" value={previewSide} options={[["rail", "折叠侧栏"], ["expanded", "展开侧栏"]]} onChange={setPreviewSide} />
            ) : (
              <span className="settings-pill">{draft.mode === "dark" ? "深色" : "浅色"} · 1:1 实时联动</span>
            )}
          </div>
          <div className="skin-previews">
            <SkinPreview
              skin={draft}
              tab={tab}
              side={previewSide}
              wallpaper={wallpaper}
              botDragState={dragPreview}
              botDragDropSeq={dragDroppedSeq}
              onTestDrop={() => setDragDroppedSeq((n) => n + 1)}
            />
          </div>
        </section>
      </div>

      <footer className="skin-foot">
        <span className="settings-hint" role="status" data-testid="skin-status">{status}</span>
        <span className="skin-spacer" />
        {selectedId !== null && !builtin && <button type="button" className="btn-danger small" onClick={remove}>{confirmDelete ? "确认删除" : "删除"}</button>}
        <button type="button" className="btn-ghost small" disabled={!dirty || !source} onClick={() => source && load(source, "已撤销没保存的修改。")}>撤销修改</button>
        <button type="button" className="btn-primary small" disabled={!dirty && selectedId === activeId} onClick={save} data-testid="skin-save">保存并应用</button>
      </footer>
    </div>
  );
}

/** 设置 → 界面 → 外观 里的一排皮肤快捷卡，点一下就换；最后是去编辑页的入口。 */
export function SkinQuickRow({ onCustomize }: { onCustomize: () => void }) {
  const { skins, activeId } = useSkins();
  return (
    <div className="skin-quick" role="radiogroup" aria-label="皮肤">
      {skins.map((s) => (
        <button key={s.id} type="button" role="radio" className="skin-card is-quick" aria-checked={s.id === activeId} aria-pressed={s.id === activeId} onClick={() => setActiveSkin(s.id)} data-testid={`skin-quick-${s.id}`}>
          <SkinSwatch skin={s} />
          <span className="skin-card-name"><span>{s.name}</span></span>
        </button>
      ))}
      <button type="button" className="btn-ghost small skin-quick-more" onClick={onCustomize}>自定义皮肤…</button>
    </div>
  );
}
