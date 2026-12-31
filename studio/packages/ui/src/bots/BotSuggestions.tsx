import { useMovableRef } from "../lib/dialogMove.js";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BotSuggestion, StudioBot } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight, IconOpenWindow, IconSparkle, IconX } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";

const EMPTY: readonly BotSuggestion[] = [];
const STORAGE_KEY = "amo.botSuggestionPopover.v1";
const DEFAULT_WIDTH = 460;
const MIN_WIDTH = 340;
const MIN_HEIGHT = 260;

type PopoverSize = { width: number; height: number | null };

function readPopoverSize(): PopoverSize {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { width: DEFAULT_WIDTH, height: null };
    const parsed = JSON.parse(raw) as Partial<PopoverSize>;
    const width = typeof parsed.width === "number" && Number.isFinite(parsed.width) ? Math.max(MIN_WIDTH, parsed.width) : DEFAULT_WIDTH;
    const height = typeof parsed.height === "number" && Number.isFinite(parsed.height) ? Math.max(MIN_HEIGHT, parsed.height) : null;
    return { width, height };
  } catch {
    return { width: DEFAULT_WIDTH, height: null };
  }
}

function writePopoverSize(size: PopoverSize) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(size));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/** The message a suggestion sends: what to do, with what it points at. */
export function suggestionDraft(suggestion: BotSuggestion): string {
  return suggestion.links?.length ? `${suggestion.action}\n\n相关：\n${suggestion.links.join("\n")}` : suggestion.action;
}

function formatLinkEntry(entry: string): { kind: "commit" | "url" | "file"; label: string; external: boolean } {
  const commit = entry.match(/^https?:\/\/github\.com\/[^/]+\/([^/]+)\/commit\/([0-9a-f]{7,40})/iu);
  if (commit) return { kind: "commit", label: `${commit[1]} @ ${commit[2]!.slice(0, 7)}`, external: true };
  if (/^https?:\/\//iu.test(entry)) return { kind: "url", label: entry.replace(/^https?:\/\//iu, ""), external: true };
  return { kind: "file", label: entry, external: false };
}

function renderInlineCodeRefs(text: string): ReactNode {
  const parts = text.split(/([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8}:\d+(?:[–-]\d+)?)/g);
  return parts.map((part, idx) => (idx % 2 === 1 ? <code key={idx} className="bot-suggestion-inline-code">{part}</code> : part));
}

function IconChevronLeft() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m10 4-4 4 4 4" />
    </svg>
  );
}

function IconCommit() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.3" />
      <path d="M1.8 8h3.9M10.3 8h3.9" />
    </svg>
  );
}

function IconFileChip() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2h5.2L12.5 5.3V14H4z" />
      <path d="M9.2 2v3.3h3.3" />
    </svg>
  );
}

function IconExpandToggle({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 9.5h3.5V13M13 6.5H9.5V3M9.5 6.5 13.5 2.5M2.5 13.5l4-4" />
    </svg>
  ) : (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3" />
    </svg>
  );
}

/**
 * 主动发现待办 (2026-12-10; 2026-12-16 改为窄侧栏纯标题 + 左侧锚定可缩放浮层 + 采纳直接发送):
 * the 建议 section of a Bot's home page. Clicking a title opens an anchored resizable popover on the
 * conversation side; adopting marks the suggestion settled and directly starts & sends a new chat.
 */
export function BotSuggestionSection({
  link,
  bot,
  online,
  anchorContainer,
  fallbackContainer,
  onAdopt,
  children,
}: {
  link: HostLink;
  bot: StudioBot;
  online?: boolean;
  anchorContainer?: HTMLElement | null;
  fallbackContainer?: HTMLElement | null;
  onAdopt(text: string): Promise<void> | void;
  children: ReactNode;
}) {
  const [rows, , reload] = useLiveResource({
    initial: EMPTY,
    load: () => call(link, "GET /api/bots/:id/suggestions", { id: bot.id }),
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, bot.id]);
  const [busy, setBusy] = useState<string>();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [size, setSize] = useState<PopoverSize>(() => readPopoverSize());
  const [expanded, setExpanded] = useState(false);
  const [resizing, setResizing] = useState<"w" | "h" | "both" | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const movableRef = useMovableRef(cardRef, !expanded);

  const activeIndex = activeId ? rows.findIndex((entry) => entry.id === activeId) : -1;
  const active = activeIndex >= 0 ? rows[activeIndex]! : null;

  // Close popover if the selected suggestion disappears externally or when switching bots.
  useEffect(() => {
    setActiveId(null);
  }, [bot.id]);

  useEffect(() => {
    if (activeId && !rows.some((entry) => entry.id === activeId)) setActiveId(null);
  }, [activeId, rows]);

  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) {
        if (event.key === "Escape") setActiveId(null);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setActiveId(null);
      } else if (event.key === "ArrowLeft" && rows.length > 1) {
        event.preventDefault();
        const next = rows[(activeIndex - 1 + rows.length) % rows.length]!;
        setActiveId(next.id);
      } else if (event.key === "ArrowRight" && rows.length > 1) {
        event.preventDefault();
        const next = rows[(activeIndex + 1) % rows.length]!;
        setActiveId(next.id);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, activeIndex, rows]);

  async function settle(suggestion: BotSuggestion, action: "adopt" | "dismiss") {
    setBusy(suggestion.id);
    try {
      await call(link, "POST /api/bots/:id/suggestions/:suggestionId/:action", { id: bot.id, suggestionId: suggestion.id, action });
      if (action === "adopt") {
        setActiveId(null);
        await onAdopt(suggestionDraft(suggestion));
      } else {
        const remaining = rows.filter((entry) => entry.id !== suggestion.id);
        setActiveId(remaining.length ? remaining[Math.min(activeIndex, remaining.length - 1)]!.id : null);
      }
    } catch (error) {
      showToast({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(undefined);
      reload();
    }
  }

  function step(delta: number) {
    if (rows.length <= 1 || activeIndex < 0) return;
    setActiveId(rows[(activeIndex + delta + rows.length) % rows.length]!.id);
  }

  function resetSize() {
    const next: PopoverSize = { width: DEFAULT_WIDTH, height: null };
    setExpanded(false);
    setSize(next);
    writePopoverSize(next);
  }

  function startResize(mode: "w" | "h" | "both", event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const card = cardRef.current;
    const host = portalHost;
    if (!card || !host) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startRect = card.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const maxW = Math.max(MIN_WIDTH, hostRect.width - 24);
    const maxH = Math.max(MIN_HEIGHT, hostRect.height - 24);
    let latest: PopoverSize = { width: startRect.width, height: mode === "w" ? size.height : startRect.height };

    setExpanded(false);
    setResizing(mode);
    document.body.style.userSelect = "none";
    document.body.style.cursor = mode === "w" ? "ew-resize" : mode === "h" ? "ns-resize" : "nesw-resize";

    function onMove(moveEvent: MouseEvent) {
      const nextW = mode === "w" || mode === "both"
        ? Math.min(maxW, Math.max(MIN_WIDTH, startRect.width + (startX - moveEvent.clientX)))
        : latest.width;
      const nextH = mode === "h" || mode === "both"
        ? Math.min(maxH, Math.max(MIN_HEIGHT, startRect.height + (moveEvent.clientY - startY)))
        : latest.height;
      latest = { width: Math.round(nextW), height: nextH === null ? null : Math.round(nextH) };
      setSize(latest);
    }

    function onUp() {
      setResizing(null);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      writePopoverSize(latest);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    }

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // Prefer the left conversation pane so the popover anchors cleanly to the sidebar's left edge;
  // fall back to the full workspace container when the conversation pane is very narrow.
  const portalHost = (anchorContainer && anchorContainer.clientWidth >= MIN_WIDTH + 24 ? anchorContainer : fallbackContainer) ?? anchorContainer ?? null;
  const hostWidth = portalHost?.clientWidth ?? 0;
  const hostHeight = portalHost?.clientHeight ?? 0;
  const maxWidth = hostWidth > 0 ? Math.max(260, hostWidth - 24) : DEFAULT_WIDTH;
  const maxHeight = hostHeight > 0 ? Math.max(MIN_HEIGHT, hostHeight - 24) : 560;
  const popoverStyle = expanded
    ? { width: `${maxWidth}px`, height: `${maxHeight}px` }
    : {
      width: `${Math.min(Math.max(size.width, MIN_WIDTH), maxWidth)}px`,
      ...(size.height ? { height: `${Math.min(Math.max(size.height, MIN_HEIGHT), maxHeight)}px` } : { maxHeight: `${maxHeight}px` }),
    };

  const canAdopt = !busy && bot.enabled && online !== false;

  return <details className="bot-workspace-section" open={rows.length > 0 || undefined}>
    <summary><IconChevronDown />建议{!!rows.length && <span>{rows.length}</span>}</summary>
    {!!rows.length && <div className="bot-suggestion-list" role="list">
      {rows.map((suggestion) => {
        const selected = suggestion.id === active?.id;
        return <button
          key={suggestion.id}
          type="button"
          role="listitem"
          className={`bot-suggestion-row${selected ? " is-active" : ""}`}
          aria-expanded={selected}
          title={suggestion.title}
          onClick={() => setActiveId(selected ? null : suggestion.id)}
        >
          <IconSparkle />
          <span className="bot-suggestion-row-title">{suggestion.title}</span>
          <IconChevronRight />
        </button>;
      })}
    </div>}
    {children}
    {active && portalHost && createPortal(
      <div
        className="bot-suggestion-popover-layer"
        onMouseDown={(event) => { if (event.target === event.currentTarget) setActiveId(null); }}
      >
        <div
          ref={movableRef}
          role="dialog"
          aria-label={active.title}
          className={`bot-suggestion-popover${resizing ? ` is-resizing-${resizing}` : ""}`}
          style={popoverStyle}
        >
          <div className="bot-suggestion-resize-left" title="向左拖动调宽 · 双击恢复默认" onDoubleClick={resetSize} onMouseDown={(event) => startResize("w", event)} />
          <div className="bot-suggestion-resize-bottom" title="向下拖动调高" onMouseDown={(event) => startResize("h", event)} />
          <div className="bot-suggestion-resize-corner" title="拖动调整宽高" onMouseDown={(event) => startResize("both", event)}>
            <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="M2 6 6 10M2 2l8 8" />
            </svg>
          </div>

          <header className="bot-suggestion-popover-head">
            <div className="bot-suggestion-popover-title-wrap">
              <div className="bot-suggestion-popover-kicker">
                <IconSparkle />
                <span>建议详情</span>
                <time dateTime={active.updatedAt}>· {relativeTime(active.updatedAt)}</time>
              </div>
              <h3>{active.title}</h3>
            </div>
            <div className="bot-suggestion-popover-tools">
              <button type="button" className="bot-workspace-icon" aria-label={expanded ? "还原浮层大小" : "放大阅读"} title={expanded ? "还原浮层大小" : "放大阅读"} onClick={() => setExpanded((v) => !v)}>
                <IconExpandToggle expanded={expanded} />
              </button>
              <button type="button" className="bot-workspace-icon" aria-label="关闭建议详情" title="关闭 (Esc)" onClick={() => setActiveId(null)}>
                <IconX />
              </button>
            </div>
          </header>

          <div className="bot-suggestion-popover-body">
            <section className="bot-suggestion-popover-block">
              <div className="bot-suggestion-popover-label">发现原因</div>
              <p className="bot-suggestion-popover-reason">{renderInlineCodeRefs(active.reason)}</p>
            </section>

            <section className="bot-suggestion-popover-block">
              <div className="bot-suggestion-popover-label">建议做法（采纳后将直接发送给 {bot.name}）</div>
              <div className="bot-suggestion-popover-action">{active.action}</div>
            </section>

            {!!active.links?.length && <section className="bot-suggestion-popover-block">
              <div className="bot-suggestion-popover-label">相关链接</div>
              <ul className="bot-suggestion-popover-links">
                {active.links.map((entry) => {
                  const formatted = formatLinkEntry(entry);
                  const canOpen = formatted.external && !!window.amo?.openExternal;
                  return <li key={entry}>
                    {canOpen
                      ? <button type="button" className="bot-suggestion-link-chip" title={entry} onClick={() => void window.amo?.openExternal?.(entry)}>
                        <IconCommit />
                        <span>{formatted.label}</span>
                        <IconOpenWindow />
                      </button>
                      : <code className="bot-suggestion-link-chip" title={entry}>
                        {formatted.kind === "file" ? <IconFileChip /> : <IconCommit />}
                        <span>{formatted.label}</span>
                      </code>}
                  </li>;
                })}
              </ul>
            </section>}
          </div>

          <footer className="bot-suggestion-popover-foot">
            <div className="bot-suggestion-popover-pager">
              {rows.length > 1 && <>
                <button type="button" className="bot-workspace-icon" aria-label="上一条建议" title="上一条 (←)" onClick={() => step(-1)}><IconChevronLeft /></button>
                <span>{activeIndex + 1} / {rows.length}</span>
                <button type="button" className="bot-workspace-icon" aria-label="下一条建议" title="下一条 (→)" onClick={() => step(1)}><IconChevronRight /></button>
              </>}
            </div>
            <div className="bot-suggestion-popover-actions">
              <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void settle(active, "dismiss")}>忽略</button>
              <button
                type="button"
                className="btn-primary small"
                disabled={!canAdopt}
                title={!bot.enabled ? "Bot 已暂停" : online === false ? "Host 未连接" : "新建聊天并直接发送建议做法"}
                onClick={() => void settle(active, "adopt")}
              >
                {busy === active.id ? "发送中…" : "发到新聊天"}
              </button>
            </div>
          </footer>
        </div>
      </div>,
      portalHost,
    )}
  </details>;
}
