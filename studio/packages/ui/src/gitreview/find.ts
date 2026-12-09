// Ctrl+F (S14-A): finding text in the lines a view draws. It searches the data (each row's text), not the page, so it
// also finds lines in chunks the browser has not drawn yet, and the view scrolls there.

export interface FindMatch {
  /** The row (index into the texts searched). */
  row: number;
  start: number;
  end: number;
}

/** Matches beyond this are not counted (a one-letter search in a large file). */
export const FIND_MAX = 5000;

/** Every match of `query` in `texts`, row by row, left to right; none for an empty query. */
export function findMatches(texts: readonly string[], query: string, caseSensitive = false, limit = FIND_MAX): FindMatch[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), caseSensitive ? "gu" : "giu");
  const out: FindMatch[] = [];
  for (let row = 0; row < texts.length; row++) {
    for (const hit of texts[row]!.matchAll(pattern)) {
      out.push({ row, start: hit.index, end: hit.index + hit[0].length });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** The match to show first: the first one at or after `fromRow` (wrapping to the top). */
export function firstFrom(matches: readonly FindMatch[], fromRow: number): number {
  if (!matches.length) return -1;
  const i = matches.findIndex((m) => m.row >= fromRow);
  return i >= 0 ? i : 0;
}

/** The next (dir 1) or previous (-1) match, wrapping around. */
export const stepMatch = (count: number, current: number, dir: 1 | -1): number => (count ? (current + dir + count) % count : -1);

/** "第 3 / 共 12 个", "无结果", or "5000+" when the count stopped. */
export function matchLabel(count: number, current: number): string {
  if (!count) return "无结果";
  return `第 ${current + 1} / 共 ${count >= FIND_MAX ? `${FIND_MAX}+` : count} 个`;
}
