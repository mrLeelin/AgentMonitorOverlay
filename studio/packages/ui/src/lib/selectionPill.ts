import { useLayoutEffect, type DependencyList, type RefObject } from "react";

/**
 * One selection block per list that slides to the current row on a spring (苹果方向, 2026-12-11), instead of each row
 * painting its own background. Under `root`, each element matching `lists` gets `data-pill` and --pill-x/y/w/h for the
 * row matching `current` inside it; styles/motion.css draws the block as that list's ::before. A list with no current
 * row (or one that is hidden) has no block. The first placement does not animate (`data-pill="new"`), later ones do.
 */
export function useSelectionPill(root: RefObject<HTMLElement | null>, lists: string, current: string, deps: DependencyList = []): void {
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let frame = 0;
    const place = () => {
      frame = 0;
      const boxes = el.matches(lists) ? [el] : [...el.querySelectorAll<HTMLElement>(lists)];
      for (const box of boxes) {
        const row = box.querySelector<HTMLElement>(current);
        if (!row || !row.getClientRects().length) {
          box.removeAttribute("data-pill");
          continue;
        }
        const b = box.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        box.style.setProperty("--pill-x", `${r.left - b.left + box.scrollLeft - box.clientLeft}px`);
        box.style.setProperty("--pill-y", `${r.top - b.top + box.scrollTop - box.clientTop}px`);
        box.style.setProperty("--pill-w", `${r.width}px`);
        box.style.setProperty("--pill-h", `${r.height}px`);
        if (!box.hasAttribute("data-pill")) {
          box.setAttribute("data-pill", "new");
          requestAnimationFrame(() => { if (box.getAttribute("data-pill") === "new") box.setAttribute("data-pill", "on"); });
        }
      }
    };
    const later = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    const changes = new MutationObserver(later);
    changes.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "aria-selected", "class", "hidden"] });
    const sizes = new ResizeObserver(later);
    sizes.observe(el);
    return () => {
      changes.disconnect();
      sizes.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, deps);
}
