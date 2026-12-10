import type { CSSProperties } from "react";
import { contrastRatio, deriveSkin, rgba, SKIN_CODE_FONTS, SKIN_UI_FONTS, type SkinConfig, type SkinMode } from "../lib/skin.js";

// 外观皮肤页右栏的缩略工作台（2026-12-10，照 plans/done/studio-appearance-prototype.html）：顶栏、侧栏、任务卡、画布格、
// 对话（气泡、文件链接、行内代码、代码块、输入框），颜色全部来自 deriveSkin，和写进窗口的是同一份。

/** 没选壁纸时「自定义壁纸」预览用的抽象底图。 */
const SAMPLE_WALLPAPER = "data:image/svg+xml;utf8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><radialGradient id="a" cx="20%" cy="20%" r="60%"><stop offset="0%" stop-color="#4f6ef7" stop-opacity=".75"/><stop offset="100%" stop-color="#0a0d18" stop-opacity="0"/></radialGradient><radialGradient id="b" cx="85%" cy="80%" r="55%"><stop offset="0%" stop-color="#1aabbc" stop-opacity=".65"/><stop offset="100%" stop-color="#0a0d18" stop-opacity="0"/></radialGradient></defs><rect width="800" height="500" fill="#141a2e"/><rect width="800" height="500" fill="url(#a)"/><rect width="800" height="500" fill="url(#b)"/></svg>',
);

const grade = (r: number, aaa: number) => (r >= aaa ? "AAA" : r >= 4.5 ? "AA" : "偏低");

function backgroundLayer(skin: SkinConfig, mode: SkinMode, wallpaper?: string): { layer: CSSProperties; scrim: CSSProperties } {
  const dark = mode === "dark";
  const p = deriveSkin(skin, mode);
  if (skin.surfaceBg === "glow") {
    return { layer: { background: `radial-gradient(circle at 18% 12%, ${rgba(skin.brand, dark ? 0.28 : 0.16)}, transparent 55%), radial-gradient(circle at 88% 85%, ${rgba(p.link, dark ? 0.22 : 0.12)}, transparent 50%)` }, scrim: {} };
  }
  if (skin.surfaceBg === "dots") {
    return { layer: { backgroundImage: `radial-gradient(${rgba(p.accent, dark ? 0.24 : 0.22)} 1px, transparent 1px)`, backgroundSize: "14px 14px" }, scrim: {} };
  }
  if (skin.surfaceBg === "image") {
    const scrim = skin.bgScrim / 100;
    return {
      layer: { backgroundImage: `url("${wallpaper ?? SAMPLE_WALLPAPER}")`, opacity: skin.bgOpacity / 100, filter: `blur(${skin.bgBlur}px)`, transform: "scale(1.06)" },
      scrim: { background: dark ? `rgba(0, 0, 0, ${scrim})` : `rgba(255, 255, 255, ${scrim})` },
    };
  }
  return { layer: {}, scrim: {} };
}

/** 一种模式（深或浅）的缩略工作台，带链接和正文的对比度徽章。 */
export function SkinPreview({ skin, mode, wallpaper }: { skin: SkinConfig; mode: SkinMode; wallpaper?: string }) {
  const p = deriveSkin(skin, mode);
  const linkRatio = contrastRatio(p.link, p.chatHex);
  const textRatio = contrastRatio(p.reply, p.chatHex);
  const bubble = skin.bubble === "gradient" ? `linear-gradient(135deg, ${p.bubble}, ${p.bubbleTo})` : p.bubble;
  const ui = SKIN_UI_FONTS[skin.uiFont].css;
  const code = skin.codeFont === "custom" ? `"${skin.customCodeFont ?? ""}", ${SKIN_CODE_FONTS.jetbrains.css}` : SKIN_CODE_FONTS[skin.codeFont].css;
  const style = {
    "--m-bg": p.bg, "--m-header": p.header, "--m-nav": p.nav, "--m-panel": p.panel, "--m-chat": p.chat,
    "--m-canvas": p.canvas, "--m-dot": p.canvasDot, "--m-accent": p.accent, "--m-cta": p.cta, "--m-cta-ink": p.ctaInk,
    "--m-link": p.link, "--m-ink": p.ink, "--m-reply": p.reply, "--m-muted": p.muted, "--m-line": p.line,
    "--m-line-strong": p.lineStrong, "--m-selected": p.selected, "--m-bubble": bubble, "--m-bubble-border": p.bubbleBorder,
    "--m-code-bg": p.codeBg, "--m-code-ink": p.codeInk, "--m-code-border": p.codeBorder, "--m-selection": p.selection,
    "--m-shadow": skin.panelStyle === "elevated" ? `0 4px 12px ${p.shadow}` : "none",
    "--m-blur": skin.panelStyle === "glass" && skin.surfaceBg !== "solid" ? "blur(10px)" : "none",
    "--m-radius": `${skin.radius}px`,
    "--m-gap": skin.density === "compact" ? "6px" : skin.density === "comfortable" ? "13px" : "9px",
    "--m-font": ui,
    "--m-display": skin.uiFont === "editorial" ? '"Noto Serif SC Variable", "Songti SC", "SimSun", serif' : ui,
    "--m-code": code,
    "--m-size": `${Math.max(11, skin.chatFontSize - 2)}px`,
    "--m-lh": String(skin.chatLineHeight),
    colorScheme: mode,
  } as CSSProperties;
  const bg = backgroundLayer(skin, mode, wallpaper);
  return (
    <div className="skin-preview-set" data-mode={mode}>
      <div className="skin-preview-head">
        <h4>{mode === "dark" ? "深色模式" : "浅色模式"}</h4>
        <span className="skin-metric" data-warn={linkRatio < 4.5 || undefined}>链接 {linkRatio.toFixed(1)}:1 {grade(linkRatio, 7)}</span>
        <span className="skin-metric" data-warn={textRatio < 4.5 || undefined}>正文 {textRatio.toFixed(1)}:1 {grade(textRatio, 7)}</span>
      </div>
      <div className="skin-mock" style={style} aria-hidden="true">
        <div className="skin-mock-layer" style={bg.layer} />
        <div className="skin-mock-layer" style={bg.scrim} />
        <div className="skin-mock-inner">
          <div className="skin-mock-top">
            <span className="skin-mock-brand"><span className="skin-mock-logo">A</span>AMO Studio</span>
            <span className="skin-mock-cta">＋ 新任务</span>
          </div>
          <div className="skin-mock-body">
            <div className="skin-mock-side">
              <div className="skin-mock-nav is-active"><span>全部任务</span><span>6</span></div>
              <div className="skin-mock-nav"><span>最近会话</span><span>3</span></div>
              <div className="skin-mock-task">
                <strong>窗口交互优化</strong>
                <div className="skin-mock-states">
                  <span><i style={{ background: skin.statusColors.running }} />运行</span>
                  <span><i style={{ background: skin.statusColors.attention }} />待确认</span>
                  <span><i style={{ background: skin.statusColors.completed }} />完成</span>
                </div>
              </div>
              <div className="skin-mock-canvas"><span>主控</span><span>执行</span></div>
            </div>
            <div className="skin-mock-chat">
              <div className="skin-mock-user">窗口和显示组件是在哪绑定的？</div>
              <div className="skin-mock-reply">
                参考文档 <span className="skin-mock-link">Doc/ai/WindowPatterns.md</span>，里面说明了 <span className="skin-mock-code">SettingsDialog</span> 与主题变量的绑定方式。
                <pre className="skin-mock-pre">applySkin(activeSkin()); // 主窗口与 Focus 一起换</pre>
              </div>
              <div className="skin-mock-composer"><span>继续这段会话…</span><span className="skin-mock-send">↑</span></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 皮肤库卡片上的小色样：对话底、侧栏、主色条、链接条（深色）。 */
export function SkinSwatch({ skin }: { skin: SkinConfig }) {
  const p = deriveSkin(skin, "dark");
  const style = { "--sw-bg": p.chatHex, "--sw-side": deriveSkin({ ...skin, surfaceBg: "solid" }, "dark").nav, "--sw-accent": p.accent, "--sw-link": p.link } as CSSProperties;
  return (
    <span className="skin-swatch" style={style} aria-hidden="true">
      <span className="skin-swatch-side"><i /><i /></span>
      <span className="skin-swatch-main"><span className="skin-swatch-bar" /><span className="skin-swatch-link" /></span>
    </span>
  );
}
