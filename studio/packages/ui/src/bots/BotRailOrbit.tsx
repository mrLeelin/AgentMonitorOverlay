import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { StudioBot } from "@amo-studio/protocol";
import { IconSparkle } from "../chat/icons.js";
import type { SkinBotOrbitStyle } from "../lib/skin.js";
import { BotAvatar } from "./BotAvatar.js";
import { botSource } from "./botDrag.js";
import { botSurface } from "./botSurface.js";
import type { BotFolder } from "./botFolders.js";
import "./botRailOrbit.css";

export interface RailBotEntry {
  bot: StudioBot;
  state: string;
  multiTip: string;
  unreadLabel: string;
  suggestion?: { count: number; latestTitle: string };
  primaryCol: string;
  tall: boolean;
  active: boolean;
  badgeVisual: ReactNode;
}

type RailSlot =
  | { kind: "bot"; item: RailBotEntry }
  | { kind: "folder"; folder: BotFolder; members: RailBotEntry[]; urgentCount: number; workingCount: number; sugCount: number; hasActive: boolean };

const OUTER_PAGE_SIZE = 8;

function priorityOf(item: RailBotEntry): number {
  if (!item.bot.enabled) return -1;
  if (item.state === "help") return 5;
  if (item.state === "unread" || item.unreadLabel) return 4;
  if (item.state === "review" || item.state === "archivable") return 3;
  if (item.state === "working") return 2;
  if (item.suggestion) return 1;
  return 0;
}

function isDraggingBot() {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-drag-bot");
}

export function BotRailOrbit({
  railItems,
  folders,
  railMode,
  orbitStyle = "vernier",
  botStyleVars,
  hasOverlay,
  botDropProps,
  onOpenBot,
  onBotContextMenu,
  onFolderContextMenu,
  onDropToFolder,
  onEjectFromFolder,
}: {
  railItems: readonly RailBotEntry[];
  folders: readonly BotFolder[];
  railMode: "none" | "dock" | "drawer";
  orbitStyle?: SkinBotOrbitStyle;
  botStyleVars: CSSProperties;
  hasOverlay: boolean;
  botDropProps(bot: StudioBot): Record<string, unknown>;
  onOpenBot(botId: string): void;
  onBotContextMenu(event: MouseEvent<HTMLElement>, bot: StudioBot): void;
  onFolderContextMenu(event: MouseEvent<HTMLElement>, folder: BotFolder): void;
  onDropToFolder(botId: string, folderId: string): void;
  onEjectFromFolder(botId: string): void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const orbitShellRef = useRef<HTMLDivElement>(null);
  const orbitSearchRef = useRef<HTMLInputElement>(null);
  const [railHeight, setRailHeight] = useState(520);

  // 悬停名牌 & Alt 透视状态
  const [dockHover, setDockHover] = useState<{ key: string; left: number; top: number } | null>(null);
  const [altPeek, setAltPeek] = useState(false);
  const [peekScrollTop, setPeekScrollTop] = useState(0);

  // 拖拽状态（从卫星起拖时在侧栏显示「移出」落点区）
  const [draggingFromOrbit, setDraggingFromOrbit] = useState(false);

  // 卫星轨道状态
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const [orbitAnchor, setOrbitAnchor] = useState<{ left: number; y: number }>({ left: 48, y: 260 });
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  // 连续高斯弹簧鱼眼状态
  const fisheyeRef = useRef<{
    pointerY: number | null;
    rafId: number | null;
    scales: Map<string, { scale: number; tx: number }>;
  }>({ pointerY: null, rafId: null, scales: new Map() });

  // 把机器人按「未归入文件夹的独立项」+「文件夹」分组
  const { slots, looseCount, byKey } = useMemo(() => {
    const byBotId = new Map(railItems.map((item) => [item.bot.id, item]));
    const assigned = new Set<string>();
    const folderSlots: Extract<RailSlot, { kind: "folder" }>[] = [];
    for (const folder of folders) {
      const members = folder.botIds.map((id) => byBotId.get(id)).filter((item): item is RailBotEntry => !!item);
      for (const m of members) assigned.add(m.bot.id);
      const urgentCount = members.filter((m) => m.bot.enabled && (m.state === "help" || m.state === "unread" || !!m.unreadLabel)).length;
      const workingCount = members.filter((m) => m.bot.enabled && m.state === "working").length;
      const sugCount = members.reduce((sum, m) => sum + (m.suggestion?.count ?? 0), 0);
      const hasActive = members.some((m) => m.active);
      folderSlots.push({ kind: "folder", folder, members, urgentCount, workingCount, sugCount, hasActive });
    }
    const looseSlots: Extract<RailSlot, { kind: "bot" }>[] = railItems
      .filter((item) => !assigned.has(item.bot.id))
      .map((item) => ({ kind: "bot", item }));
    const combined: RailSlot[] = [...looseSlots, ...folderSlots];
    const map = new Map<string, RailSlot>();
    for (const slot of combined) {
      map.set(slot.kind === "bot" ? `bot:${slot.item.bot.id}` : `folder:${slot.folder.id}`, slot);
    }
    return { slots: combined, looseCount: looseSlots.length, byKey: map };
  }, [railItems, folders]);

  // 监听全局拖拽结束，复位 draggingFromOrbit
  useEffect(() => {
    if (!draggingFromOrbit) return;
    const stop = () => setDraggingFromOrbit(false);
    window.addEventListener("pointerup", stop, true);
    window.addEventListener("pointercancel", stop, true);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("pointerup", stop, true);
      window.removeEventListener("pointercancel", stop, true);
      window.removeEventListener("blur", stop);
    };
  }, [draggingFromOrbit]);

  // 监听窄栏可用高度以决定是否启用鱼眼压缩（测父侧栏剩余空间，避免压缩后 el.clientHeight 变小导致死锁）
  useEffect(() => {
    const el = railRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const nav = el.closest<HTMLElement>(".scope-nav");
    const update = () => {
      if (nav) {
        const navRect = nav.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const footH = nav.querySelector<HTMLElement>(".nav-rail-foot")?.offsetHeight ?? 0;
        const bottomH = nav.querySelector<HTMLElement>(".nav-rail-bottom")?.offsetHeight ?? 0;
        const available = Math.floor(navRect.bottom - elRect.top - footH - bottomH - 12);
        if (available > 0) {
          setRailHeight(Math.max(160, available));
          return;
        }
      }
      setRailHeight(Math.max(160, Math.round(el.clientHeight)));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(nav ?? el);
    // 收起快捷入口只会移动头像区的起点，侧栏自身的高度不变。
    const shortcuts = nav?.querySelector(".nav-rail-shortcuts");
    if (shortcuts) observer.observe(shortcuts);
    return () => observer.disconnect();
  }, [slots.length]);

  const fisheyeActive = slots.length * 38 > railHeight;
  // 长列表滚动查看，避免继续压缩头像和拖动热区。
  const baseSize = fisheyeActive ? 30 : 34;
  const visualScale = fisheyeActive ? Number((baseSize / 34).toFixed(3)) : 1;
  const fisheyeScrollable = fisheyeActive && slots.length * (baseSize + 4) + 8 > railHeight;

  // 计时器辅助
  function cancelTimers() {
    if (openTimerRef.current !== null) { window.clearTimeout(openTimerRef.current); openTimerRef.current = null; }
    if (closeTimerRef.current !== null) { window.clearTimeout(closeTimerRef.current); closeTimerRef.current = null; }
  }

  function openOrbitNow(folderId: string, anchorEl: HTMLElement | null) {
    cancelTimers();
    const railRect = railRef.current?.getBoundingClientRect();
    const btnRect = anchorEl?.getBoundingClientRect();
    const left = Math.round(railRect?.right ?? 48);
    const y = Math.round(btnRect ? btnRect.top + btnRect.height / 2 : (railRect ? railRect.top + railRect.height / 2 : window.innerHeight / 2));
    setOrbitAnchor({ left, y });
    setOpenFolderId(folderId);
    setDockHover(null);
  }

  function scheduleOpenOrbit(folderId: string, anchorEl: HTMLElement) {
    if (hasOverlay || isDraggingBot()) return;
    if (closeTimerRef.current !== null) { window.clearTimeout(closeTimerRef.current); closeTimerRef.current = null; }
    if (openFolderId === folderId) return;
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    const delay = openFolderId ? 20 : 40;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      if (!isDraggingBot()) openOrbitNow(folderId, anchorEl);
    }, delay);
  }

  function closeOrbitNow() {
    cancelTimers();
    setOpenFolderId(null);
  }

  function scheduleCloseOrbit() {
    if (openTimerRef.current !== null) { window.clearTimeout(openTimerRef.current); openTimerRef.current = null; }
    if (orbitSearchRef.current && document.activeElement === orbitSearchRef.current) return;
    // 已有待关闭计时器时不重置，避免鼠标连续划过侧栏上下图标时被反复续期
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpenFolderId(null);
    }, 140);
  }

  useEffect(() => () => cancelTimers(), []);
  useEffect(() => {
    if (hasOverlay) {
      closeOrbitNow();
      setDockHover(null);
      setAltPeek(false);
    }
  }, [hasOverlay]);

  // 兜底监听：轨道展开时，鼠标移出当前文件夹按钮与星轨浮层（例如移到上下侧栏图标）必定关闭；点击外部立即关闭
  useEffect(() => {
    if (!openFolderId) return;
    const isInsideOrbitOrOpenFolder = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      if (orbitShellRef.current?.contains(target)) return true;
      const el = target instanceof Element ? target : target.parentElement;
      const folderBtn = el?.closest<HTMLElement>("[data-folder-id]");
      return !!folderBtn && railRef.current?.contains(folderBtn) === true && folderBtn.dataset.folderId === openFolderId;
    };
    const onPointerMove = (event: PointerEvent) => {
      if (draggingFromOrbit) return;
      if (isInsideOrbitOrOpenFolder(event.target)) {
        if (closeTimerRef.current !== null) {
          window.clearTimeout(closeTimerRef.current);
          closeTimerRef.current = null;
        }
        return;
      }
      scheduleCloseOrbit();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (draggingFromOrbit) return;
      if (!isInsideOrbitOrOpenFolder(event.target)) closeOrbitNow();
    };
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", closeOrbitNow);
    return () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", closeOrbitNow);
    };
  }, [openFolderId, draggingFromOrbit]);

  useEffect(() => {
    if (openFolderId && !folders.some((f) => f.id === openFolderId)) {
      setOpenFolderId(null);
    }
  }, [openFolderId, folders]);

  // Alt 键双态透视监听
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && openFolderId) {
        setOpenFolderId(null);
        return;
      }
      if (event.key !== "Alt" || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
      if (hasOverlay) return;
      setDockHover(null);
      setPeekScrollTop(railRef.current?.scrollTop ?? 0);
      setAltPeek(true);
    };
    const clear = () => setAltPeek(false);
    const onKeyUp = (event: KeyboardEvent) => { if (event.key === "Alt") clear(); };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clear);
    };
  }, [hasOverlay, openFolderId]);

  // 连续高斯弹簧鱼眼循环
  function startFisheyeLoop() {
    const state = fisheyeRef.current;
    if (state.rafId !== null) return;
    const tick = () => {
      const box = railRef.current;
      if (!box || !fisheyeActive) {
        state.rafId = null;
        return;
      }
      const nodes = box.querySelectorAll<HTMLElement>("[data-rail-slot-key]");
      const sigma = 52;
      const maxScale = Math.min(1.85, 36 / Math.max(16, baseSize));
      let moving = false;

      for (const el of nodes) {
        const key = el.dataset.railSlotKey!;
        const isOpen = openFolderId !== null && key === `folder:${openFolderId}`;
        const prev = state.scales.get(key) ?? { scale: 1, tx: 0 };
        let targetScale = 1;
        let targetTx = 0;

        if (isOpen) {
          targetScale = Math.min(1.6, maxScale);
          targetTx = 4;
        } else if (state.pointerY !== null) {
          const baseY = el.offsetTop + el.offsetHeight / 2 - box.scrollTop;
          const dy = baseY - state.pointerY;
          const g = Math.exp(-(dy * dy) / (2 * sigma * sigma));
          targetScale = 1 + (maxScale - 1) * g;
          targetTx = 4.5 * g;
        }

        const nextScale = prev.scale + (targetScale - prev.scale) * 0.24;
        const nextTx = prev.tx + (targetTx - prev.tx) * 0.24;
        if (Math.abs(targetScale - nextScale) > 0.004 || Math.abs(targetTx - nextTx) > 0.04) {
          moving = true;
          state.scales.set(key, { scale: nextScale, tx: nextTx });
        } else {
          state.scales.set(key, { scale: targetScale, tx: targetTx });
        }

        const cur = state.scales.get(key)!;
        el.style.transform = cur.scale === 1 && cur.tx === 0 ? "" : `translate3d(${cur.tx.toFixed(2)}px, 0, 0) scale(${cur.scale.toFixed(3)})`;
        el.style.zIndex = isOpen ? "25" : cur.scale > 1.1 ? String(Math.round(cur.scale * 15)) : "";
      }

      state.rafId = moving ? window.requestAnimationFrame(tick) : null;
    };
    state.rafId = window.requestAnimationFrame(tick);
  }

  useEffect(() => {
    const box = railRef.current;
    if (!box) return;
    if (!fisheyeActive) {
      if (fisheyeRef.current.rafId !== null) {
        window.cancelAnimationFrame(fisheyeRef.current.rafId);
        fisheyeRef.current.rafId = null;
      }
      fisheyeRef.current.scales.clear();
      for (const el of box.querySelectorAll<HTMLElement>("[data-rail-slot-key]")) {
        el.style.transform = "";
        el.style.zIndex = "";
      }
      return;
    }
    startFisheyeLoop();
  });

  // 窄栏 Alt 透视防撞排版
  const altPeekRows = useMemo(() => {
    if (!altPeek || openFolderId || hasOverlay || !railRef.current) return [];
    const box = railRef.current;
    const bounds = box.getBoundingClientRect();
    const els = Array.from(box.querySelectorAll<HTMLElement>("[data-rail-slot-key]"));
    const compact = els.length > 14;
    const minGap = compact ? 22 : 28;
    const rows = els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { key: el.dataset.railSlotKey!, left: Math.round(rect.right + 6), y: rect.top + rect.height / 2 };
    }).filter(row => row.y >= bounds.top && row.y <= bounds.bottom);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]!.y - rows[i - 1]!.y < minGap) rows[i]!.y = rows[i - 1]!.y + minGap;
    }
    const maxBottom = window.innerHeight - 16;
    if (rows.length && rows[rows.length - 1]!.y > maxBottom) {
      const shift = rows[rows.length - 1]!.y - maxBottom;
      for (const row of rows) row.y = Math.max(14, row.y - shift);
    }
    return rows.map((row) => ({ ...row, compact }));
  }, [altPeek, openFolderId, hasOverlay, slots, peekScrollTop]);

  // 侧栏退夹落点（从卫星中拖到侧栏空白或顶部「移出」区时退出文件夹）
  const ejectSurface = botSurface(() => ({
    kind: "group",
    key: "rail-eject",
    title: "侧栏顶层",
    text: "",
    hint: "松手移出文件夹，放回侧栏",
    onDrop: (botId) => {
      setDraggingFromOrbit(false);
      setOpenFolderId(null);
      onEjectFromFolder(botId);
    },
  }));

  const folderDropSurface = (folder: BotFolder) => botSurface(() => ({
    kind: "group",
    key: `folder:${folder.id}`,
    title: folder.name,
    text: "",
    hint: `松手加入「${folder.name}」`,
    onDrop: (botId) => {
      setDraggingFromOrbit(false);
      onDropToFolder(botId, folder.id);
    },
  }));

  // 卫星轨道几何计算
  const openFolderSlot = openFolderId
    ? slots.find((s): s is Extract<RailSlot, { kind: "folder" }> => s.kind === "folder" && s.folder.id === openFolderId)
    : undefined;

  return (
    <>
      <div
        ref={railRef}
        {...(draggingFromOrbit ? ejectSurface : {})}
        className={`nav-rail-bots${fisheyeActive ? " is-fisheye" : ""}${fisheyeScrollable ? " is-scrollable" : ""}`}
        role="group"
        aria-label="机器人聊天"
        data-rail-name={railMode}
        onScroll={event => {
          setDockHover(null);
          if (altPeek) setPeekScrollTop(event.currentTarget.scrollTop);
          if (fisheyeActive) startFisheyeLoop();
        }}
        style={{ ...botStyleVars, "--rail-base-size": `${baseSize}px`, "--rail-visual-scale": String(visualScale) } as CSSProperties}
        onPointerMove={(event) => {
          if (!fisheyeActive) return;
          const rect = event.currentTarget.getBoundingClientRect();
          fisheyeRef.current.pointerY = event.clientY - rect.top;
          startFisheyeLoop();
        }}
        onPointerLeave={() => {
          fisheyeRef.current.pointerY = null;
          setDockHover(null);
          if (fisheyeActive) startFisheyeLoop();
          scheduleCloseOrbit();
        }}
      >
        {draggingFromOrbit && (
          <div className="nav-rail-eject-zone" {...ejectSurface} aria-label="拖到此处移出文件夹">
            移出
          </div>
        )}
        {slots.map((slot, idx) => {
          const needSep = looseCount > 0 && idx === looseCount;
          if (slot.kind === "bot") {
            const { bot, state, multiTip, unreadLabel, suggestion, tall, active, badgeVisual } = slot.item;
            const slotKey = `bot:${bot.id}`;
            return (
              <div key={slotKey} style={{ display: "contents" }}>
                <button
                  type="button"
                  data-bot-id={bot.id}
                  data-rail-slot-key={slotKey}
                  {...botDropProps(bot)}
                  {...(bot.enabled ? botSource(bot) : {})}
                  className={`nav-rail-btn${tall && !fisheyeActive ? " is-bot-tall" : ""}`}
                  aria-label={bot.name}
                  data-state={state}
                  data-paused={!bot.enabled || undefined}
                  aria-current={active || undefined}
                  title={railMode === "none" ? [bot.name, multiTip, state !== "unread" && unreadLabel, suggestion ? `${suggestion.count} 条建议：${suggestion.latestTitle}` : ""].filter(Boolean).join(" · ") : undefined}
                  onContextMenu={(event) => onBotContextMenu(event, bot)}
                  onMouseEnter={(event) => {
                    if (openFolderId) scheduleCloseOrbit();
                    else if (openTimerRef.current !== null) { window.clearTimeout(openTimerRef.current); openTimerRef.current = null; }
                    if (railMode !== "none" && !altPeek && !openFolderId && !isDraggingBot()) {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setDockHover({ key: slotKey, left: Math.round(rect.right + 6), top: Math.round(rect.top + rect.height / 2) });
                    }
                  }}
                  onMouseLeave={() => setDockHover((cur) => (cur?.key === slotKey ? null : cur))}
                  onClick={() => {
                    cancelTimers();
                    setDockHover(null);
                    setOpenFolderId(null);
                    onOpenBot(bot.id);
                  }}
                >
                  {orbitStyle === "aperture" && (
                  <svg className="bot-orbit-aperture" viewBox="0 0 48 48" aria-hidden="true">
                    <path d="M 14 4 A 20 20 0 0 1 34 4" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 44 14 A 20 20 0 0 1 44 34" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 34 44 A 20 20 0 0 1 14 44" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 4 34 A 20 20 0 0 1 4 14" fill="none" stroke="var(--text)" strokeWidth="1" />
                  </svg>
                )}
                <span className="nav-rail-bot-visual">{badgeVisual}</span>
                </button>
              </div>
            );
          }

          const { folder, members, urgentCount, workingCount, sugCount, hasActive } = slot;
          const slotKey = `folder:${folder.id}`;
          const isOpen = openFolderId === folder.id;
          const miniSize = baseSize >= 28 ? (members.length === 2 ? 13 : 11) : (members.length === 2 ? 9 : 7);

          return (
            <div key={slotKey} style={{ display: "contents" }}>
              {needSep && <div className="nav-rail-bots-sep" aria-hidden="true" />}
              <button
                type="button"
                data-folder-id={folder.id}
                data-rail-slot-key={slotKey}
                {...folderDropSurface(folder)}
                className="nav-rail-folder-btn"
                data-open={isOpen || undefined}
                data-has-active={hasActive || undefined}
                aria-label={`${folder.name} 文件夹（${members.length} 个机器人）`}
                aria-expanded={isOpen}
                style={{ "--folder-color": folder.color } as CSSProperties}
                onContextMenu={(event) => {
                  cancelTimers();
                  setOpenFolderId(null);
                  onFolderContextMenu(event, folder);
                }}
                onMouseEnter={(event) => {
                  setDockHover(null);
                  scheduleOpenOrbit(folder.id, event.currentTarget);
                }}
                onMouseLeave={() => {
                  setDockHover((cur) => (cur?.key === slotKey ? null : cur));
                  if (openFolderId === folder.id) scheduleCloseOrbit();
                  else if (openTimerRef.current !== null) { window.clearTimeout(openTimerRef.current); openTimerRef.current = null; }
                }}
                onClick={(event) => {
                  cancelTimers();
                  if (isOpen) setOpenFolderId(null);
                  else openOrbitNow(folder.id, event.currentTarget);
                }}
              >
                {members.length === 0 ? (
                  <span className="nav-rail-folder-empty-dot" aria-hidden="true" />
                ) : members.length === 1 ? (
                  <span className="nav-rail-folder-mini">
                    <BotAvatar botId={null} name={members[0]!.bot.name} avatar={members[0]!.bot.avatar} size={Math.max(14, baseSize - 10)} />
                  </span>
                ) : members.length === 2 ? (
                  <span className="nav-rail-folder-duo" aria-hidden="true">
                    <span><BotAvatar botId={null} name={members[0]!.bot.name} avatar={members[0]!.bot.avatar} size={miniSize} /></span>
                    <span><BotAvatar botId={null} name={members[1]!.bot.name} avatar={members[1]!.bot.avatar} size={miniSize} /></span>
                  </span>
                ) : (
                  <span className="nav-rail-folder-grid" aria-hidden="true">
                    {members.slice(0, 4).map((m) => (
                      <span key={m.bot.id} className="nav-rail-folder-mini">
                        <BotAvatar botId={null} name={m.bot.name} avatar={m.bot.avatar} size={miniSize} />
                      </span>
                    ))}
                  </span>
                )}
                {urgentCount > 0 ? (
                  <span className="nav-rail-folder-urgent" aria-label={`${urgentCount} 个机器人待关注`}>{urgentCount}</span>
                ) : workingCount > 0 ? (
                  <span className="nav-rail-folder-working" aria-label={`${workingCount} 个机器人工作中`} />
                ) : null}
                {sugCount > 0 && <span className="bot-suggestion-ring" aria-label={`${sugCount} 条建议`}><IconSparkle /></span>}
                {members.length >= 12 && <span className="nav-rail-folder-count">{members.length}</span>}
              </button>
            </div>
          );
        })}
      </div>

      {/* 悬停名牌或 Alt 全景透视 */}
      {!hasOverlay && !openFolderId && (altPeekRows.length > 0 || dockHover) && createPortal(
        <div className="nav-rail-dock-layer" aria-hidden="true">
          {(altPeekRows.length > 0
            ? altPeekRows
            : dockHover ? [{ key: dockHover.key, left: dockHover.left, y: dockHover.top, compact: false }] : []
          ).map((pill) => {
            const slot = byKey.get(pill.key);
            if (!slot) return null;
            if (slot.kind === "bot") {
              const item = slot.item;
              const showState = !item.bot.enabled || item.state !== "idle" || !!item.unreadLabel;
              const isRich = altPeekRows.length === 0 && !!item.suggestion;
              return (
                <div
                  key={pill.key}
                  onContextMenu={event => onBotContextMenu(event, item.bot)}
                  className={`nav-rail-dock-pill${isRich ? " is-rich" : ""}${item.active ? " is-active" : ""}${altPeekRows.length > 0 ? " is-peek" : ""}`}
                  style={{ left: pill.left, top: Math.round(pill.y), ...(pill.compact ? { padding: "2px 8px", fontSize: 11 } : {}) }}
                >
                  <div className="nav-rail-dock-row">
                    <BotAvatar botId={null} name={item.bot.name} avatar={item.bot.avatar} size={16} />
                    <span className="nav-rail-dock-name">{item.bot.name}</span>
                    {showState && (
                      <span className="nav-rail-dock-state" style={{ color: item.primaryCol }}>
                        {!item.bot.enabled ? "已暂停" : item.multiTip}
                      </span>
                    )}
                    {item.suggestion && (
                      <span className="nav-rail-dock-sug">
                        <IconSparkle />{isRich ? `${item.suggestion.count} 建议` : item.suggestion.count}
                      </span>
                    )}
                  </div>
                  {isRich && item.suggestion && (
                    <div className="nav-rail-dock-sug-preview">
                      <span className="nav-rail-dock-sug-title">{item.suggestion.latestTitle}</span>
                      <span className="nav-rail-dock-sug-more">
                        {item.suggestion.count > 1 ? `还有 ${item.suggestion.count - 1} 条建议 · 点击查看` : "点击打开 Bot 主页查看"}
                      </span>
                    </div>
                  )}
                </div>
              );
            }
            const { folder, members, urgentCount, workingCount, sugCount } = slot;
            return (
              <div
                key={pill.key}
                className={`nav-rail-dock-pill${altPeekRows.length > 0 ? " is-peek" : ""}`}
                style={{ left: pill.left, top: Math.round(pill.y), ...(pill.compact ? { padding: "2px 8px", fontSize: 11 } : {}) }}
              >
                <div className="nav-rail-dock-row">
                  <span className="bot-nav-folder-dot" style={{ background: folder.color }} />
                  <span className="nav-rail-dock-name">{folder.name}</span>
                  <span style={{ opacity: 0.65, fontSize: 11 }}>({members.length})</span>
                  {urgentCount > 0 ? (
                    <span className="nav-rail-dock-state" style={{ color: "var(--attention)" }}>{urgentCount} 紧急</span>
                  ) : workingCount > 0 ? (
                    <span className="nav-rail-dock-state" style={{ color: "var(--running)" }}>{workingCount} 工作中</span>
                  ) : null}
                  {sugCount > 0 && <span className="nav-rail-dock-sug"><IconSparkle />{sugCount}</span>}
                </div>
              </div>
            );
          })}
        </div>,
        document.body,
      )}

      {!hasOverlay && openFolderSlot && <MemberOrbit key={openFolderSlot.folder.id}
        name={openFolderSlot.folder.name} color={openFolderSlot.folder.color} members={openFolderSlot.members}
        orbitAnchor={orbitAnchor} orbitStyle={orbitStyle} botStyleVars={botStyleVars}
        orbitShellRef={orbitShellRef} orbitSearchRef={orbitSearchRef} botDropProps={botDropProps}
        onEnter={cancelTimers} onLeave={scheduleCloseOrbit} onClose={closeOrbitNow}
        onDragStart={() => setDraggingFromOrbit(true)} onOpenBot={onOpenBot} onBotContextMenu={onBotContextMenu} />}
    </>
  );
}

// 文件夹和常用团队共用布局和皮肤，成员来源、点击及拖动行为由各自入口提供。
export function MemberOrbit({ name, members, color = "var(--primary)", team, orbitStyle, orbitAnchor, botStyleVars,
  orbitShellRef, orbitSearchRef, onEnter, onLeave, onClose, onOpenBot, onBotContextMenu, botDropProps, onDragStart }: {
  name: string; members: RailBotEntry[]; color?: string; team?: boolean;
  orbitStyle: SkinBotOrbitStyle; orbitAnchor: { left: number; y: number }; botStyleVars: CSSProperties;
  orbitShellRef: React.RefObject<HTMLDivElement | null>; orbitSearchRef?: React.RefObject<HTMLInputElement | null>;
  onEnter(): void; onLeave(): void; onClose(): void; onOpenBot(id: string): void;
  onBotContextMenu(event: MouseEvent<HTMLElement>, bot: StudioBot): void;
  botDropProps?(bot: StudioBot): Record<string, unknown>; onDragStart?(): void;
}) {
  const [orbitEntered, setOrbitEntered] = useState(false);
  const [outerPage, setOuterPage] = useState(0);
  const [orbitSearch, setOrbitSearch] = useState("");
  const [hoveredOrbitBotId, setHoveredOrbitBotId] = useState<string | null>(null);

  const wheelLockRef = useRef(false);
  const [altPeek, setAltPeek] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setOrbitEntered(true));
    const peek = (event: KeyboardEvent) => { if (event.key === "Alt") setAltPeek(event.type === "keydown"); };
    window.addEventListener("keydown", peek);
    window.addEventListener("keyup", peek);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", peek);
      window.removeEventListener("keyup", peek);
    };
  }, []);

  const orbitGeometry = useMemo(() => {
    const sorted = [...members].sort((a, b) => priorityOf(b) - priorityOf(a));
    const q = orbitSearch.trim().toLowerCase();
    const filtered = q
      ? sorted.filter((m) => `${m.bot.name} ${m.bot.purpose}`.toLowerCase().includes(q))
      : sorted;

    const isHeavy = sorted.length > 12;
    const isDuo = !isHeavy && filtered.length <= 2;
    const isDualRing = filtered.length > 6;

    // 筛选时固定搜索框和标题的位置，避免输入中星盘跳动。
    const W = isDuo ? 190 : isDualRing || isHeavy ? 300 : 230;
    const H = isDuo ? 228 : isDualRing || isHeavy ? 472 : 332;
    const cy = H / 2;
    const innerR = isDuo ? 116 : 124;
    const outerR = isDualRing ? 192 : innerR;

    let innerList: RailBotEntry[] = [];
    let outerList: RailBotEntry[] = [];
    let totalPages = 1;

    if (isDualRing) {
      const active = filtered.filter((m) => priorityOf(m) > 0);
      innerList = (active.length ? active : filtered).slice(0, 5);
      const innerIds = new Set(innerList.map((m) => m.bot.id));
      const outerAll = filtered.filter((m) => !innerIds.has(m.bot.id));
      totalPages = Math.max(1, Math.ceil(outerAll.length / OUTER_PAGE_SIZE));
      const safePage = Math.max(0, Math.min(totalPages - 1, outerPage));
      outerList = outerAll.slice(safePage * OUTER_PAGE_SIZE, (safePage + 1) * OUTER_PAGE_SIZE);
    } else {
      innerList = filtered;
    }

    const place = (list: RailBotEntry[], radius: number, startDeg: number, endDeg: number, size: number, ring: "inner" | "outer") =>
      list.map((entry, i) => {
        const t = list.length <= 1 ? 0.5 : i / (list.length - 1);
        const deg = startDeg + (endDeg - startDeg) * t;
        const rad = (deg * Math.PI) / 180;
        return {
          entry,
          ring,
          size,
          rad,
          x: radius * Math.cos(rad),
          y: cy + radius * Math.sin(rad),
          delay: i * 8,
        };
      });

    const nodes = isDuo
      ? place(innerList, innerR, innerList.length === 1 ? 0 : -28, innerList.length === 1 ? 0 : 28, 42, "inner")
      : !isDualRing
        ? (() => {
            const span = innerList.length === 3 ? 44 : innerList.length === 4 ? 54 : 62;
            return place(innerList, innerR, -span, span, 42, "inner");
          })()
        : [
            ...place(innerList, innerR, innerList.length <= 3 ? -46 : -62, innerList.length <= 3 ? 46 : 62, 40, "inner"),
            ...place(outerList, outerR, outerList.length <= 4 ? -48 : -68, outerList.length <= 4 ? 48 : 68, 36, "outer"),
          ];

    const clampedTop = Math.max(H / 2 + 12, Math.min(window.innerHeight - H / 2 - 12, orbitAnchor.y));
    return { W, H, cy, innerR, outerR, isDuo, isDualRing, isHeavy, totalPages, safePage: Math.min(totalPages - 1, outerPage), nodes, clampedTop };
  }, [members, orbitSearch, outerPage, orbitAnchor.y]);

  const hoveredNode = hoveredOrbitBotId
    ? orbitGeometry.nodes.find((n) => n.entry.bot.id === hoveredOrbitBotId)
    : undefined;

  return createPortal(
        <div
          ref={orbitShellRef}
          data-team-orbit={team || undefined}
          className={`bot-orbit-shell${orbitEntered ? " is-entered" : " is-entering"}`}
          role="group"
          aria-label={team ? `${name} 成员星盘` : `${name} 卫星轨道`}
          style={{
            ...botStyleVars,
            left: orbitAnchor.left,
            top: orbitGeometry.clampedTop,
            width: orbitGeometry.W,
            height: orbitGeometry.H,
          }}
          onPointerEnter={onEnter}
          onPointerLeave={onLeave}
          onWheel={(event) => {
            if (orbitGeometry.totalPages <= 1) return;
            event.preventDefault();
            if (wheelLockRef.current) return;
            wheelLockRef.current = true;
            window.setTimeout(() => { wheelLockRef.current = false; }, 140);
            setOuterPage((page) => event.deltaY > 0 ? Math.min(orbitGeometry.totalPages - 1, page + 1) : Math.max(0, page - 1));
          }}
        >
          <svg className="bot-orbit-svg" viewBox={`0 0 ${orbitGeometry.W} ${orbitGeometry.H}`} aria-hidden="true">
            {orbitStyle === "vernier" && (() => {
              const scaleR = 68;
              const ticks: ReactNode[] = [];
              for (let deg = -72; deg <= 72; deg += 4) {
                const rad = (deg * Math.PI) / 180;
                const major = deg % 16 === 0;
                const r1 = major ? scaleR - 6 : scaleR - 3;
                ticks.push(
                  <line key={deg} x1={r1 * Math.cos(rad)} y1={orbitGeometry.cy + r1 * Math.sin(rad)}
                    x2={scaleR * Math.cos(rad)} y2={orbitGeometry.cy + scaleR * Math.sin(rad)}
                    stroke="var(--text-dim)" strokeOpacity={major ? 0.55 : 0.22} strokeWidth="1" />,
                );
              }
              const cursorPath = hoveredNode
                ? `M ${scaleR * Math.cos(hoveredNode.rad - 0.14)} ${orbitGeometry.cy + scaleR * Math.sin(hoveredNode.rad - 0.14)} A ${scaleR} ${scaleR} 0 0 1 ${scaleR * Math.cos(hoveredNode.rad + 0.14)} ${orbitGeometry.cy + scaleR * Math.sin(hoveredNode.rad + 0.14)}`
                : "";
              return <>
                <path
                  d={`M ${scaleR * Math.cos(-1.26)} ${orbitGeometry.cy + scaleR * Math.sin(-1.26)} A ${scaleR} ${scaleR} 0 0 1 ${scaleR * Math.cos(1.26)} ${orbitGeometry.cy + scaleR * Math.sin(1.26)}`}
                  fill="none" stroke="var(--border-strong)" strokeWidth="1.2"
                />
                {ticks}
                {orbitGeometry.nodes.map((n) => {
                  const r0 = n.ring === "inner" ? scaleR + 4 : orbitGeometry.innerR + 22;
                  const r1 = (n.ring === "inner" ? orbitGeometry.innerR : orbitGeometry.outerR) - 22;
                  return (
                    <line key={n.entry.bot.id}
                      x1={r0 * Math.cos(n.rad)} y1={orbitGeometry.cy + r0 * Math.sin(n.rad)}
                      x2={r1 * Math.cos(n.rad)} y2={orbitGeometry.cy + r1 * Math.sin(n.rad)}
                      stroke="var(--border-strong)" strokeOpacity={hoveredNode?.entry.bot.id === n.entry.bot.id ? 0.85 : 0.45} strokeWidth="1" />
                  );
                })}
                {cursorPath && <path d={cursorPath} fill="none" stroke="var(--text)" strokeWidth="2.2" strokeLinecap="round" opacity="0.88" />}
              </>;
            })()}

            {orbitStyle === "hairline" && <>
              <path
                d={`M ${orbitGeometry.innerR * Math.cos(-1.22)} ${orbitGeometry.cy + orbitGeometry.innerR * Math.sin(-1.22)} A ${orbitGeometry.innerR} ${orbitGeometry.innerR} 0 0 1 ${orbitGeometry.innerR * Math.cos(1.22)} ${orbitGeometry.cy + orbitGeometry.innerR * Math.sin(1.22)}`}
                fill="none" stroke="var(--border-strong)" strokeWidth="1"
              />
              {orbitGeometry.isDualRing && (
                <path
                  d={`M ${orbitGeometry.outerR * Math.cos(-1.26)} ${orbitGeometry.cy + orbitGeometry.outerR * Math.sin(-1.26)} A ${orbitGeometry.outerR} ${orbitGeometry.outerR} 0 0 1 ${orbitGeometry.outerR * Math.cos(1.26)} ${orbitGeometry.cy + orbitGeometry.outerR * Math.sin(1.26)}`}
                  fill="none" stroke="var(--border-strong)" strokeWidth="1" opacity="0.6"
                />
              )}
            </>}

            {orbitStyle === "bezier" && orbitGeometry.nodes.map((n) => (
              <path key={n.entry.bot.id}
                d={`M 0 ${orbitGeometry.cy} C ${n.x * 0.45} ${orbitGeometry.cy}, ${n.x * 0.5} ${n.y}, ${n.x} ${n.y}`}
                fill="none"
                stroke={hoveredNode?.entry.bot.id === n.entry.bot.id ? "var(--text)" : "var(--border-strong)"}
                strokeOpacity={hoveredNode?.entry.bot.id === n.entry.bot.id ? 0.55 : 0.75}
                strokeWidth="1.2" />
            ))}

            {orbitStyle === "band" && (() => {
              const a = (70 * Math.PI) / 180;
              const band = (r: number, w: number, op: number) => (
                <g key={r}>
                  <path d={`M ${r * Math.cos(-a)} ${orbitGeometry.cy + r * Math.sin(-a)} A ${r} ${r} 0 0 1 ${r * Math.cos(a)} ${orbitGeometry.cy + r * Math.sin(a)}`}
                    fill="none" stroke="var(--border-strong)" strokeWidth={w + 2} strokeLinecap="round" opacity="0.28" />
                  <path d={`M ${r * Math.cos(-a)} ${orbitGeometry.cy + r * Math.sin(-a)} A ${r} ${r} 0 0 1 ${r * Math.cos(a)} ${orbitGeometry.cy + r * Math.sin(a)}`}
                    fill="none" stroke="var(--panel-raised)" strokeOpacity={op} strokeWidth={w} strokeLinecap="round" />
                </g>
              );
              return <>
                {band(orbitGeometry.innerR, 48, 0.94)}
                {orbitGeometry.isDualRing && band(orbitGeometry.outerR, 44, 0.88)}
              </>;
            })()}

            {orbitStyle === "constellation" && (() => {
              const inner = orbitGeometry.nodes.filter((n) => n.ring === "inner");
              const outer = orbitGeometry.nodes.filter((n) => n.ring === "outer");
              return <>
                {inner.length > 0 && <>
                  <line x1="0" y1={orbitGeometry.cy} x2={inner[0]!.x} y2={inner[0]!.y} stroke="var(--text-dim)" strokeOpacity="0.22" strokeWidth="1" />
                  <line x1="0" y1={orbitGeometry.cy} x2={inner[inner.length - 1]!.x} y2={inner[inner.length - 1]!.y} stroke="var(--text-dim)" strokeOpacity="0.22" strokeWidth="1" />
                </>}
                {inner.length > 1 && <polyline points={inner.map((n) => `${n.x},${n.y}`).join(" ")} fill="none" stroke="var(--text-dim)" strokeOpacity="0.32" strokeWidth="1" />}
                {outer.length > 1 && <polyline points={outer.map((n) => `${n.x},${n.y}`).join(" ")} fill="none" stroke="var(--text-dim)" strokeOpacity="0.24" strokeWidth="1" />}
                {outer.map((op, i) => {
                  const ip = inner[Math.min(inner.length - 1, Math.floor((i * inner.length) / Math.max(1, outer.length)))];
                  return ip ? <line key={op.entry.bot.id} x1={ip.x} y1={ip.y} x2={op.x} y2={op.y} stroke="var(--text-dim)" strokeOpacity="0.18" strokeWidth="1" strokeDasharray="2 3" /> : null;
                })}
                {hoveredNode && <line x1="0" y1={orbitGeometry.cy} x2={hoveredNode.x} y2={hoveredNode.y} stroke="var(--text)" strokeOpacity="0.52" strokeWidth="1.2" />}
              </>;
            })()}

            {orbitStyle === "double-rail" && (() => {
              const railPair = (r: number, halfW: number, spanDeg: number, op: number) => {
                const a = (spanDeg * Math.PI) / 180;
                const rIn = r - halfW, rOut = r + halfW;
                return (
                  <g key={r} opacity={op}>
                    <path d={`M ${rIn * Math.cos(-a)} ${orbitGeometry.cy + rIn * Math.sin(-a)} A ${rIn} ${rIn} 0 0 1 ${rIn * Math.cos(a)} ${orbitGeometry.cy + rIn * Math.sin(a)}`} fill="none" stroke="var(--border-strong)" strokeWidth="1" />
                    <path d={`M ${rOut * Math.cos(-a)} ${orbitGeometry.cy + rOut * Math.sin(-a)} A ${rOut} ${rOut} 0 0 1 ${rOut * Math.cos(a)} ${orbitGeometry.cy + rOut * Math.sin(a)}`} fill="none" stroke="var(--border-strong)" strokeWidth="1" />
                    <line x1={rIn * Math.cos(-a)} y1={orbitGeometry.cy + rIn * Math.sin(-a)} x2={rOut * Math.cos(-a)} y2={orbitGeometry.cy + rOut * Math.sin(-a)} stroke="var(--border-strong)" strokeWidth="1" />
                    <line x1={rIn * Math.cos(a)} y1={orbitGeometry.cy + rIn * Math.sin(a)} x2={rOut * Math.cos(a)} y2={orbitGeometry.cy + rOut * Math.sin(a)} stroke="var(--border-strong)" strokeWidth="1" />
                  </g>
                );
              };
              const span = orbitGeometry.isDuo ? 38 : 64;
              return <>
                {railPair(orbitGeometry.innerR, 23, span, 0.9)}
                {orbitGeometry.isDualRing && railPair(orbitGeometry.outerR, 21, 72, 0.6)}
              </>;
            })()}

            {orbitStyle === "aperture" && <>
              <path
                d={`M ${orbitGeometry.innerR * Math.cos(-1.22)} ${orbitGeometry.cy + orbitGeometry.innerR * Math.sin(-1.22)} A ${orbitGeometry.innerR} ${orbitGeometry.innerR} 0 0 1 ${orbitGeometry.innerR * Math.cos(1.22)} ${orbitGeometry.cy + orbitGeometry.innerR * Math.sin(1.22)}`}
                fill="none" stroke="var(--border-strong)" strokeWidth="1" strokeDasharray="3 5"
              />
              {orbitGeometry.isDualRing && (
                <path
                  d={`M ${orbitGeometry.outerR * Math.cos(-1.26)} ${orbitGeometry.cy + orbitGeometry.outerR * Math.sin(-1.26)} A ${orbitGeometry.outerR} ${orbitGeometry.outerR} 0 0 1 ${orbitGeometry.outerR * Math.cos(1.26)} ${orbitGeometry.cy + orbitGeometry.outerR * Math.sin(1.26)}`}
                  fill="none" stroke="var(--border-strong)" strokeWidth="1" strokeDasharray="3 5" opacity="0.6"
                />
              )}
            </>}
          </svg>

          {/* 星盘标题与大组成员筛选 */}
          <div className="bot-orbit-top-title">
            <span className="bot-nav-folder-dot" style={{ background: color }} />
            <strong>{name}</strong>
            <span>{members.length}</span>
            {orbitGeometry.isHeavy && (
              <input
                ref={orbitSearchRef}
                type="text"
                className="bot-orbit-search"
                aria-label={`筛选 ${name} 成员`}
                placeholder="筛选成员"
                value={orbitSearch}
                onChange={(event) => { setOrbitSearch(event.target.value); setOuterPage(0); }}
                onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
              />
            )}
          </div>

          {/* 游标卡尺皮肤左缘极简等宽数字读数 */}
          {orbitStyle === "vernier" && (
            <div className="bot-orbit-readout" aria-hidden="true">
              <span className="bot-orbit-readout-num">{String(members.length).padStart(2, "0")}</span>
              <span className="bot-orbit-readout-sub">ARC</span>
            </div>
          )}

          {/* 极简外环翻页点与细箭头 */}
          {orbitGeometry.totalPages > 1 && (
            <div className="bot-orbit-pager">
              <button
                type="button"
                className="bot-orbit-dial-btn"
                aria-label="上一页外环成员"
                title="外环向上转（也可直接滚滚轮）"
                onClick={() => setOuterPage((p) => Math.max(0, p - 1))}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 7.5 6 4l3.5 3.5" /></svg>
              </button>
              <span className="bot-orbit-page-dots" aria-hidden="true">
                {Array.from({ length: orbitGeometry.totalPages }, (_, i) => (
                  <i key={i} data-active={i === orbitGeometry.safePage || undefined} />
                ))}
              </span>
              <button
                type="button"
                className="bot-orbit-dial-btn"
                aria-label="下一页外环成员"
                title="外环向下转（也可直接滚滚轮）"
                onClick={() => setOuterPage((p) => Math.min(orbitGeometry.totalPages - 1, p + 1))}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 4.5 6 8l3.5-3.5" /></svg>
              </button>
            </div>
          )}

          {!orbitGeometry.nodes.length && <span className="bot-orbit-empty">{members.length ? "没有匹配的成员" : "暂无成员"}</span>}
          {orbitGeometry.nodes.map(({ entry, ring, size, rad, x, y, delay }) => {
            const { bot, state, active, badgeVisual, primaryCol } = entry;
            const isHovered = hoveredOrbitBotId === bot.id;
            const isDimmed = !!hoveredNode && !isHovered;
            const leftPos = orbitEntered ? (isHovered ? x + 5 * Math.cos(rad) : x) : 14;
            const topPos = orbitEntered ? (isHovered ? y + 5 * Math.sin(rad) : y) : orbitGeometry.cy;
            // 名牌沿水平方向向外排，双环时让内环向左展开，避开下一颗头像。
            const inside = orbitGeometry.isDualRing && ring === "inner";
            const tagPosStyle: CSSProperties = {
              [inside ? "right" : "left"]: size + 3, top: "50%", transform: "translateY(-50%)",
              maxWidth: inside ? Math.floor(orbitAnchor.left + x - size / 2 - 10) : 200,
            };

            const dragProps = bot.enabled ? botSource(bot) : undefined;

            return (
              <button
                key={bot.id}
                type="button"
                data-bot-id={bot.id}
                {...botDropProps?.(bot)}
                {...dragProps}
                onPointerDown={(event) => {
                  if (event.button === 0 && dragProps) onDragStart?.();
                  dragProps?.onPointerDown(event);
                }}
                className={`bot-orbit-node${isHovered ? " is-hovered" : ""}${isDimmed ? " is-dimmed" : ""}`}
                aria-label={bot.name}
                aria-current={active || undefined}
                data-state={state}
                data-paused={!bot.enabled || undefined}
                style={{
                  width: size,
                  height: size,
                  left: leftPos,
                  top: topPos,
                  opacity: orbitEntered ? undefined : 0,
                  transform: orbitEntered
                    ? (isHovered ? "translate(-50%, -50%) scale(1.18)" : "translate(-50%, -50%) scale(1)")
                    : "translate(-50%, -50%) scale(0.55)",
                  transitionDelay: isHovered ? "0ms" : `${delay}ms`,
                }}
                onMouseEnter={() => setHoveredOrbitBotId(bot.id)}
                onMouseLeave={() => setHoveredOrbitBotId((cur) => (cur === bot.id ? null : cur))}
                onContextMenu={(event) => {
                  onClose();
                  onBotContextMenu(event, bot);
                }}
                onClick={() => {
                  onClose();
                  onOpenBot(bot.id);
                }}
              >
                {orbitStyle === "aperture" && (
                  <svg className="bot-orbit-aperture" viewBox="0 0 48 48" aria-hidden="true">
                    <path d="M 14 4 A 20 20 0 0 1 34 4" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 44 14 A 20 20 0 0 1 44 34" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 34 44 A 20 20 0 0 1 14 44" fill="none" stroke="var(--text)" strokeWidth="1" />
                    <path d="M 4 34 A 20 20 0 0 1 4 14" fill="none" stroke="var(--text)" strokeWidth="1" />
                  </svg>
                )}
                <span className="nav-rail-bot-visual">{badgeVisual}</span>
                {(altPeek || isHovered) && (
                  <span className="bot-orbit-alt-tag" style={tagPosStyle}>
                    <span>{bot.name}</span>
                    {bot.enabled && state !== "idle" && <i style={{ background: primaryCol }} />}
                  </span>
                )}
              </button>
            );
          })}
        </div>,
        document.body,
  );
}
