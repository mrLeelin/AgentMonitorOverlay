import type { findMatches, stepMatch } from "../gitreview/find.js";

export type FrameFindCommand =
  | { type: "find"; query: string; caseSensitive: boolean }
  | { type: "find-step"; dir: 1 | -1 }
  | { type: "find-clear" };

/** Self-contained so frameDoc can run this inside the opaque-origin HTML frame. */
export function frameFind(doc: Document, match: typeof findMatches, step: typeof stepMatch, max: number, reveal: (range: Range) => void) {
  const all = "amo-find";
  const currentName = "amo-find-current";
  let ranges: Range[] = [];
  let current = -1;

  function clear() {
    ranges = [];
    current = -1;
    CSS.highlights.delete(all);
    CSS.highlights.delete(currentName);
  }

  function inFoldedDetails(el: Element) {
    for (let details = el.closest("details:not([open])"); details; details = details.parentElement?.closest("details:not([open])") ?? null) {
      const summary = [...details.children].find((child) => child.tagName === "SUMMARY");
      if (!summary?.contains(el)) return true;
    }
    return false;
  }

  function index(query: string, caseSensitive: boolean) {
    const root = doc.body;
    if (!root || !query) return;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const probe = doc.createRange();
    for (let n = walker.nextNode() as Text | null; n && ranges.length < max; n = walker.nextNode() as Text | null) {
      const el = n.parentElement;
      if (!el || el.closest("script, style, noscript, template")) continue;
      const hits = match([n.data], query, caseSensitive, max - ranges.length);
      if (!hits.length || inFoldedDetails(el) || getComputedStyle(el).visibility !== "visible") continue;
      for (const hit of hits) {
        if (hit.end > n.length) continue;
        probe.setStart(n, hit.start);
        probe.setEnd(n, hit.end);
        if ([...probe.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) ranges.push(probe.cloneRange());
      }
    }
  }

  return (command: FrameFindCommand) => {
    if (command.type === "find-clear") clear();
    else if (command.type === "find") {
      clear();
      index(command.query, command.caseSensitive);
      current = ranges.length ? 0 : -1;
      const highlight = new Highlight();
      for (const range of ranges) highlight.add(range);
      CSS.highlights.set(all, highlight);
    } else current = step(ranges.length, current, command.dir);
    const range = ranges[current];
    if (range) {
      CSS.highlights.set(currentName, new Highlight(range));
      reveal(range);
    }
    return { count: ranges.length, current };
  };
}
