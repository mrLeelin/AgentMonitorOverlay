import type { CSSProperties } from "react";
import { IconFileSolid } from "../attach/icons.js";
import { TimelineRailFx } from "../chat/TimelineRailFx.js";
import { botMascotUrl } from "../bots/BotAvatar.js";
import { BOT_SHORT_LABELS, botStatusGlowFilter, botStatusRingBackground, botStatusRingBloom } from "../bots/botStatusVisual.js";
import { BOT_NAV_STATUS_LABELS, type ActiveBotStatus } from "../bots/botNavStatus.js";
import { contrastRatio, deriveSkin, rgba, skinGridImage, SKIN_CODE_FONTS, SKIN_UI_FONTS, type SkinConfig, type SkinMode } from "../lib/skin.js";

// 外观皮肤页右栏的「聚焦实时预览舞台」：跟随当前编辑分页，1:1 清晰放大展示你正在改的那一块，
// 改颜色、材质、字号、超链接、机器人拖动框或圆角密度时，每一项变化都一眼可见。

export type SkinPreviewTab = "colors" | "surface" | "reading" | "links" | "bots" | "shape";

const SAMPLE_WALLPAPER = "data:image/svg+xml;utf8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><radialGradient id="a" cx="20%" cy="20%" r="60%"><stop offset="0%" stop-color="#4f6ef7" stop-opacity=".75"/><stop offset="100%" stop-color="#0a0d18" stop-opacity="0"/></radialGradient><radialGradient id="b" cx="85%" cy="80%" r="55%"><stop offset="0%" stop-color="#1aabbc" stop-opacity=".65"/><stop offset="100%" stop-color="#0a0d18" stop-opacity="0"/></radialGradient></defs><rect width="800" height="500" fill="#141a2e"/><rect width="800" height="500" fill="url(#a)"/><rect width="800" height="500" fill="url(#b)"/></svg>',
);

const grade = (r: number, aaa: number) => (r >= aaa ? "AAA" : r >= 4.5 ? "AA" : "偏低");

const PREVIEW_BOTS: ReadonlyArray<{ id: "N1" | "H1" | "S2" | "J1" | "A1"; name: string; preview: string; unread?: boolean; paused?: boolean; selected?: boolean; chats: readonly ActiveBotStatus[] }> = [
  { id: "N1", name: "独角鲸", preview: "#142 等你确认，另有 3 聊并发", unread: true, chats: ["help", "review", "working", "working"] },
  { id: "H1", name: "锤头鲨", preview: "3 个页面任务并行中", chats: ["working", "working", "working", "queued"] },
  { id: "S2", name: "海马", preview: "回归已完成，请验收", unread: true, chats: ["review"] },
  { id: "J1", name: "水母", preview: "已暂停接单", paused: true, chats: [] },
  { id: "A1", name: "海豹", preview: "随时待命", selected: true, chats: [] },
];

const PRIO: Record<ActiveBotStatus, number> = { help: 8, review: 7, archivable: 6, working: 5, unread: 4, queued: 3, waiting: 2 };

function summarizePreviewBot(chats: readonly ActiveBotStatus[], maxSegs: number) {
  const counts = new Map<ActiveBotStatus, number>();
  for (const s of chats) counts.set(s, (counts.get(s) ?? 0) + 1);
  const entries = [...counts.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => PRIO[b.status] - PRIO[a.status]);
  const segments = [...chats].sort((a, b) => PRIO[b] - PRIO[a]).slice(0, maxSegs);
  const human = chats.filter((s) => s === "help" || s === "review" || s === "archivable").length;
  return { primary: entries[0]?.status, entries, segments, total: chats.length, human, auto: chats.length - human };
}

function backgroundLayer(skin: SkinConfig, mode: SkinMode, wallpaper?: string): { layer: CSSProperties; scrim: CSSProperties } {
  const dark = mode === "dark";
  const p = deriveSkin(skin, mode);
  if (skin.surfaceBg === "glow") {
    const k = Math.max(0.08, skin.glowIntensity / 100);
    return { layer: { background: `radial-gradient(circle at 16% 10%, ${rgba(skin.brand, +(dark ? 0.68 * k : 0.34 * k).toFixed(2))}, transparent 58%), radial-gradient(circle at 86% 84%, ${rgba(p.link, +(dark ? 0.54 * k : 0.26 * k).toFixed(2))}, transparent 54%)` }, scrim: {} };
  }
  if (skin.surfaceBg === "dots") {
    if (skin.canvasPattern === "plain") return { layer: {}, scrim: {} };
    if (skin.canvasPattern === "grid") return { layer: { backgroundImage: skinGridImage(p.line), backgroundSize: "24px 24px" }, scrim: {} };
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

const TAB_STAGE_LABELS: Record<SkinPreviewTab, string> = {
  colors: "配色与对比度舞台",
  surface: "材质、画布与浮窗舞台",
  reading: "对话与代码阅读舞台",
  links: "10 类超链接实景舞台",
  bots: "机器人拖动框与状态舞台",
  shape: "圆角、密度与导航舞台",
};

/** 聚焦实时预览舞台：随当前编辑分页动态切换 1:1 清晰实景，也可随时切回「完整工作台」。 */
export function SkinPreview({
  skin,
  mode = skin.mode,
  tab = "colors",
  side = "rail",
  wallpaper,
  botDragState = "ready",
  botDragDropSeq = 0,
  onTestDrop,
}: {
  skin: SkinConfig;
  mode?: SkinMode;
  tab?: SkinPreviewTab;
  side?: "rail" | "expanded";
  wallpaper?: string;
  botDragState?: "ready" | "over";
  botDragDropSeq?: number;
  onTestDrop?: () => void;
}) {
  const p = deriveSkin(skin, mode);
  const bs = skin.botStatus;
  const lc = skin.linkConfig;
  const linkRatio = Math.min(contrastRatio(p.link, p.chatHex), ...Object.values(p.links).map((c) => contrastRatio(c, p.chatHex)));
  const textRatio = contrastRatio(p.reply, p.chatHex);
  const bubble = skin.bubble === "gradient" ? `linear-gradient(135deg, ${p.bubble}, ${p.bubbleTo})` : p.bubble;
  const ui = SKIN_UI_FONTS[skin.uiFont].css;
  const code = skin.codeFont === "custom" ? `"${skin.customCodeFont ?? ""}", ${SKIN_CODE_FONTS.jetbrains.css}` : SKIN_CODE_FONTS[skin.codeFont].css;
  const densityH = skin.density === "compact" ? 28 : skin.density === "comfortable" ? 38 : 32;
  const style = {
    "--m-bg": p.bg, "--m-header": p.header, "--m-nav": p.nav, "--m-panel": p.panel, "--m-chat": p.chat,
    "--m-canvas": p.canvas, "--m-dot": p.canvasDot, "--m-accent": p.accent, "--m-cta": p.cta, "--m-cta-ink": p.ctaInk,
    "--m-link": p.link, "--m-ink": p.ink, "--m-reply": p.reply, "--m-muted": p.muted, "--m-line": p.line,
    "--m-line-strong": p.lineStrong, "--m-selected": p.selected, "--m-bubble": bubble, "--m-bubble-border": p.bubbleBorder,
    "--m-code-bg": p.codeBg, "--m-code-ink": p.codeInk, "--m-code-border": p.codeBorder, "--m-selection": p.selection,
    "--panel": p.panel, "--border": p.line, "--text": p.ink, "--chat-label": p.ink, "--r-m": `${skin.radius}px`,
    "--amo-ref-task": p.links.task, "--amo-ref-topic": p.links.topic, "--amo-ref-project": p.links.project,
    "--amo-ref-session": p.links.session, "--amo-ref-bot": p.links.bot, "--amo-ref-file": p.links.file,
    "--amo-ref-folder": p.links.file, "--amo-ref-image": p.links.file, "--amo-ref-url": p.links.url,
    "--amo-ref-skill": p.links.skill, "--amo-ref-action": p.links.action, "--amo-ref-anno": p.links.anno,
    "--amo-ref-session-max": `${lc.sessionMaxCh}ch`,
    "--amo-ref-glow": (skin.glowIntensity / 100).toFixed(2),
    "--m-shadow": skin.panelStyle === "elevated" ? `0 8px 22px ${p.shadow}` : "none",
    "--m-glow": skin.glowIntensity > 0 ? `inset 0 1px 0 rgba(255,255,255,0.18), 0 0 ${Math.round(6 + (skin.glowIntensity / 100) * 14)}px ${rgba(skin.brand, +(0.22 + (skin.glowIntensity / 100) * 0.42).toFixed(2))}` : "none",
    "--m-blur": skin.panelStyle === "glass" && skin.surfaceBg !== "solid" ? "blur(12px)" : "none",
    "--m-radius": `${skin.radius}px`,
    "--m-ctl-h": `${densityH}px`,
    "--m-gap": skin.density === "compact" ? "8px" : skin.density === "comfortable" ? "15px" : "11px",
    "--m-font": ui,
    "--m-display": skin.uiFont === "editorial" ? '"Noto Serif SC Variable", "Songti SC", "SimSun", serif' : ui,
    "--m-code": code,
    "--m-size": `${skin.chatFontSize}px`,
    "--m-lh": String(skin.chatLineHeight),
    "--m-spin": `${bs.spinSeconds}s`,
    filter: skin.brightness !== 100 ? `brightness(${skin.brightness}%)` : undefined,
    colorScheme: mode,
  } as CSSProperties;
  const bg = backgroundLayer(skin, mode, wallpaper);
  const tall = bs.style === "pill" || bs.style === "dots";
  const allowAnim = skin.motion !== "snappy";

  const renderBotRail = () => (
    <div className="skin-mock-rail" data-rail-name={bs.railName}>
      {PREVIEW_BOTS.map((bot) => {
        const info = summarizePreviewBot(bot.chats, bs.maxSegments);
        const state = bot.paused ? "paused" : (info.primary ?? "idle");
        const hasWorking = info.segments.includes("working");
        const animCls = !allowAnim ? "" : hasWorking && bs.workingAnim === "spin" ? "is-spin" : hasWorking && bs.workingAnim === "pulse" ? "is-pulse" : state === "help" && bs.helpPulse ? "is-pulse" : "";
        const primaryCol = state === "paused" || state === "idle" ? "var(--m-muted)" : bs.colors[state];
        const glowFilter = state !== "paused" && state !== "idle" ? botStatusGlowFilter(bs.glow, primaryCol) : undefined;
        const ringBloom = state !== "paused" && state !== "idle" ? botStatusRingBloom(bs.glow) : {};
        const ringSize = 24 + (bs.gap + bs.thickness) * 2;
        const ringBg = botStatusRingBackground(info.segments, bs, !bot.paused, !!bot.unread);
        const mask = `radial-gradient(farthest-side, transparent calc(100% - ${bs.thickness + 0.3}px), #000 calc(100% - ${bs.thickness}px))`;
        return (
          <div key={bot.id} className={`skin-m-rail-btn${bot.selected ? " is-sel" : ""}${tall ? " is-tall" : ""}${bot.paused ? " is-paused" : ""}`}>
            {bs.style === "ring" && ringBg && (
              ringBg === "paused"
                ? <span className="skin-m-ring is-paused" style={{ width: ringSize, height: ringSize }} />
                : <span className="skin-m-ring-glow">
                    {ringBloom.bloom && <span className={`skin-m-ring-bloom ${animCls}`} style={{ width: ringSize + 2, height: ringSize + 2, background: ringBg, WebkitMask: mask, mask, ...ringBloom.bloom }} />}
                    <span className={`skin-m-ring ${animCls}`} style={{ width: ringSize, height: ringSize, background: ringBg, WebkitMask: mask, mask, filter: ringBloom.coreFilter }} />
                  </span>
            )}
            {bs.style === "badge" && state !== "idle" && <>
              <span className={`skin-m-badge ${state === "help" && bs.helpPulse && allowAnim ? "is-pulse" : ""}`} style={{ background: primaryCol, filter: glowFilter }} />
              {info.entries.length > 1 && <span className="skin-m-sats">{info.entries.slice(1, 3).map((e) => <i key={e.status} style={{ background: bs.colors[e.status] }} />)}</span>}
            </>}
            {bs.style === "split" && state !== "idle" && <>
              {info.human > 0 && <span className={`skin-m-split-h ${state === "help" && bs.helpPulse && allowAnim ? "is-pulse" : ""}`} style={{ background: primaryCol, filter: glowFilter }}>{info.human}</span>}
              {info.auto > 0 && <span className={`skin-m-split-a ${allowAnim && hasWorking && bs.workingAnim === "spin" ? "is-spin" : ""}`} style={{ borderColor: hasWorking ? bs.colors.working : bs.colors.queued }} />}
            </>}
            {bs.style === "bar" && state !== "idle" && (
              <span className="skin-m-bars" style={{ filter: glowFilter }}>
                {(bot.paused ? [{ c: "var(--m-muted)", h: 6 }] : info.entries.slice(0, 4).map((e, i) => ({ c: bs.colors[e.status], h: i === 0 ? 10 : 5 }))).map((g, i) => (
                  <i key={i} style={{ width: Math.max(2, Math.round(bs.thickness)), height: g.h, background: g.c }} />
                ))}
              </span>
            )}
            {bs.style === "dock" && state !== "idle" && (
              <span className={`skin-m-dock ${animCls}`} style={{ height: Math.max(2, bs.thickness), filter: glowFilter }}>
                {(bot.paused ? ["var(--m-muted)"] : info.segments.slice(0, 4).map((st) => bs.colors[st])).map((c, i) => <i key={i} style={{ background: c }} />)}
              </span>
            )}
            <span className="skin-m-frame" data-frame={bs.frame} data-active={state !== "idle" && state !== "paused" ? "true" : undefined}
              style={state !== "idle" && state !== "paused" ? ({ "--m-frame-accent": primaryCol } as CSSProperties) : undefined}>
              <span className={`skin-m-av${tall || bs.style === "dock" ? " is-sm" : ""}`}><img src={botMascotUrl(bot.id)} alt="" /></span>
            </span>
            {bs.style === "dots" && state !== "idle" && (
              <span className="skin-m-dots">{(bot.paused ? ["var(--m-muted)"] : info.segments.slice(0, 4).map((st) => bs.colors[st])).map((c, i) => <i key={i} style={{ background: c }} />)}</span>
            )}
            {bs.style === "pill" && state !== "idle" && (
              <span className="skin-m-pill" style={{ color: primaryCol, background: `color-mix(in srgb, ${primaryCol} 18%, transparent)` }}>
                {bot.paused ? "暂停" : (info.total > 1 ? `${BOT_SHORT_LABELS[state]}+${info.total - 1}` : BOT_SHORT_LABELS[state])}
              </span>
            )}
            {bot.unread && !(bs.style === "split" && info.human > 0) && <span className="skin-m-unread" style={{ background: bs.colors.unread }} />}
            {bs.railName === "dock" && bot.selected && (
              <span className="skin-m-dock-pill">
                <span>{bot.name}</span>
                <i className="skin-m-dock-alt">Alt</i>
              </span>
            )}
            {bs.railName === "drawer" && (
              <span className="skin-m-drawer-copy">
                <strong>{bot.name}</strong>
                <span>{bot.paused ? "已暂停" : state === "idle" ? "空闲" : BOT_SHORT_LABELS[state]}</span>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderBotExpanded = () => (
    <div className="skin-mock-side is-stage">
      {PREVIEW_BOTS.map((bot) => {
        const info = summarizePreviewBot(bot.chats, bs.maxSegments);
        const state = bot.paused ? "paused" : (info.primary ?? "idle");
        const ringBg = botStatusRingBackground(info.segments, bs, !bot.paused, !!bot.unread);
        const col = state === "idle" || state === "paused" ? "var(--m-muted)" : bs.colors[state];
        return (
          <div key={bot.id} className={`skin-m-bot${bot.selected ? " is-sel" : ""}${bot.paused ? " is-paused" : ""}`}>
            <span className="skin-m-bot-av">
              {bs.expandedRing && ringBg && ringBg !== "paused" && (() => {
                const eb = state !== "idle" && state !== "paused" ? botStatusRingBloom(bs.glow) : {};
                return (
                  <span className="skin-m-bot-ring-glow" style={{ inset: -Math.max(1.5, bs.gap + 0.8) }}>
                    {eb.bloom && <span className="skin-m-bot-ring skin-m-bot-ring-bloom" style={{ padding: Math.min(3.2, bs.thickness + 0.8), background: ringBg, ...eb.bloom }} />}
                    <span className="skin-m-bot-ring" style={{ padding: Math.min(2.4, bs.thickness), background: ringBg, filter: eb.coreFilter }} />
                  </span>
                );
              })()}
              <span className="skin-m-frame is-exp" data-frame={bs.frame} data-active={state !== "idle" && state !== "paused" ? "true" : undefined}
                style={state !== "idle" && state !== "paused" ? ({ "--m-frame-accent": col } as CSSProperties) : undefined}>
                <span className="skin-m-av is-lg"><img src={botMascotUrl(bot.id)} alt="" /></span>
              </span>
            </span>
            <span className="skin-m-bot-copy">
              <span className="skin-m-bot-top">
                <strong>{bot.name}</strong>
                <span className="skin-m-bot-state" style={state === "idle" ? undefined : { color: col, background: `color-mix(in srgb, ${col} 15%, transparent)` }}>{BOT_NAV_STATUS_LABELS[state]}</span>
              </span>
              {info.total > 1 && bs.expandedMulti === "chips" ? (
                <span className="skin-m-bot-chips">
                  {info.entries.map((e) => <span key={e.status} style={{ color: bs.colors[e.status], background: `color-mix(in srgb, ${bs.colors[e.status]} 16%, transparent)` }}><i style={{ background: bs.colors[e.status] }} />{e.count} {BOT_NAV_STATUS_LABELS[e.status]}</span>)}
                </span>
              ) : info.total > 1 && bs.expandedMulti === "dots" ? (
                <span className="skin-m-bot-chips">
                  {info.entries.map((e) => <span key={e.status}><i style={{ background: bs.colors[e.status] }} />{e.count}</span>)}
                </span>
              ) : (
                <span className="skin-m-bot-prev">{bot.preview}</span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="skin-preview-set" data-mode={mode}>
      <div className="skin-preview-head">
        <h4>{TAB_STAGE_LABELS[tab]}</h4>
        <span className="skin-metric" data-warn={linkRatio < 4.5 || undefined}>链接 {linkRatio.toFixed(1)}:1 {grade(linkRatio, 7)}</span>
        <span className="skin-metric" data-warn={textRatio < 4.5 || undefined}>正文 {textRatio.toFixed(1)}:1 {grade(textRatio, 7)}</span>
      </div>

      <div
        className="skin-mock"
        style={style}
        data-tab={tab}
        data-link-style={lc.style}
        data-link-icons={lc.showIcon ? "on" : "off"}
        data-nav-active={skin.navActiveStyle}
        data-composer={skin.composerStyle}
        data-process={skin.processStyle}
        data-canvas-pattern={skin.canvasPattern}
        data-canvas-edge={skin.canvasEdge}
        data-scrollbar={skin.scrollbarStyle}
      >
        <div className="skin-mock-layer" style={bg.layer} />
        <div className="skin-mock-layer" style={bg.scrim} />
        <div className="skin-mock-inner">
          <div className="skin-mock-top">
            <span className="skin-mock-brand"><span className="skin-mock-logo">A</span>{skin.name || "AMO Studio"}</span>
            <span className="skin-mock-cta" style={{ boxShadow: "var(--m-glow)" }}>＋ 新任务</span>
          </div>

          {/* 配色舞台 */}
          {tab === "colors" && (
            <div className="skin-stage">
              <div className="skin-stage-surfaces">
                <div className="skin-stage-surface" style={{ background: "var(--m-nav)" }}><span>侧栏底色</span><strong>导航与列表</strong></div>
                <div className="skin-stage-surface" style={{ background: "var(--m-chat)" }}><span>对话底色</span><strong>消息正文区</strong></div>
                <div className="skin-stage-surface is-canvas"><span>画布底色</span><strong>任务节点图</strong></div>
              </div>
              <div className="skin-stage-card">
                <div className="skin-stage-label">状态色与文字选中</div>
                <div className="skin-stage-pills">
                  <span style={{ color: skin.statusColors.running, background: `color-mix(in srgb, ${skin.statusColors.running} 16%, transparent)` }}><i style={{ background: skin.statusColors.running }} />运行中</span>
                  <span style={{ color: skin.statusColors.attention, background: `color-mix(in srgb, ${skin.statusColors.attention} 16%, transparent)` }}><i style={{ background: skin.statusColors.attention }} />待处理</span>
                  <span style={{ color: skin.statusColors.completed, background: `color-mix(in srgb, ${skin.statusColors.completed} 16%, transparent)` }}><i style={{ background: skin.statusColors.completed }} />已完成</span>
                </div>
                <p className="skin-stage-select-demo">
                  拖选对话文字时，高亮底色会呈现为 <mark style={{ background: "var(--m-selection)", color: "var(--m-ink)" }}>选中的代码片段与指令</mark> 效果。
                </p>
              </div>
              <div className="skin-stage-card">
                <div className="skin-stage-label">代码 Diff 增删对比</div>
                <div className="skin-mock-diff is-large">
                  <span style={{ color: skin.diffColors.add, background: `color-mix(in srgb, ${skin.diffColors.add} 16%, transparent)` }}>+ applySkin(activeSkin()); // 即时同步全窗</span>
                  <span style={{ color: skin.diffColors.del, background: `color-mix(in srgb, ${skin.diffColors.del} 16%, transparent)` }}>- legacyThemeOverride();</span>
                </div>
              </div>
            </div>
          )}

          {/* 背景层次舞台 */}
          {tab === "surface" && (
            <div className="skin-stage">
              <div className="skin-stage-card is-elevated">
                <div className="skin-stage-label">面板层次（{skin.panelStyle === "flat" ? "扁平" : skin.panelStyle === "elevated" ? "轻投影" : "微妙毛玻璃"}）· 边框（{skin.borderLevel === "subtle" ? "极隐" : skin.borderLevel === "standard" ? "标准" : "清晰"}）</div>
                <div className="skin-stage-row">
                  <span className="skin-stage-btn is-primary" style={{ boxShadow: "var(--m-glow)" }}>主按钮泛光</span>
                  <span className="skin-stage-btn is-selected" style={{ boxShadow: "var(--m-glow)" }}>选中项高亮</span>
                  <span className="skin-stage-btn">次要按钮</span>
                </div>
              </div>
              <div className="skin-mock-canvas is-large">
                <span>主控 · 独角鲸</span>
                <i className="skin-mock-edge is-large" />
                <span>执行 · 锤头鲨</span>
              </div>
              <div
                className="skin-stage-focus"
                style={{
                  background: skin.focusOpacity < 100 ? `color-mix(in srgb, var(--m-panel) ${skin.focusOpacity}%, transparent)` : "var(--m-panel)",
                  borderColor: skin.focusGlow ? `color-mix(in srgb, var(--m-accent) 56%, var(--m-line-strong))` : "var(--m-line-strong)",
                  boxShadow: skin.focusGlow ? `0 10px 28px color-mix(in srgb, var(--m-accent) 26%, rgba(0,0,0,0.45))` : "var(--m-shadow)",
                }}
              >
                <div className="skin-stage-focus-head">
                  <strong>Focus 悬浮窗</strong>
                  <span>不透明度 {skin.focusOpacity}%{skin.focusGlow ? " · 微光边" : ""}</span>
                </div>
                <div className="skin-stage-focus-row">
                  <img src={botMascotUrl("N1")} alt="" />
                  <span>独角鲸 · 1 项待你确认</span>
                </div>
              </div>
            </div>
          )}

          {/* 阅读对话舞台 */}
          {tab === "reading" && (
            <div className="skin-stage is-chat skin-mock-chat">
              <div className="skin-mock-user" style={{ boxShadow: "var(--m-glow)" }}>
                帮我把设置页的实时预览改成按当前分页放大聚焦，调字号、气泡和代码块时一眼就能看出变化。
              </div>
              <div className="skin-mock-process">已读取 AppearancePage.tsx · 思考 1.2s · 3 处样式同步</div>
              <div className="skin-stage-timeline-box">
                <div className="turn-work" data-planned-work="" data-turn-running="" data-timeline-motion={skin.timelineMotion}>
                  <TimelineRailFx motion={skin.timelineMotion} />
                  <div className="pg" data-planned=""><span className="skin-tl-row">执行过程 · 5 次工具</span></div>
                  <div className="pg" data-planned=""><span className="skin-tl-row">执行过程 · 4 次工具</span></div>
                  <div className="pg" data-planned=""><span className="skin-tl-row">执行过程 · 1 次思考</span></div>
                  <div className="pg" data-planned="" data-running=""><span className="skin-tl-row is-active">正在分析请求 · 1 次工具</span></div>
                </div>
              </div>
              <div className="skin-mock-reply">
                已按当前皮肤的 <strong>{skin.chatFontSize}px</strong> 字号与 <strong>{skin.chatLineHeight}</strong> 行距渲染正文。行内代码如 <span className="skin-mock-code">compileSkinCss</span> 与独立代码块保持清晰对比：
                <pre className="skin-mock-pre">{"const next = deriveSkin(draft, draft.mode);\napplySkin(next); // 工作台与 Focus 同步生效"}</pre>
              </div>
              <div className="skin-mock-composer">
                <span>继续这段会话，或拖入机器人…</span>
                <span className="skin-mock-send">↑</span>
              </div>
            </div>
          )}

          {/* 超链接 10 类实景舞台 */}
          {tab === "links" && (
            <div className="skin-stage is-chat skin-mock-chat">
              <div className="skin-mock-user" style={{ boxShadow: "var(--m-glow)" }}>
                把 <span className="amo-ref mention-token" data-ref-kind="task" data-ref-tag="任务">@Merge主玩法</span>{" "}
                <span className="amo-ref mention-token" data-ref-kind="topic" data-ref-tag="专题">@服务器联调</span>{" "}
                <span className="amo-ref mention-token" data-ref-kind="project" data-ref-tag="项目">@Jellybean</span>{" "}
                和 <span className="amo-ref mention-token" data-ref-kind="session" data-ref-tag="会话"><span className="amo-ref-label">@直接升级主控开搞并将具体实现交给执行任务</span></span> 对齐一下。
              </div>
              <div className="skin-mock-reply">
                派给 <span className="amo-ref mention-token" data-ref-kind="bot" data-ref-tag="Bot">@独角鲸</span> 处理，参考{" "}
                <span className="amo-ref file-link" data-ref-kind="file" data-ref-tag="文件"><IconFileSolid />error-context.md</span>、
                <span className="amo-ref file-chip msg-url" data-ref-kind="url" data-ref-tag="网页"><span className="amo-ref-label">github.com</span></span>、
                <span className="amo-ref skill-token" data-ref-kind="skill" data-ref-tag="技能">$code-review</span>、
                <span className="amo-ref mention-token" data-ref-kind="action" data-ref-tag="指令">@快速提交</span> 与{" "}
                <span className="amo-ref mention-token" data-ref-kind="anno" data-ref-tag="批注">#批注-12</span>。
              </div>
              <div className="skin-stage-card">
                <div className="skin-stage-label">10 类实体全览（长会话截断：{lc.sessionMaxCh} ch）</div>
                <div className="skin-stage-link-wall">
                  <span className="amo-ref mention-token" data-ref-kind="task" data-ref-tag="任务">@任务卡</span>
                  <span className="amo-ref mention-token" data-ref-kind="topic" data-ref-tag="专题">@专题</span>
                  <span className="amo-ref mention-token" data-ref-kind="project" data-ref-tag="项目">@项目</span>
                  <span className="amo-ref mention-token" data-ref-kind="bot" data-ref-tag="Bot">@机器人</span>
                  <span className="amo-ref file-link" data-ref-kind="file" data-ref-tag="文件"><IconFileSolid />skin.ts</span>
                  <span className="amo-ref file-chip msg-url" data-ref-kind="url" data-ref-tag="网页"><span className="amo-ref-label">docs.amo.dev</span></span>
                  <span className="amo-ref skill-token" data-ref-kind="skill" data-ref-tag="技能">$ui-ux-pro-max</span>
                  <span className="amo-ref mention-token" data-ref-kind="action" data-ref-tag="指令">@同步皮肤</span>
                  <span className="amo-ref mention-token" data-ref-kind="anno" data-ref-tag="批注">#第42行批注</span>
                </div>
              </div>
            </div>
          )}

          {/* 机器人舞台：顶部大尺寸拖动框沙盒 + 下方侧栏状态实景 */}
          {tab === "bots" && (
            <div className="skin-stage">
              <div className="skin-stage-drag-sandbox">
                <div className="skin-stage-label">
                  <span>拖动框选实景 · {botDragState === "over" ? "拖入悬停" : "待投递"}</span>
                  {onTestDrop && <button type="button" className="skin-stage-mini-btn" onClick={onTestDrop}>试看落地</button>}
                </div>
                <div
                  key={botDragDropSeq > 0 ? `join-${botDragDropSeq}` : "join"}
                  className="bot-drag-zone skin-stage-join-box"
                  data-drag-style={bs.dragStyle}
                  data-bot-over={botDragState === "over" ? "join" : undefined}
                  data-bot-dropped={botDragDropSeq > 0 ? "join" : undefined}
                  style={{ "--bd-c": botDragState === "over" ? "#12b69b" : "var(--m-accent)", "--bd-r": "10px" } as CSSProperties}
                >
                  ＋ 拖到这里加入任务
                </div>
                <div
                  key={botDragDropSeq > 0 ? `drop-${botDragDropSeq}` : "composer"}
                  className="skin-mock-composer bot-drag-zone is-stage"
                  data-drag-style={bs.dragStyle}
                  data-bot-over={botDragState === "over" ? "message" : undefined}
                  data-bot-dropped={botDragDropSeq > 0 ? "message" : undefined}
                  style={{ "--bd-c": "var(--m-accent)", "--bd-r": "calc(var(--m-radius) + 2px)" } as CSSProperties}
                  onClick={onTestDrop}
                >
                  <span>{botDragState === "over" ? "松手即可插入机器人标签…" : "可以了 提交 git · 拖入机器人发消息"}</span>
                  <span className="skin-mock-send">↑</span>
                </div>
              </div>

              <div className="skin-stage-bot-split" data-side={side}>
                {side === "rail" ? (
                  <>
                    <div className="skin-stage-rail-wrap">{renderBotRail()}</div>
                    <div className="skin-stage-rail-note">
                      <strong>折叠侧栏实景</strong>
                      <p>当前展示收起态（48px）的头像框、状态指示、发光强度与名称提示，切右侧「展开侧栏」可看完整列表。</p>
                    </div>
                  </>
                ) : (
                  renderBotExpanded()
                )}
              </div>
            </div>
          )}

          {/* 形态进阶舞台 */}
          {tab === "shape" && (
            <div className="skin-stage">
              <div className="skin-stage-card">
                <div className="skin-stage-label">圆角（{skin.radius}px）与界面密度（{skin.density === "compact" ? "紧凑" : skin.density === "comfortable" ? "舒展" : "标准"}）</div>
                <div className="skin-stage-row">
                  <span className="skin-stage-ctl is-primary" style={{ boxShadow: "var(--m-glow)" }}>确认保存</span>
                  <span className="skin-stage-ctl">次要操作</span>
                  <span className="skin-stage-ctl is-input">输入框高度 {densityH}px…</span>
                </div>
              </div>
              <div className="skin-stage-shape-grid">
                <div className="skin-stage-card">
                  <div className="skin-stage-label">侧栏选中态</div>
                  <div className="skin-stage-nav-list">
                    <div className="skin-mock-nav is-active"><span>全部任务</span><span>6</span></div>
                    <div className="skin-mock-nav"><span>待我审阅</span><span>2</span></div>
                    <div className="skin-mock-nav"><span>专题画布</span><span>4</span></div>
                  </div>
                </div>
                <div className="skin-stage-card">
                  <div className="skin-stage-label">滚动条样式</div>
                  <div className="skin-stage-scroll">
                    <div>第 1 行 · 拖动滑块感受滚动条</div>
                    <div>第 2 行 · 品牌微亮 / 标准 / 隐藏</div>
                    <div>第 3 行 · 过渡动效：{skin.motion === "smooth" ? "柔和过渡" : "利落无延迟"}</div>
                    <div>第 4 行 · 桌宠：{skin.petSkin}</div>
                    <div>第 5 行 · 附加 CSS：{skin.customCssEnabled ? "已启用" : "未启用"}</div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 皮肤卡片里的小色块缩略图。 */
export function SkinSwatch({ skin }: { skin: SkinConfig }) {
  const p = deriveSkin(skin, skin.mode);
  const style = { "--sw-bg": p.bg, "--sw-side": p.nav, "--sw-accent": p.accent, "--sw-link": p.link, "--sw-line": p.lineStrong } as CSSProperties;
  return (
    <span className="skin-swatch" style={style} aria-hidden="true">
      <span className="skin-swatch-side"><i /><i /><i /></span>
      <span className="skin-swatch-main"><span className="skin-swatch-bar" /><span className="skin-swatch-link" /></span>
    </span>
  );
}
