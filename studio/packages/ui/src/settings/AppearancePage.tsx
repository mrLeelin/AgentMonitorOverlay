import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  activeSkin, applySkin, BUILTIN_SKINS, DEFAULT_SKIN_ID, deleteCustomSkin, isBuiltinSkin, newSkinId, normalizeSkin, saveCustomSkin, setActiveSkin,
  setCustomCssPaused, SKIN_BASES, SKIN_BRAND_PRESETS, SKIN_CODE_FONTS, SKIN_LINK_PRESETS, SKIN_UI_FONTS, useSkins,
  type SkinConfig, type SkinMode, type SkinSurfaceOverrides,
} from "../lib/skin.js";
import { compressWallpaper, loadWallpaper, pruneWallpapers, putWallpaper } from "../lib/skinWallpaper.js";
import { SettingsPageActions } from "./PageActions.js";
import { SkinPreview, SkinSwatch } from "./SkinPreview.js";
import "./appearance.css";

// 设置 → 通用 → 外观皮肤（2026-12-10 用户定，方案 plans/done/studio-custom-skin.md）：上面是皮肤库，左栏四个分页调参数，
// 右栏同时预览深色和浅色。改动先只在这一页（和打开「同步到当前窗口」时的这个窗口），点「保存并应用」才存下来；
// 改内置预设保存时另存为一套自己的皮肤。

type TabId = "colors" | "surface" | "reading" | "shape";
const TABS: [TabId, string][] = [["colors", "配色"], ["surface", "背景层次"], ["reading", "阅读对话"], ["shape", "形态进阶"]];
type PreviewMode = "both" | SkinMode;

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
  const [mode, setMode] = useState<SkinMode>("dark");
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
      <Row title="品牌主色" hint="按钮、选中项和强调色都从它推出来，深浅两种背景上都保证看得清。">
        <Swatches label="品牌主色" value={draft.brand} presets={SKIN_BRAND_PRESETS} onChange={(v) => edit("brand", v)} />
      </Row>
      <Row title="底色基调">
        <Seg label="底色基调" value={draft.base} options={Object.entries(SKIN_BASES).map(([k, b]) => [k as SkinConfig["base"], b.label] as const)} onChange={(v) => edit("base", v)} />
      </Row>
      <Row title="分区底色" aside={<Seg label="分区底色的模式" value={mode} options={[["dark", "深色"], ["light", "浅色"]]} onChange={setMode} />}>
        <label className="skin-switch-row">
          <span>单独设置{mode === "dark" ? "深色" : "浅色"}下的分区底色（不勾时按底色基调自动推导）</span>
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
  return (
    <>
      <Row title="背景材质" hint={draft.surfaceBg !== "solid" ? "光晕、点阵和壁纸画在工作台最底层，面板会变成半透明让它透出来。" : undefined}>
        <Seg label="背景材质" value={draft.surfaceBg} options={[["solid", "纯色"], ["glow", "品牌光晕"], ["dots", "点阵纹理"], ["image", "自定义壁纸"]]} onChange={(v) => edit("surfaceBg", v)} />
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
      <Row title="面板层次" hint={draft.panelStyle === "glass" && draft.surfaceBg === "solid" ? "毛玻璃要配合光晕、点阵或壁纸才看得出来。" : undefined}>
        <Seg label="面板层次" value={draft.panelStyle} options={[["flat", "扁平"], ["elevated", "轻投影"], ["glass", "微妙毛玻璃"]]} onChange={(v) => edit("panelStyle", v)} />
      </Row>
      <Row title="边框清晰度">
        <Seg label="边框清晰度" value={draft.borderLevel} options={[["subtle", "极隐"], ["standard", "标准"], ["crisp", "清晰"]]} onChange={(v) => edit("borderLevel", v)} />
      </Row>
    </>
  );
}

function ReadingTab({ draft, edit }: { draft: SkinConfig; edit: Edit }) {
  const brightId = useId();
  const uiFontId = useId();
  const codeFontId = useId();
  const customFontId = useId();
  const sizeId = useId();
  return (
    <>
      <Row title="文件链接配色">
        <Seg label="文件链接配色" value={draft.linkMode} options={[["custom", "独立色相"], ["brand", "跟随品牌色"]]} onChange={(v) => edit("linkMode", v)} />
      </Row>
      {draft.linkMode === "custom" && (
        <Row title="链接基础色">
          <Swatches label="链接基础色" value={draft.linkColor} presets={SKIN_LINK_PRESETS} onChange={(v) => edit("linkColor", v)} />
        </Row>
      )}
      <Row title="文件链接亮度" htmlFor={brightId} aside={<output>{draft.linkBrightness}%</output>} hint="只改对话里的文件链接，按钮和侧栏不变。">
        <Range id={brightId} value={draft.linkBrightness} min={0} max={100} onChange={(v) => edit("linkBrightness", v)} />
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

/** 皮肤库：内置预设和自己的皮肤，点一下载进编辑区。 */
function SkinLibrary({ skins, activeId, selectedId, onPick }: { skins: SkinConfig[]; activeId: string; selectedId: string | null; onPick: (s: SkinConfig) => void }) {
  return (
    <section className="skin-library" aria-label="皮肤库">
      {skins.map((s) => (
        <button key={s.id} type="button" className="skin-card" aria-pressed={selectedId === s.id} onClick={() => onPick(s)} data-testid={`skin-card-${s.id}`}>
          <SkinSwatch skin={s} />
          <span className="skin-card-name">
            <span>{s.name}</span>
            <span className="skin-tag" data-active={s.id === activeId || undefined}>{s.id === activeId ? "使用中" : isBuiltinSkin(s.id) ? "预设" : "自定义"}</span>
          </span>
        </button>
      ))}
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

/** 设置 → 外观皮肤。 */
export function AppearancePage() {
  const { skins, activeId, cssPaused } = useSkins();
  const [selectedId, setSelectedId] = useState<string | null>(activeId);
  const [draft, setDraft] = useState<SkinConfig>(() => structuredClone(activeSkin()));
  const [tab, setTab] = useState<TabId>("colors");
  const [previewMode, setPreviewMode] = useState<PreviewMode>("both");
  const [live, setLive] = useState(true);
  const [ioOpen, setIoOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [status, setStatus] = useState("选一套皮肤，或在下面四个分页里细调；点「保存并应用」后生效。");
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

  const modes: SkinMode[] = previewMode === "both" ? ["dark", "light"] : [previewMode];
  return (
    <div className="skin-page" data-testid="skin-page">
      <SettingsPageActions>
        <label className="skin-live" title="在这个窗口里直接换上正在编辑的皮肤；不保存的话，离开这一页就换回来">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          同步到当前窗口
        </label>
        <button type="button" className="btn-ghost small" aria-expanded={ioOpen} onClick={() => setIoOpen((v) => !v)}>导入 / 导出</button>
        <button type="button" className="btn-ghost small" onClick={() => { setSelectedId(null); setDraft({ ...structuredClone(draft), id: newSkinId(), name: "我的皮肤" }); setTab("colors"); setStatus("以当前设置为起点新建皮肤，改好后保存。"); }}>新建皮肤</button>
      </SettingsPageActions>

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
            {tab === "reading" && <ReadingTab draft={draft} edit={edit} />}
            {tab === "shape" && <ShapeTab draft={draft} edit={edit} cssPaused={cssPaused} />}
          </div>
        </section>

        <section className="skin-panel" aria-label="实时预览">
          <div className="skin-panel-head">
            <h3>实时预览</h3>
            <Seg label="预览模式" value={previewMode} options={[["both", "深浅对比"], ["dark", "仅深色"], ["light", "仅浅色"]]} onChange={setPreviewMode} />
          </div>
          <div className="skin-previews">
            {modes.map((m) => <SkinPreview key={m} skin={draft} mode={m} wallpaper={wallpaper} />)}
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
