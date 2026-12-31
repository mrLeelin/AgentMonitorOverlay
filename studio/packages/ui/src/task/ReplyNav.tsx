import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SessionItem } from "@amo-studio/protocol";
import { pinScroll } from "../lib/scrollPin.js";
import type { SelectionAnchor } from "../lib/selection.js";
import { buildReplyPreviews, replyBookmarkAnchor, tickVisual, type ReplyPreview } from "./replyNavModel.js";

// Vertical timeline rail for jumping between agent replies of the open session (2026-12-26).
// Hovering expands bars in a fisheye curve and opens a preview card with the user's prompt,
// reply excerpt, and optional bookmark action. Alt+↑ / Alt+↓ remain available.

const EDGE = 12;

interface ReplyPosition {
  index: number;
  ids: string[];
  visibleRange: [number, number] | null;
}

function replies(scroller: HTMLElement): HTMLElement[] {
  return [...scroller.querySelectorAll<HTMLElement>("[data-item-type='agent']")];
}

function currentIndex(scroller: HTMLElement, list: HTMLElement[]): number {
  const box = scroller.getBoundingClientRect();
  const top = box.top + EDGE + 1;
  // Replies are in order down the page: the last one at or above the edge by halving (2026-10-20: every reply was
  // measured on every scroll event, laying out the turns the browser could skip).
  let lo = 0;
  let hi = list.length - 1;
  let index = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.getBoundingClientRect().top <= top) {
      index = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // Above the first reply (e.g. its question is showing): the first reply counts as current once it is visible.
  if (index < 0 && list[0] && list[0].getBoundingClientRect().top < box.bottom) index = 0;
  // At the bottom the last reply may never reach the top edge; once it is visible it is the current one.
  const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
  const last = list.at(-1);
  if (atBottom && last && last.getBoundingClientRect().top < box.bottom) index = list.length - 1;
  return index;
}

/** Finds the contiguous range of replies intersecting the viewport, checking outward from `anchor` in O(visible). */
function visibleReplyRange(scroller: HTMLElement, list: HTMLElement[], anchor: number): [number, number] | null {
  if (anchor < 0 || anchor >= list.length) return null;
  const box = scroller.getBoundingClientRect();
  let first = anchor;
  let last = anchor;
  while (first > 0 && list[first - 1]!.getBoundingClientRect().bottom > box.top + 4) first -= 1;
  while (last < list.length - 1 && list[last + 1]!.getBoundingClientRect().top < box.bottom - 4) last += 1;
  return [first, last];
}

function samePosition(a: ReplyPosition, b: ReplyPosition): boolean {
  if (a.index !== b.index || a.ids.length !== b.ids.length) return false;
  if ((a.visibleRange?.[0] ?? -1) !== (b.visibleRange?.[0] ?? -1)) return false;
  if ((a.visibleRange?.[1] ?? -1) !== (b.visibleRange?.[1] ?? -1)) return false;
  for (let i = 0; i < a.ids.length; i += 1) {
    if (a.ids[i] !== b.ids[i]) return false;
  }
  return true;
}

const flashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
export function flash(el: HTMLElement): void {
  clearTimeout(flashTimers.get(el));
  el.classList.remove("md-flash");
  void el.offsetWidth; // restart the animation
  el.classList.add("md-flash");
  flashTimers.set(el, setTimeout(() => {
    el.classList.remove("md-flash");
    flashTimers.delete(el);
  }, 1600));
}

export function ReplyNav({
  scroller,
  items,
  onBookmark,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  items: readonly SessionItem[];
  onBookmark?: (anchor: SelectionAnchor) => void;
}) {
  const [position, setPosition] = useState<ReplyPosition>({ index: -1, ids: [], visibleRange: null });
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [anchorY, setAnchorY] = useState(0);
  const navRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);

  const previews = useMemo(() => buildReplyPreviews(items), [items]);

  const refresh = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const list = replies(el);
    const index = currentIndex(el, list);
    const visibleRange = visibleReplyRange(el, list, index);
    const ids = list.map((node, i) => node.dataset.itemId ?? `reply-${i}`);
    const next: ReplyPosition = { index, ids, visibleRange };
    setPosition((prev) => (samePosition(prev, next) ? prev : next));
  }, [scroller]);

  // Scrolling: at most once a frame.
  const frame = useRef(0);
  const onScroll = useCallback(() => {
    frame.current ||= requestAnimationFrame(() => {
      frame.current = 0;
      refresh();
    });
  }, [refresh]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const jumpTo = useCallback(
    (targetIndex: number) => {
      const el = scroller.current;
      if (!el) return;
      const list = replies(el);
      if (!list.length) return;
      const target = Math.max(0, Math.min(list.length - 1, targetIndex));
      const node = list[target]!;
      // Kept there while the turns it brings into view take their height (lib/scrollPin; 2026-10-20 a jump up four
      // replies ended 2,900px off and the next one went nowhere).
      pinScroll(el, () => node.getBoundingClientRect().top - el.getBoundingClientRect().top - EDGE);
      flash(node);
      refresh();
    },
    [scroller, refresh],
  );

  const jump = useCallback(
    (delta: 1 | -1) => {
      const el = scroller.current;
      if (!el) return;
      const list = replies(el);
      if (!list.length) return;
      const now = currentIndex(el, list);
      // Going up from inside a long reply first returns to that reply's own top.
      const nowTop = now >= 0 ? list[now]!.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
      const target = delta > 0 ? now + 1 : nowTop < -EDGE ? now : now - 1;
      jumpTo(target);
    },
    [scroller, jumpTo],
  );

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    refresh();
    el.addEventListener("scroll", onScroll, { passive: true });
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      jump(e.key === "ArrowDown" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("keydown", onKey);
    };
  }, [scroller, refresh, onScroll, jump]);

  useEffect(refresh, [items.length, refresh]);

  const total = position.ids.length;
  const activeHovered = hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < total ? hoveredIndex : null;

  const hoveredEntry: ReplyPreview | null = useMemo(() => {
    if (activeHovered === null) return null;
    const id = position.ids[activeHovered]!;
    const known = previews.get(id);
    if (known) return known;
    return { itemId: id, title: `第 ${activeHovered + 1} 条回复`, lines: [], truncated: false, markdown: "" };
  }, [activeHovered, position.ids, previews]);

  const bookmarkAnchor = useMemo(
    () => (hoveredEntry && onBookmark ? replyBookmarkAnchor(hoveredEntry.itemId, hoveredEntry.markdown) : null),
    [hoveredEntry, onBookmark],
  );

  if (total < 2) return null;

  const compact = total > 24;

  const activateHover = (index: number, target: HTMLElement) => {
    const scrollTop = railRef.current?.scrollTop ?? 0;
    let y = target.offsetTop + target.offsetHeight / 2 - scrollTop;
    const navRect = navRef.current?.getBoundingClientRect();
    const wrapRect = navRef.current?.closest(".thread-wrap")?.getBoundingClientRect();
    if (navRect && wrapRect) {
      const margin = 76;
      const minY = wrapRect.top + margin - navRect.top;
      const maxY = wrapRect.bottom - margin - navRect.top;
      if (minY <= maxY) y = Math.max(minY, Math.min(maxY, y));
    }
    setAnchorY(y);
    setHoveredIndex(index);
  };

  return (
    <div
      ref={navRef}
      className="reply-nav"
      role="navigation"
      aria-label="回复跳转"
      data-hovered={activeHovered !== null || undefined}
      onMouseLeave={() => setHoveredIndex(null)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoveredIndex(null);
      }}
    >
      <span className="reply-pos-sr" data-testid="reply-position">
        {position.index + 1} / {total}
      </span>
      <div className="reply-nav-rail" ref={railRef} data-compact={compact || undefined}>
        {position.ids.map((id, i) => {
          const visual = tickVisual(i, activeHovered, position.index, position.visibleRange);
          const label = previews.get(id)?.title ?? `第 ${i + 1} 条回复`;
          return (
            <button
              key={`${id}-${i}`}
              type="button"
              className="reply-nav-tick"
              data-testid="reply-nav-tick"
              data-index={i}
              data-tone={visual.tone}
              aria-label={`跳到第 ${i + 1} 条回复：${label}`}
              aria-current={i === position.index ? "true" : undefined}
              onMouseEnter={(e) => activateHover(i, e.currentTarget)}
              onFocus={(e) => activateHover(i, e.currentTarget)}
              onClick={() => jumpTo(i)}
            >
              <span className="reply-nav-bar" style={{ width: `${visual.width}px` }} aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {activeHovered !== null && hoveredEntry && (
        <div className="reply-nav-preview-wrap" style={{ top: `${anchorY}px` }}>
          <div
            className="reply-nav-preview"
            data-testid="reply-nav-preview"
            role="button"
            tabIndex={-1}
            onClick={() => jumpTo(activeHovered)}
          >
            <div className="reply-nav-preview-head">
              <div className="reply-nav-preview-title">{hoveredEntry.title}</div>
              {bookmarkAnchor && onBookmark && (
                <button
                  type="button"
                  className="reply-nav-bookmark"
                  aria-label="加入书签"
                  title="加入书签"
                  onClick={(e) => {
                    e.stopPropagation();
                    onBookmark(bookmarkAnchor);
                  }}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 10.6l-4.5 2.9V3a.5.5 0 0 1 .5-.5Z" />
                  </svg>
                </button>
              )}
            </div>
            {hoveredEntry.lines.length > 0 && (
              <div className="reply-nav-preview-body">
                {hoveredEntry.lines.map((line, idx) => {
                  const isLast = idx === hoveredEntry.lines.length - 1;
                  const suffix = isLast && hoveredEntry.truncated && !line.endsWith("…") ? " ..." : "";
                  return (
                    <div key={idx} className="reply-nav-preview-line">
                      {line}
                      {suffix}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
