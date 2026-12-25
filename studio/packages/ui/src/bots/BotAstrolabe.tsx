import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BOT_SKILL_LIMIT,
  type BotSkillCatalog,
  type BotSkillChoice,
  type BotSkillRef,
  type StudioBot,
} from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { useTextFile } from "../files/FilePreview.js";
import { viewFile } from "../files/FileLinks.js";
import { Markdown } from "../lib/markdown.js";
import type { SkinBotAstrolabeStyle } from "../lib/skin.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { BotAvatar } from "./BotAvatar.js";
import { floatPeriod, orbitPeriods, phase } from "./astrolabeMotion.js";
import "./botAstrolabe.css";

export type AstrolabeProps = {
  edition: SkinBotAstrolabeStyle;
  link: HostLink;
  bot: StudioBot;
  onSaved(saved: StudioBot): void;
  onBusy?(busy: boolean): void;
  onAutoSaveStatus?(status: { state: "idle" | "saving" | "saved" | "error"; text: string }): void;
};

type RightTab = "vault" | "mounted";
type SourceFilter = "all" | "project" | "plugin" | "global";
type DragPayload = { skill: BotSkillRef; from: "vault" | "sky" };

function SkillDetail({ link, skill, path, close }: { link: HostLink; skill: BotSkillRef; path?: string; close(): void }) {
  const file = useTextFile(link, { path: path ?? "" }, !!path, 0);
  const text = file.state === "ok" ? file.file.text : undefined;
  const header = text?.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const [copyLabel, setCopyLabel] = useState("复制全文");
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [close]);
  return (
    <section className="astro-detail" aria-label="技能详情">
      <div className="astro-detail-tools">
        <button autoFocus type="button" className="btn-ghost small" onClick={close}>← 返回</button>
        {text !== undefined && <button type="button" className="btn-ghost small" onClick={() => void copyText(text).then(() => setCopyLabel("已复制"), () => setCopyLabel("复制失败"))}>{copyLabel}</button>}
        {path && <button type="button" className="btn-ghost small" onClick={() => viewFile({ file: { path } }, null)}>打开原文 ↗</button>}
      </div>
      <div className="astro-detail-body">
        <strong>{skill.name}</strong> <span className="astro-pill">{sourceLabel(skill.source)}</span>
        {path && <code>{path}</code>}
        {header && <details><summary>技能配置</summary><pre>{header[1]}</pre></details>}
        {!path ? "当前技能目录中找不到该文件。" : file.state === "loading" ? "正在读取技能说明…" : file.state === "error" ? file.message :
          text ? <Markdown source={text.slice(header?.[0].length ?? 0)} /> : file.file.tooLarge ? "文件过大，请打开原文查看。" : "没有可显示的内容。"}
      </div>
    </section>
  );
}

const dormantKey = (botId: string) => `amo.bot.astrolabe.dormant.v1.${botId}`;
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function readDormant(botId: string): BotSkillRef[] {
  const raw = readStoredJson(dormantKey(botId));
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is BotSkillRef =>
    !!row && typeof row === "object"
    && typeof row.id === "string" && typeof row.name === "string"
    && (row.source === "global" || row.source === "project" || row.source === "plugin")
    && typeof row.label === "string",
  );
}

function writeDormant(botId: string, rows: BotSkillRef[]): void {
  writeStoredJson(dormantKey(botId), rows);
}

function gemColor(source: BotSkillRef["source"]): string {
  return source === "project" ? "var(--astro-gold)" : source === "plugin" ? "var(--astro-purple)" : "var(--astro-cyan)";
}

function gemHex(source: BotSkillRef["source"], light: boolean): string {
  if (source === "project") return light ? "#c67a0c" : "#f6c76e";
  if (source === "plugin") return light ? "#7c3aed" : "#c59bff";
  return light ? "#0d9488" : "#67f0dc";
}

function sourceLabel(source: BotSkillRef["source"]): string {
  return source === "project" ? "项目" : source === "plugin" ? "插件" : "全局";
}

function SourceGlyph({ source }: { source: BotSkillRef["source"] }) {
  if (source === "project") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 1.5L13.5 8L8 14.5L2.5 8Z" />
        <circle cx="8" cy="8" r="1.7" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (source === "plugin") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <path d="M8 1.8v3.2M8 11v3.2M1.8 8H5M11 8h3.2M3.6 3.6l2.2 2.2M10.2 10.2l2.2 2.2M12.4 3.6l-2.2 2.2M5.8 10.2l-2.2 2.2" />
        <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5C9.8 4.6 9.8 11.4 8 13.5M8 2.5C6.2 4.6 6.2 11.4 8 13.5M2.7 8h10.6" />
    </svg>
  );
}

function AstroLabelsSvg({ edition }: { edition: SkinBotAstrolabeStyle }) {
  if (edition === "constellation") {
    return (
      <svg className="astro-svg" viewBox="0 0 600 600" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        <text x="145" y="76" textAnchor="middle" fill="var(--astro-gold)" fontSize="10.5" letterSpacing="2" opacity="0.78">✦ 项目星群</text>
        <text x="455" y="76" textAnchor="middle" fill="var(--astro-purple)" fontSize="10.5" letterSpacing="2" opacity="0.78">✦ 插件星群</text>
        <text x="300" y="566" textAnchor="middle" fill="var(--astro-cyan)" fontSize="10.5" letterSpacing="2" opacity="0.78">✦ 全局星群</text>
      </svg>
    );
  }
  if (edition === "eclipse") {
    return (
      <svg className="astro-svg" viewBox="0 0 600 600" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        <text x="300" y="468" textAnchor="middle" fill="var(--primary)" fontSize="10" letterSpacing="1.5" opacity="0.72">内环 · 生效阳轨</text>
        <text x="300" y="576" textAnchor="middle" fill="var(--text-dim)" fontSize="10" letterSpacing="1.5" opacity="0.62">外环 · 休眠暗轨</text>
      </svg>
    );
  }
  return null;
}

// 表盘刻线与星核共用 600 × 600 设计坐标。
const orbitRadius = { eclipse: 144, prism: 158, outer: 228 };

/** Pre-render the fine inner & outer astrolabe dials onto offscreen canvases so each frame only does 2 fast GPU drawImage calls. */
function buildDialCaches(size: number, dpr: number, edition: SkinBotAstrolabeStyle, light: boolean) {
  const px = Math.max(2, Math.round(size * dpr));
  const half = size / 2;
  const scale = size / 600;

  const make = () => {
    const c = document.createElement("canvas");
    c.width = px;
    c.height = px;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.translate(half, half);
    return { c, g };
  };

  const inner = make();
  const outer = make();

  const lineSoft = light ? "rgba(42, 62, 120, 0.14)" : "rgba(164, 188, 255, 0.15)";
  const lineStrong = light ? "rgba(42, 62, 120, 0.28)" : "rgba(164, 188, 255, 0.30)";
  const primary = light ? "#3b5bdb" : "#82a4ff";
  const gold = light ? "#c67a0c" : "#f6c76e";
  const cyan = light ? "#0d9488" : "#67f0dc";
  const purple = light ? "#7c3aed" : "#c59bff";

  if (edition === "eclipse") {
    // Inner sun ring + directional markers
    const g1 = inner.g;
    const grad = g1.createLinearGradient(-150 * scale, -150 * scale, 150 * scale, 150 * scale);
    grad.addColorStop(0, gold);
    grad.addColorStop(0.5, primary);
    grad.addColorStop(1, cyan);
    g1.strokeStyle = grad;
    g1.globalAlpha = 0.56;
    g1.lineWidth = 1.3;
    g1.beginPath(); g1.arc(0, 0, orbitRadius.eclipse * scale, 0, Math.PI * 2); g1.stroke();

    g1.strokeStyle = lineSoft;
    g1.globalAlpha = 0.85;
    g1.lineWidth = 0.7;
    g1.setLineDash([3 * scale, 7 * scale]);
    g1.beginPath(); g1.arc(0, 0, 136 * scale, 0, Math.PI * 2); g1.stroke();
    g1.setLineDash([]);

    // Top gold & bottom cyan pointer triangles
    g1.fillStyle = gold; g1.globalAlpha = 0.85;
    g1.beginPath();
    g1.moveTo(0, -151 * scale); g1.lineTo(3.6 * scale, -143 * scale); g1.lineTo(-3.6 * scale, -143 * scale);
    g1.closePath(); g1.fill();
    g1.fillStyle = cyan; g1.globalAlpha = 0.75;
    g1.beginPath();
    g1.moveTo(0, 151 * scale); g1.lineTo(3.6 * scale, 143 * scale); g1.lineTo(-3.6 * scale, 143 * scale);
    g1.closePath(); g1.fill();

    // Outer moon eclipse ring + 60 fine ticks
    const g2 = outer.g;
    g2.strokeStyle = lineStrong;
    g2.globalAlpha = 0.7;
    g2.lineWidth = 1;
    g2.setLineDash([3 * scale, 8 * scale]);
    g2.beginPath(); g2.arc(0, 0, orbitRadius.outer * scale, 0, Math.PI * 2); g2.stroke();
    g2.setLineDash([]);

    g2.strokeStyle = lineSoft;
    g2.globalAlpha = 0.9;
    g2.lineWidth = 0.75;
    g2.beginPath(); g2.arc(0, 0, 250 * scale, 0, Math.PI * 2); g2.stroke();

    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      const maj = i % 5 === 0;
      const r1 = 250 * scale;
      const r2 = (maj ? 260 : 255) * scale;
      g2.strokeStyle = lineStrong;
      g2.globalAlpha = maj ? 0.56 : 0.28;
      g2.lineWidth = maj ? 1.1 : 0.65;
      g2.beginPath();
      g2.moveTo(Math.cos(a) * r1, Math.sin(a) * r1);
      g2.lineTo(Math.cos(a) * r2, Math.sin(a) * r2);
      g2.stroke();
    }
  } else if (edition === "prism") {
    const g1 = inner.g;
    const grad = g1.createLinearGradient(-160 * scale, -160 * scale, 160 * scale, 160 * scale);
    grad.addColorStop(0, primary);
    grad.addColorStop(0.5, lineStrong);
    grad.addColorStop(1, purple);
    g1.strokeStyle = grad;
    g1.globalAlpha = 0.55;
    g1.lineWidth = 1.2;
    g1.beginPath(); g1.arc(0, 0, orbitRadius.prism * scale, 0, Math.PI * 2); g1.stroke();

    g1.strokeStyle = lineSoft;
    g1.globalAlpha = 0.8;
    g1.lineWidth = 0.65;
    g1.beginPath(); g1.arc(0, 0, 151 * scale, 0, Math.PI * 2); g1.stroke();

    const g2 = outer.g;
    g2.strokeStyle = lineSoft;
    g2.globalAlpha = 0.9;
    g2.lineWidth = 0.95;
    g2.setLineDash([2 * scale, 10 * scale]);
    g2.beginPath(); g2.arc(0, 0, orbitRadius.outer * scale, 0, Math.PI * 2); g2.stroke();
    g2.setLineDash([]);

    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const maj = i % 6 === 0;
      const r1 = 240 * scale;
      const r2 = (maj ? 249 : 244.5) * scale;
      g2.strokeStyle = lineStrong;
      g2.globalAlpha = maj ? 0.55 : 0.26;
      g2.lineWidth = maj ? 1.1 : 0.6;
      g2.beginPath();
      g2.moveTo(Math.cos(a) * r1, Math.sin(a) * r1);
      g2.lineTo(Math.cos(a) * r2, Math.sin(a) * r2);
      g2.stroke();
    }
  }

  return { inner: inner.c, outer: outer.c, size };
}

const DUST_TINTS = ["#dbeafe", "#fef3c7", "#e9d5ff", "#ccfbf1", "#ffffff"];

export function BotAstrolabe({ link, bot, onSaved, onBusy, onAutoSaveStatus, edition }: AstrolabeProps) {
  const [paused, setPaused] = useState(false);

  // Keep latest confirmed server baseline for optimistic locking (expectedSkills).
  const [serverBot, setServerBot] = useState<StudioBot>(bot);
  const serverBotRef = useRef(bot);
  useEffect(() => {
    if (bot.id !== serverBotRef.current.id) {
      serverBotRef.current = bot;
      setServerBot(bot);
    }
  }, [bot]);

  const [activeSkills, setActiveSkills] = useState<BotSkillRef[]>(() => bot.skills ?? []);
  const [dormantSkills, setDormantSkills] = useState<BotSkillRef[]>(() => {
    const activeIds = new Set((bot.skills ?? []).map((s) => s.id));
    return readDormant(bot.id).filter((s) => !activeIds.has(s.id));
  });
  const [catalog, setCatalog] = useState<BotSkillCatalog>();
  const [shared, setShared] = useState<BotSkillRef[]>([]);
  const [catalogError, setCatalogError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [retryCount, setRetryCount] = useState(0);

  const [chosenTab, setRightTab] = useState<RightTab | undefined>(() => activeSkills.length ? "mounted" : undefined);
  const [mountedQuery, setMountedQuery] = useState("");
  const [detail, setDetail] = useState<BotSkillRef | null>(null);
  const closeDetail = useCallback(() => setDetail(null), []);
  function skillName(skill: BotSkillRef, star = false, dormant = false) {
    return <button type="button" className={star ? "astro-star-label" : "astro-name"} aria-label={`查看技能 ${skill.name}`} onClick={() => setDetail(skill)}>{dormant && "☾ "}{skill.name}</button>;
  }
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [hideUnavailable, setHideUnavailable] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(() => (bot.skills ?? [])[0]?.id ?? null);
  const [justPoppedId, setJustPoppedId] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragPayload | null>(null);
  const [skyDropOver, setSkyDropOver] = useState(false);
  const [vaultDropOver, setVaultDropOver] = useState(false);

  // Sync dormant skills to localStorage whenever changed
  useEffect(() => {
    writeDormant(bot.id, dormantSkills);
  }, [bot.id, dormantSkills]);

  // Load skill catalog & shared skills
  useEffect(() => {
    let alive = true;
    setCatalogError("");
    void Promise.all([
      call(link, "POST /api/bot-skills/catalog", {}, { profileId: serverBot.profileId, workspaceId: serverBot.workspaceId }),
      call(link, "GET /api/bot-skills/shared"),
    ]).then(([avail, common]) => {
      if (!alive) return;
      setCatalog(avail);
      setShared(common);
      const commonIds = new Set(common.map((s) => s.id));
      setDormantSkills((prev) => prev.filter((s) => !commonIds.has(s.id)));
    }, (err) => {
      if (alive) setCatalogError(message(err));
    });
    return () => { alive = false; };
  }, [link, serverBot.profileId, serverBot.workspaceId, retryCount]);

  // Serialized auto-save queue for activeSkills -> PUT /api/bots/:id
  const saveChain = useRef(Promise.resolve());
  const pendingCount = useRef(0);
  const notifyStatus = useCallback((state: "idle" | "saving" | "saved" | "error", text: string) => {
    onAutoSaveStatus?.({ state, text });
  }, [onAutoSaveStatus]);

  const persistActiveSkills = useCallback((nextSkills: BotSkillRef[], label: string) => {
    pendingCount.current += 1;
    onBusy?.(true);
    setSaveError("");
    notifyStatus("saving", "自动保存中…");
    saveChain.current = saveChain.current.then(async () => {
      const base = serverBotRef.current;
      try {
        const updated = await call(link, "PUT /api/bots/:id", { id: base.id }, {
          changes: { skills: nextSkills },
          expectedFiles: {},
          expectedSkills: { profileId: base.profileId, workspaceId: base.workspaceId, skills: base.skills ?? [] },
        });
        serverBotRef.current = updated;
        setServerBot(updated);
        onSaved(updated);
        notifyStatus("saved", label);
      } catch (err) {
        const msg = message(err);
        setSaveError(msg);
        notifyStatus("error", "保存失败");
      } finally {
        pendingCount.current -= 1;
        if (pendingCount.current === 0) onBusy?.(false);
      }
    });
  }, [link, onBusy, onSaved, notifyStatus]);

  const knownMap = useMemo(() => new Map((catalog?.skills ?? []).map((s) => [s.id, s])), [catalog]);
  const sharedIds = useMemo(() => new Set(shared.map((s) => s.id)), [shared]);

  // Combined mounted stars on Astrolabe
  const mountedStars = useMemo(() => {
    const out: Array<{ skill: BotSkillRef; state: "active" | "dormant"; choice?: BotSkillChoice }> = [];
    const seen = new Set<string>();
    for (const s of activeSkills) {
      if (sharedIds.has(s.id) || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ skill: s, state: "active", choice: knownMap.get(s.id) });
    }
    for (const s of dormantSkills) {
      if (sharedIds.has(s.id) || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ skill: s, state: "dormant", choice: knownMap.get(s.id) });
    }
    return out;
  }, [activeSkills, dormantSkills, sharedIds, knownMap]);

  const mountedIds = useMemo(() => new Set(mountedStars.map((x) => x.skill.id)), [mountedStars]);

  // Unmounted skills in the 120+ Vault
  const vaultSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (catalog?.skills ?? []).filter((s) => !sharedIds.has(s.id) && !mountedIds.has(s.id));
    return list
      .filter((s) => sourceFilter === "all" || s.source === sourceFilter)
      .filter((s) => !hideUnavailable || !s.unavailable)
      .filter((s) => !q || `${s.name} ${s.label} ${s.description}`.toLowerCase().includes(q))
      .sort((a, b) => Number(!!a.unavailable) - Number(!!b.unavailable));
  }, [catalog, sharedIds, mountedIds, sourceFilter, hideUnavailable, query]);

  const unmountedTotal = useMemo(
    () => (catalog?.skills ?? []).filter((s) => !sharedIds.has(s.id) && !mountedIds.has(s.id)).length,
    [catalog, sharedIds, mountedIds],
  );

  // 首次挂载最后一项后，避免继续展示一个空星库。手动切换过的页签始终保留。
  const rightTab = chosenTab ?? (catalog && !unmountedTotal && mountedStars.length ? "mounted" : "vault");
  const mountedSearch = mountedQuery.trim().toLowerCase();
  const visibleStars = mountedSearch ? mountedStars.filter(({ skill, choice }) =>
    [skill.name, skill.label, choice?.description, sourceLabel(skill.source)].join(" ").toLowerCase().includes(mountedSearch)) : mountedStars;

  // Ripples ref shared with Canvas animation loop
  const ripplesRef = useRef<Array<{ x: number; y: number; r: number; alpha: number; color: string }>>([]);
  const currentPosRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const skyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const starNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const triggerRippleAt = useCallback((id: string, color: string) => {
    const pos = currentPosRef.current.get(id);
    if (pos) {
      ripplesRef.current.push({ x: pos.x, y: pos.y, r: 9, alpha: 0.92, color });
    } else if (skyRef.current) {
      const rect = skyRef.current.getBoundingClientRect();
      ripplesRef.current.push({ x: rect.width / 2, y: rect.height / 2, r: 16, alpha: 0.88, color });
    }
  }, []);

  const toRef = useCallback((s: BotSkillRef): BotSkillRef => {
    const known = knownMap.get(s.id);
    return { id: s.id, name: known?.name ?? s.name, source: known?.source ?? s.source, label: known?.label ?? s.label };
  }, [knownMap]);

  const isLightMode = () => document.documentElement.dataset.theme === "light"
    || (!document.documentElement.dataset.theme && window.matchMedia?.("(prefers-color-scheme: light)").matches);

  const mountSkill = useCallback((raw: BotSkillRef, mode: "active" | "dormant") => {
    const ref = toRef(raw);
    const choice = knownMap.get(ref.id);
    if (sharedIds.has(ref.id)) return;
    if (mode === "active") {
      if (choice?.unavailable) return;
      if (activeSkills.some((s) => s.id === ref.id)) return;
      if (activeSkills.length >= BOT_SKILL_LIMIT) {
        setSaveError(`最多同时生效 ${BOT_SKILL_LIMIT} 项专属技能，可先将暂不用的技能切为休眠。`);
        return;
      }
      const nextActive = [...activeSkills, ref];
      setActiveSkills(nextActive);
      setDormantSkills((prev) => prev.filter((s) => s.id !== ref.id));
      setSelectedId(ref.id);
      setJustPoppedId(ref.id);
      setTimeout(() => setJustPoppedId((cur) => cur === ref.id ? null : cur), 560);
      triggerRippleAt(ref.id, gemHex(ref.source, isLightMode()));
      persistActiveSkills(nextActive, "已挂载生效");
    } else {
      if (dormantSkills.some((s) => s.id === ref.id)) return;
      setDormantSkills((prev) => [...prev.filter((s) => s.id !== ref.id), ref]);
      if (activeSkills.some((s) => s.id === ref.id)) {
        const nextActive = activeSkills.filter((s) => s.id !== ref.id);
        setActiveSkills(nextActive);
        persistActiveSkills(nextActive, "已切为休眠");
      } else {
        notifyStatus("saved", "已预挂休眠");
      }
      setSelectedId(ref.id);
      triggerRippleAt(ref.id, "#94a3b8");
    }
  }, [activeSkills, dormantSkills, knownMap, notifyStatus, persistActiveSkills, sharedIds, toRef, triggerRippleAt]);

  const toggleSleep = useCallback((id: string) => {
    const activeHit = activeSkills.find((s) => s.id === id);
    if (activeHit) {
      const nextActive = activeSkills.filter((s) => s.id !== id);
      setActiveSkills(nextActive);
      setDormantSkills((prev) => [...prev.filter((s) => s.id !== id), activeHit]);
      setSelectedId(id);
      triggerRippleAt(id, "#94a3b8");
      persistActiveSkills(nextActive, "已切为休眠");
      return;
    }
    const dormantHit = dormantSkills.find((s) => s.id === id);
    if (dormantHit) {
      const choice = knownMap.get(id);
      if (!choice || choice.unavailable) {
        setSaveError(choice?.unavailable || "该技能在当前渠道或项目不可用，无法唤醒生效。");
        return;
      }
      if (activeSkills.length >= BOT_SKILL_LIMIT) {
        setSaveError(`最多同时生效 ${BOT_SKILL_LIMIT} 项专属技能，请先休眠其他技能。`);
        return;
      }
      const nextActive = [...activeSkills, toRef(dormantHit)];
      setActiveSkills(nextActive);
      setDormantSkills((prev) => prev.filter((s) => s.id !== id));
      setSelectedId(id);
      setJustPoppedId(id);
      setTimeout(() => setJustPoppedId((cur) => cur === id ? null : cur), 560);
      triggerRippleAt(id, gemHex(dormantHit.source, isLightMode()));
      persistActiveSkills(nextActive, "已唤醒生效");
    }
  }, [activeSkills, dormantSkills, knownMap, persistActiveSkills, toRef, triggerRippleAt]);

  const unmountSkill = useCallback((id: string) => {
    triggerRippleAt(id, "#fb7185");
    const wasActive = activeSkills.some((s) => s.id === id);
    setDormantSkills((prev) => prev.filter((s) => s.id !== id));
    if (wasActive) {
      const nextActive = activeSkills.filter((s) => s.id !== id);
      setActiveSkills(nextActive);
      persistActiveSkills(nextActive, "已彻底卸下");
    } else {
      notifyStatus("saved", "已彻底卸下");
    }
    setSelectedId((cur) => cur === id ? null : cur);
  }, [activeSkills, notifyStatus, persistActiveSkills, triggerRippleAt]);

  const wakeAll = useCallback(() => {
    const candidates = dormantSkills.filter((s) => {
      const c = knownMap.get(s.id);
      return !!c && !c.unavailable;
    });
    const room = Math.max(0, BOT_SKILL_LIMIT - activeSkills.length);
    const toWake = candidates.slice(0, room).map(toRef);
    if (!toWake.length) return;
    const wakeIds = new Set(toWake.map((s) => s.id));
    const nextActive = [...activeSkills, ...toWake];
    setActiveSkills(nextActive);
    setDormantSkills((prev) => prev.filter((s) => !wakeIds.has(s.id)));
    persistActiveSkills(nextActive, "已全部激活");
  }, [activeSkills, dormantSkills, knownMap, persistActiveSkills, toRef]);

  const sleepAll = useCallback(() => {
    if (!activeSkills.length) return;
    const merged = [...dormantSkills];
    const existing = new Set(merged.map((s) => s.id));
    for (const s of activeSkills) {
      if (!existing.has(s.id)) merged.push(s);
    }
    setDormantSkills(merged);
    setActiveSkills([]);
    persistActiveSkills([], "已全部休眠");
  }, [activeSkills, dormantSkills, persistActiveSkills]);

  // ==================== HIGH-FPS CONTINUOUS CANVAS ENGINE ====================
  const stateRef = useRef({ mountedStars, edition, selectedId });
  const redrawRef = useRef<(() => void) | null>(null);
  const syncMotionRef = useRef<((paused: boolean) => void) | null>(null);
  stateRef.current = { mountedStars, edition, selectedId };

  // 暂停时冻结当前相位。换皮肤或更新技能只重绘当前帧，不重置角度。
  useEffect(() => {
    const sky = skyRef.current;
    const canvas = canvasRef.current;
    if (!sky || !canvas) return;
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    // Deterministic seeded starfield so even across reloads stars stay serene and consistent
    const dust = Array.from({ length: 92 }, (_, i) => {
      const h1 = Math.sin(i * 127.1 + 311.7) * 43758.5453;
      const h2 = Math.sin(i * 269.5 + 183.3) * 43758.5453;
      const h3 = Math.sin(i * 419.2 + 74.7) * 43758.5453;
      return {
        x: h1 - Math.floor(h1),
        y: h2 - Math.floor(h2),
        r: i < 12 ? 1.45 + (h3 - Math.floor(h3)) * 0.75 : 0.5 + (h3 - Math.floor(h3)) * 0.9,
        sparkle: i < 6,
        tint: DUST_TINTS[i % DUST_TINTS.length]!,
        a: 0.16 + ((i * 37) % 100) / 180,
        sp: 0.0014 + ((i * 19) % 100) * 0.000045,
        ph: (i * 1.61803) % (Math.PI * 2),
      };
    });

    const sizeRef = { w: Math.max(1, Math.round(sky.clientWidth)), h: Math.max(1, Math.round(sky.clientHeight)) };
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      sizeRef.w = Math.max(1, Math.round(box.width));
      sizeRef.h = Math.max(1, Math.round(box.height));
      redrawRef.current?.();
    });
    ro.observe(sky);

    let dialCache: { key: string; inner: HTMLCanvasElement; outer: HTMLCanvasElement; size: number } | null = null;
    const smoothPos = new Map<string, { x: number; y: number; dx: number; dy: number }>();
    // 休眠和唤醒会改变生效列表的顺序。琉璃和自由星座按挂载顺序保留原来的槽位。
    const slots = new Map<string, typeof mountedStars[number]>();
    let lastStars: typeof mountedStars | undefined;
    let lastLayout = "";
    const lastTransform = new Map<string, string>();
    const lightQuery = window.matchMedia?.("(prefers-color-scheme: light)");
    const TAU = Math.PI * 2;
    let lastNow = performance.now();
    let raf = 0;

    const drawFrame = (now: number, advance: boolean) => {
      const dt = advance ? Math.min(50, Math.max(0, now - lastNow)) : 0;
      lastNow = now;
      // 墙钟相位：同一时刻任何窗口、刷新前后算出的角度都一样。
      const wallMs = reducedMotion.matches ? 0 : performance.timeOrigin + now;

      const { mountedStars: stars, edition: ed, selectedId: selId } = stateRef.current;

      const w = sizeRef.w;
      const h = sizeRef.h;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.round(w * dpr);
      const ch = Math.round(h * dpr);
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2;
      const cy = h / 2;
      const theme = document.documentElement.dataset.theme;
      const light = theme === "light" || (!theme && !!lightQuery?.matches);

      // 1. Pre-rendered Astrolabe Dials rotated with continuous wall-clock angles (zero vector redraw cost!)
      const dialSize = Math.min(w, h);
      const periods = ed === "constellation" ? null : orbitPeriods[ed];
      const cwAngle = periods ? phase(wallMs, periods.inner) : 0;
      const ccwAngle = periods ? -phase(wallMs, periods.outer) : 0;
      const cacheKey = `${dialSize}|${dpr}|${ed}|${light ? "L" : "D"}`;
      if (ed !== "constellation") {
        if (!dialCache || dialCache.key !== cacheKey) {
          const built = buildDialCaches(dialSize, dpr, ed, light);
          dialCache = { key: cacheKey, ...built };
        }
        const half = dialCache.size / 2;

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(ccwAngle);
        ctx.drawImage(dialCache.outer, -half, -half, dialCache.size, dialCache.size);
        ctx.restore();

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(cwAngle);
        ctx.drawImage(dialCache.inner, -half, -half, dialCache.size, dialCache.size);
        ctx.restore();
      } else {
        // 自由星座：三个星群外圈虚线环交替顺逆时针转。
        const rr = Math.min(w, h) * 0.165;
        const rings: Array<[number, number, string, number]> = [
          [w * 0.25, h * 0.32, light ? "#c67a0c" : "#f6c76e", 1],
          [w * 0.75, h * 0.32, light ? "#7c3aed" : "#c59bff", -1],
          [w * 0.50, h * 0.74, light ? "#0d9488" : "#67f0dc", 1],
        ];
        ctx.save();
        ctx.lineWidth = 0.8;
        ctx.setLineDash([2, 8]);
        for (const [x, y, color, dir] of rings) {
          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.3;
          ctx.lineDashOffset = -dir * ((wallMs / 90000) % 1) * TAU * rr;
          ctx.beginPath(); ctx.arc(x, y, rr, 0, TAU); ctx.stroke();
        }
        ctx.restore();
      }

      // 星核外圈虚线环（48s 一圈），原来是 CSS 动画，刷新会从 0° 重来。
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(((wallMs / 48000) % 1) * TAU);
      ctx.strokeStyle = light ? "rgba(59, 91, 219, 0.34)" : "rgba(130, 164, 255, 0.36)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(0, 0, Math.min(64, dialSize * 0.17), 0, TAU); ctx.stroke();
      ctx.restore();

      // 2. Twinkling starfield (fast fillRect/arc without shadowBlur)
      for (const p of dust) {
        const tw = !reducedMotion.matches ? 0.35 + 0.65 * Math.sin(wallMs * p.sp + p.ph) : 0.68;
        const px = p.x * w;
        const py = p.y * h;
        ctx.globalAlpha = light ? p.a * tw * 0.35 : p.a * tw;
        ctx.fillStyle = light ? "#3b5bdb" : p.tint;
        ctx.beginPath();
        ctx.arc(px, py, p.r, 0, Math.PI * 2);
        ctx.fill();
        if (p.sparkle && tw > 0.72) {
          const s = p.r * 3.2;
          ctx.strokeStyle = light ? "rgba(59,91,219,0.42)" : p.tint;
          ctx.lineWidth = 0.7;
          ctx.beginPath();
          ctx.moveTo(px - s, py); ctx.lineTo(px + s, py);
          ctx.moveTo(px, py - s); ctx.lineTo(px, py + s);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // 3. 刻度、连线和星核共用同一角度。只对换轨、增减技能和缩放带来的位移做缓动。
      const layout = `${ed}|${w}|${h}`;
      const rearrange = lastStars !== stars || lastLayout !== layout;
      if (lastStars !== stars) {
        const ids = new Set(stars.map(s => s.skill.id));
        for (const id of slots.keys()) if (!ids.has(id)) slots.delete(id);
        for (const star of stars) slots.set(star.skill.id, star);
        lastStars = stars;
      }
      lastLayout = layout;
      const targets = new Map<string, { x: number; y: number; state: "active" | "dormant"; skill: BotSkillRef }>();
      if (ed === "constellation") {
        const groups: Record<BotSkillRef["source"], typeof stars> = { project: [], plugin: [], global: [] };
        for (const e of slots.values()) groups[e.skill.source].push(e);
        const floatAngle = phase(wallMs, floatPeriod);
        const centers = {
          project: { x: w * 0.25, y: h * 0.32 },
          plugin: { x: w * 0.75, y: h * 0.32 },
          global: { x: w * 0.50, y: h * 0.74 },
        };
        (Object.keys(groups) as Array<BotSkillRef["source"]>).forEach((src) => {
          const list = groups[src];
          const c = centers[src];
          list.forEach((e, i) => {
            const ang = (i / Math.max(1, list.length)) * Math.PI * 2 - 0.6;
            const rad = list.length === 1 ? 0 : Math.min(w, h) * 0.115;
            const bob = !reducedMotion.matches ? Math.sin(floatAngle + i * 1.7) * 3.5 : 0;
            targets.set(e.skill.id, { x: c.x + Math.cos(ang) * rad, y: c.y + Math.sin(ang) * rad + bob, state: e.state, skill: e.skill });
          });
        });
      } else {
        const orbit = (list: typeof stars, radius: number, angle: number) => {
          const r = radius * dialSize / 600;
          list.forEach((e, i) => {
            const a = i / list.length * TAU + angle;
            targets.set(e.skill.id, { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, state: e.state, skill: e.skill });
          });
        };
        const ordered = [...slots.values()];
        if (ed === "eclipse") {
          orbit(ordered.filter(e => e.state === "active"), orbitRadius.eclipse, cwAngle - Math.PI / 2);
          orbit(ordered.filter(e => e.state === "dormant"), orbitRadius.outer, ccwAngle - Math.PI / 4);
        } else {
          orbit(ordered.slice(0, 8), orbitRadius.prism, cwAngle - Math.PI / 2);
          // 外轨起点错开半格，减少动态效果时第九颗星的标签不会压住第一颗星。
          orbit(ordered.slice(8), orbitRadius.outer, ccwAngle - Math.PI / 2 + Math.PI / 8);
        }
      }

      // 原型每 16ms 消去剩余位移的 14%。保留亚像素，慢速公转和小幅浮动都不会被取整截断。
      const remaining = advance ? Math.pow(0.86, dt / 16) : 0;
      const nextPos = new Map<string, { x: number; y: number; state: "active" | "dormant"; skill: BotSkillRef; color: string }>();
      targets.forEach((t, id) => {
        const prev = smoothPos.get(id);
        const dx = prev ? (rearrange ? prev.x - t.x : prev.dx) * remaining : 0;
        const dy = prev ? (rearrange ? prev.y - t.y : prev.dy) * remaining : 0;
        const nx = t.x + dx;
        const ny = t.y + dy;
        smoothPos.set(id, { x: nx, y: ny, dx, dy });
        nextPos.set(id, { x: nx, y: ny, state: t.state, skill: t.skill, color: gemHex(t.skill.source, light) });
      });
      for (const k of [...smoothPos.keys()]) {
        if (!targets.has(k)) { smoothPos.delete(k); lastTransform.delete(k); }
      }
      currentPosRef.current = smoothPos;

      const pts = [...nextPos.values()];
      const activePts = pts.filter((p) => p.state === "active");

      // 4. Constellation silk threads between active stars
      if (activePts.length >= 2) {
        for (let i = 0; i < activePts.length; i++) {
          const a = activePts[i]!;
          const b = activePts[(i + 1) % activePts.length]!;
          if (ed === "constellation" && a.skill.source !== b.skill.source) continue;
          ctx.strokeStyle = ed === "constellation" ? a.color : (light ? "rgba(59, 91, 219, 0.22)" : "rgba(164, 188, 255, 0.22)");
          ctx.globalAlpha = ed === "constellation" ? 0.36 : 0.72;
          ctx.lineWidth = ed === "constellation" ? 1.25 : 0.9;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      // 5. Luminous beams + comet-tail photons (zero shadowBlur, zero per-frame gradient allocation!)
      pts.forEach((p, idx) => {
        if (p.state === "dormant") {
          ctx.save();
          ctx.setLineDash([3, 6]);
          ctx.strokeStyle = light ? "rgba(100,115,148,0.28)" : "rgba(148,163,198,0.20)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
          ctx.restore();
          return;
        }
        const sel = selId === p.skill.id;
        ctx.strokeStyle = p.color;
        ctx.globalAlpha = sel ? 0.22 : 0.11;
        ctx.lineWidth = sel ? 6 : 4;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();

        ctx.globalAlpha = sel ? 0.88 : 0.56;
        ctx.lineWidth = sel ? 1.6 : 1.05;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();

        if (advance) {
          const t = ((wallMs * 0.00048 + idx * 0.19) % 1);
          const tTail = Math.max(0, t - 0.13);
          const px = cx + (p.x - cx) * t;
          const py = cy + (p.y - cy) * t;
          const tx = cx + (p.x - cx) * tTail;
          const ty = cy + (p.y - cy) * tTail;

          ctx.strokeStyle = p.color;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 2.2;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(px, py);
          ctx.stroke();

          // Soft halo disc + crisp bright core (20x faster than shadowBlur)
          ctx.fillStyle = p.color;
          ctx.globalAlpha = 0.28;
          ctx.beginPath();
          ctx.arc(px, py, 6, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = light ? p.color : "#ffffff";
          ctx.globalAlpha = 0.96;
          ctx.beginPath();
          ctx.arc(px, py, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      });

      // 6. Shockwave ripples
      const rps = ripplesRef.current;
      if (!advance) rps.length = 0;
      const step = dt / 16.67;
      for (let i = rps.length - 1; i >= 0; i--) {
        const rp = rps[i]!;
        rp.r += 2.6 * step;
        rp.alpha *= Math.pow(0.91, step);
        ctx.strokeStyle = rp.color;
        ctx.globalAlpha = rp.alpha;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        if (rp.alpha < 0.03) rps.splice(i, 1);
      }

      // 7. Pure GPU transform positioning for star nodes (0 layout / 0 paint!)
      starNodesRef.current.forEach((node, id) => {
        const p = nextPos.get(id);
        if (!p) return;
        const tf = `translate3d(${p.x.toFixed(2)}px, ${p.y.toFixed(2)}px, 0)`;
        if (lastTransform.get(id) !== tf) {
          lastTransform.set(id, tf);
          node.style.transform = tf;
        }
      });
    };

    const tick = (now: number) => {
      drawFrame(now, true);
      raf = requestAnimationFrame(tick);
    };
    let frozen: number | undefined;
    const redraw = () => drawFrame(frozen ?? lastNow, false);
    const syncMotion = () => {
      cancelAnimationFrame(raf);
      redrawRef.current = reducedMotion.matches || frozen !== undefined ? redraw : null;
      if (redrawRef.current) redraw();
      else raf = requestAnimationFrame(tick);
    };
    syncMotionRef.current = stop => {
      frozen = stop ? lastNow : undefined;
      syncMotion();
    };
    reducedMotion.addEventListener("change", syncMotion);
    return () => {
      cancelAnimationFrame(raf);
      reducedMotion.removeEventListener("change", syncMotion);
      redrawRef.current = null;
      syncMotionRef.current = null;
      ro.disconnect();
    };
  }, []);
  useEffect(() => { syncMotionRef.current?.(paused); }, [paused]);

  // 减少动态效果时不跑循环，技能或皮肤变化时手动重画一帧。
  useEffect(() => { redrawRef.current?.(); }, [mountedStars, edition, selectedId]);
  const inspected = useMemo(() => {
    if (!selectedId) return null;
    const hit = mountedStars.find((x) => x.skill.id === selectedId);
    if (hit) return { skill: hit.skill, state: hit.state as "active" | "dormant", choice: hit.choice };
    const choice = knownMap.get(selectedId);
    if (choice) return { skill: choice, state: "vault" as const, choice };
    return null;
  }, [selectedId, mountedStars, knownMap]);

  const activeCount = mountedStars.filter((x) => x.state === "active").length;
  const dormantCount = mountedStars.filter((x) => x.state === "dormant").length;

  return (
    <div className="astro-main">
      {/* LEFT: ANIMATED ASTROLABE */}
      <div
        className={`astro-sky${skyDropOver ? " drop-ready" : ""}`}
        data-testid="bot-astrolabe-sky"
        onDragOver={(e) => {
          if (drag?.from === "vault") {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setSkyDropOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setSkyDropOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setSkyDropOver(false);
          if (drag?.from === "vault") mountSkill(drag.skill, "active");
          setDrag(null);
        }}
      >
        <canvas ref={canvasRef} className="astro-canvas" />
        <AstroLabelsSvg edition={edition} />

        <div className="astro-sky-top">
          <div className="astro-legend">
            <span><i style={{ background: "var(--astro-gold)" }} />项目</span>
            <span><i style={{ background: "var(--astro-purple)" }} />插件</span>
            <span><i style={{ background: "var(--astro-cyan)" }} />全局</span>
            <span>· 发光=生效 · 蚀月=休眠</span>
          </div>
          <div className="astro-power-btns">
            <button className="btn-ghost small astro-motion" type="button" aria-pressed={paused} onClick={() => setPaused(!paused)}>{paused ? "继续旋转" : "暂停旋转"}</button>
            {shared.length > 0 && <span className="astro-pill" title={shared.map((s) => s.name).join("、")}>共有光环 {shared.length}</span>}
            {dormantCount > 0 && <button type="button" className="btn-ghost small" onClick={wakeAll}>全激活</button>}
            {activeCount > 0 && <button type="button" className="btn-ghost small" onClick={sleepAll}>全休眠</button>}
          </div>
        </div>

        <div className="astro-drop-callout">✦ 松手将技能点亮并挂载到星盘</div>

        <div className="astro-core">
          <BotAvatar botId={serverBot.id} name={serverBot.name} avatar={serverBot.avatar} size={36} />
          <span className="astro-core-active">{activeCount} 生效</span>
          <span className="astro-core-dormant">{dormantCount} 休眠</span>
        </div>

        <div className="astro-star-layer" ref={skyRef}>
          {mountedStars.map(({ skill, state }) => {
            const dorm = state === "dormant";
            return (
              <div
                key={skill.id}
                onMouseEnter={() => setSelectedId(skill.id)}
                onFocus={() => setSelectedId(skill.id)}
                ref={(node) => {
                  if (node) {
                    starNodesRef.current.set(skill.id, node);
                    if (!node.style.transform) {
                      const p = currentPosRef.current.get(skill.id);
                      const sky = skyRef.current;
                      const x = p ? p.x : (sky ? sky.clientWidth / 2 : 300);
                      const y = p ? p.y : (sky ? sky.clientHeight / 2 : 260);
                      node.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
                    }
                  } else {
                    starNodesRef.current.delete(skill.id);
                  }
                }}
                className={`astro-star${dorm ? " is-dormant" : ""}${selectedId === skill.id ? " is-selected" : ""}${justPoppedId === skill.id ? " is-pop" : ""}`}
                style={{ ["--gem" as string]: gemColor(skill.source) }}
                data-testid={`astrolabe-star-${skill.id}`}
                data-state={state}
                draggable
                onDragStart={(e) => {
                  setDrag({ skill, from: "sky" });
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-amo-astrolabe-star", skill.id);
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setVaultDropOver(false);
                }}
              >
                <button type="button" className="astro-gem" aria-label={`${dorm ? "唤醒" : "休眠"} ${skill.name}`} onClick={() => toggleSleep(skill.id)}>
                  <SourceGlyph source={skill.source} />
                  {dorm && <i className="astro-dormant-badge" aria-hidden="true">☾</i>}
                </button>
                {skillName(skill, true, dorm)}
              </div>
            );
          })}
        </div>

        <div className="astro-inspector">
          {inspected ? (
            <>
              <div className="astro-insp-left">
                <div className={`astro-insp-gem${inspected.state === "dormant" ? " is-dormant" : ""}`} style={{ ["--gem" as string]: gemColor(inspected.skill.source) }}>
                  <SourceGlyph source={inspected.skill.source} />
                </div>
                <div className="astro-insp-info">
                  <b>
                    {skillName(inspected.skill)}
                    <span className={`astro-pill ${inspected.skill.source === "project" ? "gold" : inspected.skill.source === "plugin" ? "purple" : "cyan"}`}>{sourceLabel(inspected.skill.source)}</span>
                    {inspected.state === "active" && <span className="astro-pill cyan">● 生效中</span>}
                    {inspected.state === "dormant" && <span className="astro-pill dormant">☾ 已挂载 · 休眠不生效</span>}
                    {inspected.state === "vault" && <span className="astro-pill">未挂载</span>}
                  </b>
                  <p>{inspected.choice?.description || inspected.skill.label}</p>
                </div>
              </div>
              <div className="astro-insp-acts">
                {inspected.state === "active" && (
                  <>
                    <button type="button" className="btn-ghost small" onClick={() => toggleSleep(inspected.skill.id)}>☾ 暂时休眠</button>
                    <button type="button" className="btn-ghost small soft-danger" onClick={() => unmountSkill(inspected.skill.id)}>彻底卸下</button>
                  </>
                )}
                {inspected.state === "dormant" && (
                  <>
                    <button type="button" className="btn-primary small" onClick={() => toggleSleep(inspected.skill.id)}>✦ 点亮生效</button>
                    <button type="button" className="btn-ghost small soft-danger" onClick={() => unmountSkill(inspected.skill.id)}>彻底卸下</button>
                  </>
                )}
                {inspected.state === "vault" && (
                  <>
                    <button type="button" className="btn-ghost small" disabled={!!inspected.choice?.unavailable} onClick={() => mountSkill(inspected.skill, "dormant")}>预挂休眠</button>
                    <button type="button" className="btn-primary small" disabled={!!inspected.choice?.unavailable} onClick={() => mountSkill(inspected.skill, "active")}>✦ 挂载生效</button>
                  </>
                )}
              </div>
            </>
          ) : (
            <div className="astro-insp-left">
              <div className="astro-insp-info">
                <b>星盘已就绪</b>
                <p>从星库拖入技能即可生效。单击星核切换生效或休眠，拖回星库即可卸下。</p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 技能星库与已挂载技能 */}
      <aside
        className={`astro-vault${vaultDropOver ? " unequip-ready" : ""}`}
        data-testid="bot-astrolabe-vault"
        onDragOver={(e) => {
          if (drag?.from === "sky") {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            setVaultDropOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setVaultDropOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setVaultDropOver(false);
          if (drag?.from === "sky") unmountSkill(drag.skill.id);
          setDrag(null);
        }}
      >
        <div className="astro-vault-tabs" role="tablist" aria-label="角色养成面板">
          <button type="button" aria-pressed={rightTab === "vault"} onClick={() => setRightTab("vault")}>
            技能星库 <span className="astro-pill">{unmountedTotal}</span>
          </button>
          <button type="button" aria-pressed={rightTab === "mounted"} onClick={() => setRightTab("mounted")}>
            已挂载 <span className="astro-pill">{mountedStars.length}</span>
          </button>
        </div>

        {(saveError || catalogError) && (
          <div role="alert" className="astro-alert">
            <span>{saveError || catalogError}</span>
            <button type="button" className="btn-ghost small" onClick={() => { setSaveError(""); setCatalogError(""); setRetryCount((n) => n + 1); }}>重试</button>
          </div>
        )}

        {rightTab === "vault" && (
          <>
            <div className="astro-vault-head">
              <div className="astro-vault-title">
                <span>未挂载技能星库</span>
                <span className="astro-pill">{vaultSkills.length} / {unmountedTotal}</span>
              </div>
              <input
                type="search"
                className="field"
                aria-label="筛选技能"
                placeholder="查找技能名称、来源或说明（可拖入星盘）…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="astro-filters">
                {([["all", "全部"], ["project", "项目"], ["plugin", "插件"], ["global", "全局"]] as const).map(([key, label]) => (
                  <button key={key} type="button" className="astro-fp" aria-pressed={sourceFilter === key} onClick={() => setSourceFilter(key)}>{label}</button>
                ))}
                <label className="astro-hide-toggle">
                  <input type="checkbox" checked={hideUnavailable} onChange={(e) => setHideUnavailable(e.target.checked)} /> 隐藏不可用
                </label>
              </div>
            </div>
            <div className="astro-vault-list">
              {!catalog && !catalogError && <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", margin: 0 }}>正在核对技能目录…</p>}
              {catalog?.note && <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", margin: 0 }}>{catalog.note}</p>}
              {vaultSkills.map((skill) => {
                const disabled = !!skill.unavailable;
                return (
                  <div
                    key={skill.id}
                    className={`astro-vcard${disabled ? " is-disabled" : ""}`}
                    style={{ ["--gem" as string]: gemColor(skill.source) }}
                    data-testid={`vault-skill-${skill.id}`}
                    draggable={!disabled}
                    onMouseEnter={() => setSelectedId(skill.id)}
                    onDragStart={(e) => {
                      if (disabled) { e.preventDefault(); return; }
                      setDrag({ skill, from: "vault" });
                      e.dataTransfer.effectAllowed = "copy";
                      e.dataTransfer.setData("application/x-amo-growth-skill", skill.id);
                    }}
                    onDragEnd={() => {
                      setDrag(null);
                      setSkyDropOver(false);
                    }}
                  >
                    <span className="astro-vico"><SourceGlyph source={skill.source} /></span>
                    <div className="astro-vinfo">
                      {skillName(skill)}
                      <small>{skill.unavailable || skill.description || skill.label}</small>
                    </div>
                    {disabled ? (
                      <span className="astro-pill">不可用</span>
                    ) : (
                      <div className="astro-vacts">
                        <button type="button" className="astro-vmini" title="挂载到星盘但先休眠不生效" aria-label={`预挂休眠 ${skill.name}`} onClick={() => mountSkill(skill, "dormant")}>☾</button>
                        <button type="button" className="astro-vmini" title="挂载并立即生效" aria-label={`装备 ${skill.name}`} onClick={() => mountSkill(skill, "active")}>+ 生效</button>
                      </div>
                    )}
                  </div>
                );
              })}
              {catalog && !vaultSkills.length && (
                <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", textAlign: "center", padding: "20px 8px", margin: 0 }}>
                  {query.trim() ? "没有匹配的未挂载技能。" : "所有可用技能均已挂载或属于共有光环。"}
                </p>
              )}
            </div>
          </>
        )}

        {rightTab === "mounted" && (
          <>
            <div className="astro-vault-head">
              <input type="search" className="field" aria-label="筛选已挂载技能" placeholder="搜索已挂载技能或来源" value={mountedQuery} onChange={event => setMountedQuery(event.target.value)} />
            </div>
            <div className="astro-panel-pad">
              {mountedSearch && !visibleStars.length && <p className="settings-hint">没有匹配的已挂载技能。</p>}
              <div className="astro-vault-title">
                <span>✦ 生效中（{activeCount} / {BOT_SKILL_LIMIT}）</span>
                <span className="astro-pill cyan">新聊天生效</span>
              </div>
              {visibleStars.filter((x) => x.state === "active").map(({ skill, choice }) => (
                <div key={skill.id} className="astro-vcard" style={{ ["--gem" as string]: gemColor(skill.source) }} onMouseEnter={() => setSelectedId(skill.id)}>
                  <span className="astro-vico"><SourceGlyph source={skill.source} /></span>
                  <div className="astro-vinfo">
                    {skillName(skill)}
                    <small>{choice?.description || skill.label}</small>
                  </div>
                  <div className="astro-vacts">
                    <button type="button" className="astro-vmini" onClick={() => toggleSleep(skill.id)}>☾ 休眠</button>
                    <button type="button" className="astro-vmini" onClick={() => unmountSkill(skill.id)}>卸下</button>
                  </div>
                </div>
              ))}
              {!mountedSearch && activeCount === 0 && <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", margin: 0 }}>当前没有生效中的专属技能。</p>}

              <div className="astro-vault-title" style={{ marginTop: 6 }}>
                <span>☾ 挂载休眠（{dormantCount}）</span>
                <span className="astro-pill dormant">暂不生效</span>
              </div>
              {visibleStars.filter((x) => x.state === "dormant").map(({ skill, choice }) => (
                <div key={skill.id} className="astro-vcard is-dormant" style={{ ["--gem" as string]: gemColor(skill.source) }} onMouseEnter={() => setSelectedId(skill.id)}>
                  <span className="astro-vico"><SourceGlyph source={skill.source} /></span>
                  <div className="astro-vinfo">
                    {skillName(skill)}
                    <small>{choice?.unavailable || "仅保留在星盘槽位，暂不注入会话"}</small>
                  </div>
                  <div className="astro-vacts">
                    <button type="button" className="astro-vmini" disabled={!choice || !!choice.unavailable} onClick={() => toggleSleep(skill.id)}>✦ 唤醒</button>
                    <button type="button" className="astro-vmini" onClick={() => unmountSkill(skill.id)}>卸下</button>
                  </div>
                </div>
              ))}
              {!mountedSearch && dormantCount === 0 && <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", margin: 0 }}>点击星核或「☾ 休眠」可把暂时不用的技能留在星盘上。</p>}

              {!mountedSearch && shared.length > 0 && (
                <>
                  <div className="astro-vault-title" style={{ marginTop: 6 }}>
                    <span>被动光环 · 共有技能（{shared.length}）</span>
                  </div>
                  <p style={{ fontSize: "var(--fs-cap)", color: "var(--text-dim)", margin: 0, lineHeight: 1.6 }}>
                    {shared.map((s) => s.name).join("、")}
                  </p>
                </>
              )}
            </div>
          </>
        )}

        {detail && <SkillDetail key={detail.id} link={link} skill={detail} path={knownMap.get(detail.id)?.path} close={closeDetail} />}
      </aside>
    </div>
  );
}
