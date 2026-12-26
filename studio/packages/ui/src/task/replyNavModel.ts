import { splitAnnotationRefs, splitHandoffContext, splitRoleUpdate, type SessionItem } from "@amo-studio/protocol";
import { contextAround, type SelectionAnchor } from "../lib/selection.js";

// Pure preview & fisheye-rail helpers for ReplyNav (2026-12-26).

export interface ReplyPreview {
  itemId: string;
  title: string;
  lines: string[];
  truncated: boolean;
  markdown: string;
}

export type TickTone = "hovered" | "active" | "visible" | "near" | "dim";

export interface TickVisual {
  width: number;
  tone: TickTone;
}

const MAX_PREVIEW_LINES = 3;
const MAX_LINE_CHARS = 120;
const MAX_BOOKMARK_QUOTE = 160;

/** Strips lightweight markdown syntax so a preview line reads cleanly as plain text. */
function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,!?;:，。！？；：])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extracts up to `MAX_PREVIEW_LINES` readable lines from an agent reply's markdown. */
export function extractReplyLines(markdown: string): { lines: string[]; truncated: boolean } {
  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  let inCodeFence = false;
  let truncated = false;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;

    let text: string;
    if (inCodeFence) {
      text = trimmed;
    } else if (/^[-*+]\s+/.test(trimmed)) {
      const body = stripInlineMarkdown(trimmed.replace(/^[-*+]\s+/, ""));
      if (!body) continue;
      text = `• ${body}`;
    } else if (/^\d+[.)]\s+/.test(trimmed)) {
      text = stripInlineMarkdown(trimmed);
    } else if (/^#{1,6}\s+/.test(trimmed)) {
      text = stripInlineMarkdown(trimmed.replace(/^#{1,6}\s+/, ""));
    } else if (/^>\s*/.test(trimmed)) {
      text = stripInlineMarkdown(trimmed.replace(/^>\s*/, ""));
    } else if (/^\|.*\|$/.test(trimmed)) {
      // Skip markdown table divider rows like | --- | --- |
      if (/^\|[\s:|-]+\|$/.test(trimmed)) continue;
      text = stripInlineMarkdown(trimmed.replace(/^\|+|\|+$/g, "").replace(/\s*\|\s*/g, " · "));
    } else {
      text = stripInlineMarkdown(trimmed);
    }

    if (!text) continue;
    if (lines.length >= MAX_PREVIEW_LINES) {
      truncated = true;
      break;
    }
    if (text.length > MAX_LINE_CHARS) {
      lines.push(`${text.slice(0, MAX_LINE_CHARS - 1)}…`);
      truncated = true;
    } else {
      lines.push(text);
    }
  }

  return { lines, truncated };
}

/** Extracts the human-readable headline from a user message. */
export function extractUserTitle(text: string): string {
  const cleaned = splitAnnotationRefs(splitRoleUpdate(splitHandoffContext(text).text).text).text;
  for (const raw of cleaned.replace(/\r\n/g, "\n").split("\n")) {
    const line = stripInlineMarkdown(raw);
    if (line) return line;
  }
  return "";
}

/** Pairs every agent reply item with its preceding user prompt title and reply excerpt. */
export function buildReplyPreviews(items: readonly SessionItem[]): ReadonlyMap<string, ReplyPreview> {
  const map = new Map<string, ReplyPreview>();
  let lastUserTitle = "";
  let agentOrder = 0;

  for (const item of items) {
    if (item.type === "user") {
      const title = extractUserTitle(item.text);
      if (title) lastUserTitle = title;
      continue;
    }
    if (item.type !== "agent") continue;
    agentOrder += 1;
    const { lines, truncated } = extractReplyLines(item.markdown);
    let title = lastUserTitle;
    let bodyLines = lines;
    if (!title) {
      if (lines.length > 0) {
        title = lines[0]!.replace(/^•\s*/, "");
        bodyLines = lines.slice(1);
      } else {
        title = `第 ${agentOrder} 条回复`;
      }
    }
    map.set(item.id, { itemId: item.id, title, lines: bodyLines, truncated, markdown: item.markdown });
  }

  return map;
}

/** Builds a bookmark SelectionAnchor pointing at the opening meaningful passage of an agent reply. */
export function replyBookmarkAnchor(itemId: string, markdown: string): SelectionAnchor | null {
  const src = markdown.replace(/\r\n/g, "\n");
  const match = /\S/.exec(src);
  if (!match) return null;
  const start = match.index;
  const paragraphEnd = src.indexOf("\n\n", start);
  const rawEnd = paragraphEnd >= 0 ? Math.min(paragraphEnd, start + MAX_BOOKMARK_QUOTE) : Math.min(src.length, start + MAX_BOOKMARK_QUOTE);
  const quote = src.slice(start, rawEnd).trim();
  if (!quote) return null;
  const end = start + quote.length;
  return { itemId, quote, start, end, ...contextAround(src, start, end) };
}

/** Computes a tick bar's pixel width and visual tone for resting and fisheye-hover states. */
export function tickVisual(
  index: number,
  hoveredIndex: number | null,
  activeIndex: number,
  visibleRange: readonly [number, number] | null,
): TickVisual {
  if (hoveredIndex === null) {
    if (index === activeIndex) return { width: 6, tone: "active" };
    if (visibleRange && index >= visibleRange[0] && index <= visibleRange[1]) return { width: 6, tone: "visible" };
    return { width: 6, tone: "dim" };
  }
  const dist = Math.abs(index - hoveredIndex);
  const width = dist === 0 ? 24 : dist === 1 ? 16 : dist === 2 ? 12 : dist === 3 ? 8 : 6;
  const tone: TickTone = dist === 0 ? "hovered" : index === activeIndex ? "active" : dist === 1 ? "near" : "dim";
  return { width, tone };
}
