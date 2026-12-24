import { randomUUID } from "node:crypto";
import { BOT_LESSON_OPEN_LIMIT, type BotLesson, type Id, type Practice } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";

const lessonsKey = (botId: string) => `bots.lessons:${botId}`;
export const practiceKey = (botId: string, workspaceId: string) => `bots.practices:${botId}:${workspaceId}`;
/** An adopted or dismissed lesson is kept this long, so the same promotion is not suggested again at once. */
export const BOT_LESSON_MEMORY_MS = 14 * 86_400_000;
const KEPT_LIMIT = 100;
const MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const HEADING = /^#{1,6}\s/u;

/** Fold prose only. Operators, paths, code names and version separators carry meaning. */
export function lessonKey(line: string): string {
  const raw = line.replace(MARKER, "").trim();
  const prose = raw.replace(/([^\s.!])[。.!！]$/u, "$1");
  if (/[^\p{L}\p{N}\s，,：:。]/u.test(prose) || /[a-z][A-Z]/.test(prose) && !prose.includes(" ")) return prose;
  return prose.replace(/\s+/gu, " ").toLowerCase();
}

// Only compare opposite constraints with the same subject, threshold and remaining text.
function constraint(line: string, opposite = false) {
  const key = lessonKey(line);
  const comparison = /^(.*?)\s*(<=|>=|<|>|≤|≥)\s*(\d.*)$/u.exec(key);
  if (comparison) return JSON.stringify(["comparison", comparison[1], /[<≤]/.test(comparison[2]!) !== opposite, comparison[3]]);
  const rule = /^(.*?)(禁止|不要|不得|不允许|必须|允许|始终)(.+)$/u.exec(key);
  if (rule) return JSON.stringify(["rule", rule[1], /禁止|不要|不得|不允许/.test(rule[2]!) !== opposite, rule[3]]);
}

export function lessonConflicts(before: string, text: string) {
  const lines = lessonLines(text);
  const incoming = new Set(lines.map(line => constraint(line, true)).filter(Boolean));
  const conflicts: { line: string; source: string }[] = [];
  let source = "旧笔记 · 未记录来源";
  for (const line of before.split(/\r?\n/u)) {
    if (HEADING.test(line)) source = line.replace(HEADING, "");
    else if (incoming.has(constraint(line))) conflicts.push({ line, source });
  }
  return conflicts;
}

export function reviseNote(before: string, text: string, resolution?: string) {
  const conflicts = lessonConflicts(before, text);
  if (!conflicts.length) return before;
  if (resolution === "keep") return before;
  if (resolution !== "replace") throw new HostError("conflict", "与原规则可能冲突，请核对后选择保留或替换。");
  const remove = new Set(conflicts.map(c => c.line));
  return before.split(/(?<=\n)/u).filter(line => !remove.has(line.replace(/\r?\n$/u, ""))).join("");
}

/** A lesson as note lines: each non-empty line once, its list marker dropped. */
export function lessonLines(text: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(MARKER, "").trim();
    const key = lessonKey(line);
    if (!line || !key || seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
  }
  return lines;
}

/** The keys of a note's lines, headings left out. */
export function noteKeys(text: string): Set<string> {
  return new Set(text.split(/\r?\n/u).filter((line) => !HEADING.test(line)).map(lessonKey).filter(Boolean));
}

export function localDay(at = new Date()): string {
  return [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

/**
 * Append the lines the note does not have yet under `heading` (not repeated when it is the note's last heading), in
 * the note's own line endings, the same way 记忆整理 appends to MEMORY.md (memory.ts).
 */
export function appendLines(before: string, heading: string, lines: readonly string[]): { after: string; added: string[] } {
  const known = noteKeys(before);
  const added = lines.filter((line) => !known.has(lessonKey(line)));
  if (!added.length) return { after: before, added };
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  const lastHeading = before.split(/\r?\n/u).findLast((line) => HEADING.test(line));
  const separator = before && !before.endsWith(newline) ? newline : "";
  const section = lastHeading === heading ? "" : `${before ? newline : ""}${heading}${newline}${newline}`;
  return { after: `${before}${separator}${section}${added.map((line) => `- ${line}${newline}`).join("")}`, added };
}

type NewLesson = Omit<BotLesson, "id" | "botId" | "status" | "createdAt" | "updatedAt">;

/**
 * 待确认经验 (Bot 持卡 step 5b, 2026-12-11): per Bot in the kv table like the suggestions. A lesson from a delivery is
 * always kept (the person accepted it; dropping it would lose it). A promotion is only a suggestion: it is not added
 * again while the same line waits or was handled in the last two weeks, nor once BOT_LESSON_OPEN_LIMIT lessons wait.
 */
export class BotLessons {
  constructor(private readonly store: Store, private readonly changed: () => void) {}

  /** `strict` refuses a damaged record instead of reading it as empty, so the next write does not wipe it. */
  private read(botId: Id, strict = false): BotLesson[] {
    const row = this.store.getKv(lessonsKey(botId));
    if (!row) return [];
    try {
      const list = JSON.parse(row.value) as unknown;
      if (Array.isArray(list)) return list as BotLesson[];
    } catch { /* reported below */ }
    if (strict) throw new HostError("conflict", "这个 Bot 的待确认经验记录已损坏，暂时不能写入。");
    return [];
  }

  private write(botId: Id, list: BotLesson[], now: number): void {
    const byUpdate = (a: BotLesson, b: BotLesson) => b.updatedAt.localeCompare(a.updatedAt);
    const open = list.filter((entry) => entry.status === "open").sort(byUpdate);
    const handled = list.filter((entry) => entry.status !== "open" && now - Date.parse(entry.updatedAt) < BOT_LESSON_MEMORY_MS).sort(byUpdate);
    const kept = [...open, ...handled.slice(0, Math.max(0, KEPT_LIMIT - open.length))];
    if (kept.length) this.store.setKv(lessonsKey(botId), JSON.stringify(kept));
    else this.store.deleteKv(lessonsKey(botId));
    this.changed();
  }

  /** Waiting lessons, newest first. */
  list(botId: Id): BotLesson[] {
    return this.read(botId).filter((entry) => entry.status === "open").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  add(botId: Id, entry: NewLesson, now = Date.now()): BotLesson | undefined {
    const list = this.read(botId, true);
    if (entry.kind === "promote") {
      const key = lessonKey(entry.text);
      const known = list.some((lesson) => lesson.kind === "promote" && lessonKey(lesson.text) === key && (lesson.status === "open" || now - Date.parse(lesson.updatedAt) < BOT_LESSON_MEMORY_MS));
      if (known || list.filter((lesson) => lesson.status === "open").length >= BOT_LESSON_OPEN_LIMIT) return undefined;
    } else if (entry.resultId && list.some((lesson) => lesson.resultId === entry.resultId && lesson.kind === entry.kind)) {
      return undefined;
    }
    const at = new Date(now).toISOString();
    const lesson: BotLesson = { id: randomUUID(), botId, ...entry, status: "open", createdAt: at, updatedAt: at };
    this.write(botId, [lesson, ...list], now);
    return lesson;
  }

  /** Adopt (after `apply` wrote it) or dismiss a waiting lesson; one already handled is refused, so it is not written twice. */
  settle(botId: Id, id: Id, action: string, apply: (lesson: BotLesson) => void, now = Date.now()): BotLesson {
    if (action !== "adopt" && action !== "dismiss") throw new HostError("not_found", "没有这个操作。");
    const list = this.read(botId, true);
    const lesson = list.find((entry) => entry.id === id);
    if (!lesson) throw new HostError("not_found", "这条经验已不存在。");
    if (lesson.status !== "open") throw new HostError("conflict", `这条经验已经${lesson.status === "adopted" ? "写入" : "丢掉"}过了。`);
    if (action === "adopt") apply(lesson);
    Object.assign(lesson, { status: action === "adopt" ? "adopted" : "dismissed", updatedAt: new Date(now).toISOString() });
    // Applying a project lesson may itself enqueue a promotion. Preserve that new entry.
    this.write(botId, this.read(botId, true).map(row => row.id === id ? lesson : row), now);
    return lesson;
  }

  // An old delivery may repeat a line the person has since corrected or disabled.
  automaticProjectLesson(botId: Id, workspaceId: Id, text: string): string {
    const row = this.store.getKv(practiceKey(botId, workspaceId));
    if (!row) return text;
    const ignored = new Set<string>();
    for (const rule of JSON.parse(row.value) as Practice[]) {
      if (rule.personal || !rule.enabled) ignored.add(lessonKey(rule.text));
      for (const past of rule.history) ignored.add(lessonKey(past.text));
    }
    return text.split(/\r?\n/u).filter(line => !ignored.has(lessonKey(line))).join("\n").trim();
  }

  clear(botId: Id): void {
    this.store.deleteKv(lessonsKey(botId));
    for (const row of this.store.listKv("bots.practices:" + botId + ":")) this.store.deleteKv(row.key);
    for (const row of this.store.listKv("bots.lessonHistory:" + botId + ":")) this.store.deleteKv(row.key);
  }
}
