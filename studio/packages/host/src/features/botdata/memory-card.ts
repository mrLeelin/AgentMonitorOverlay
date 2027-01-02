import { lessonKey } from "./lessons.js";
import { sharedNote } from "../../core/memory-privacy.js";
import { matchPreview, rankMemory, type MemoryDocument } from "./memory-rank.js";

// A query changes only the optional supplement. Keep the identity block stable across turns.
const personalLimit = 300;
const supplementLimit = 499;
const projectLimit = 300;

type Line = { section: number; heading: string; text: string; automatic: boolean; resident:boolean; order: number };

function lines(memory: string) {
  const unique = new Map<string, Line>();
  let order = 0;
  for (const [index, section] of memory.split(/(?=^#{1,6} )/m).entries()) {
    const body = section.split(/\r?\n/u).filter(line => line.trim());
    const heading = body.length > 1 && /^#{1,6} .{1,80}$/u.test(body[0]!) ? body.shift()! : "";
    const automatic = /^## (?:自动整理|常驻约定) · \d{4}-\d{2}-\d{2}$/u.test(heading) && body.every(line => line.startsWith("- "));
    const resident = automatic && heading.startsWith("## 常驻约定 · ");
    for (const text of body) {
      const key = lessonKey(text) || text;
      const previous=unique.get(key);
      if (automatic && previous && (!previous.automatic || previous.resident && !resident)) continue;
      unique.set(key, { section: index, heading, text, automatic, resident, order: order++ });
    }
  }
  return [...unique.values()];
}

// Keep typed settings and explicit decisions ahead of machine history. Never promote
// a fragment of a long instruction by cutting off its final condition.
function core(line: Line) {
  if (/^## 本人指定/u.test(line.heading)) return 3;
  if (!line.automatic) return 2;
  return line.resident ? 1 : 0;
}

function pick(candidates: Line[], limit: number, personal: boolean) {
  const ranked = [...candidates].sort((a,b)=>(personal ? core(b)-core(a) : 0) || b.order-a.order);
  const selected = new Set<Line>();
  const sections = new Set<number>();
  let remaining = limit + 1;
  for (const line of ranked) {
    if (personal && !core(line)) continue;
    const cost = line.text.length + 1 + (line.heading && !sections.has(line.section) ? line.heading.length + 1 : 0);
    if (cost > remaining) continue;
    selected.add(line);
    sections.add(line.section);
    remaining -= cost;
  }
  const output: string[] = [];
  let previous: number | undefined;
  for (const line of [...selected].sort((a, b) => a.order - b.order)) {
    if (line.heading && previous !== line.section) output.push(line.heading);
    previous = line.section;
    output.push(line.text);
  }
  return { text: output.join("\n"), selected };
}

export function memoryEntries(memory: string, source: string, omit?: "personal"): MemoryDocument[] {
  const all = lines(memory);
  const selected = omit && pick(all,personalLimit,true).selected;
  return all.filter(line=>!selected?.has(line)).sort((a,b)=>b.order-a.order).map(line=>({
    source, text: line.heading ? line.heading + "\n" + line.text : line.text,
    keywords: line.heading.replace(/^## (自动整理|常驻约定|本人指定) · .+$/u,"") + "\n" + line.text,
    date: line.heading.match(/\d{4}-\d{2}-\d{2}/u)?.[0],
    importance: /^## 本人指定/u.test(line.heading) ? 0.25 : line.automatic ? 0 : 0.1,
  }));
}

// Bounded even if many entries share the same keyword. Do not split a second long hit to fill a short gap.
export function supplementalText(matches: ReturnType<typeof rankMemory>, limit = supplementLimit) {
  const output = new Set<string>();
  let remaining = limit;
  for (const {doc,key} of matches) {
    const text = matchPreview(doc.text,key,limit);
    if (output.has(text) || text.length > remaining) continue;
    output.add(text);
    remaining -= text.length + 1;
    if (output.size === 3 || remaining < 1) break;
  }
  return [...output].join("\n");
}

export function cardMemory(memory: string, query?: string) {
  memory=sharedNote(memory,true);
  if (memory.length <= personalLimit && !memory.includes("## 自动整理")) return memory.trim();
  const stable = pick(lines(memory),personalLimit,true).text;
  return [stable,query && selectAdditionalMemory(memory,query)].filter(Boolean).join("\n");
}

export function selectAdditionalMemory(memory: string, query: string) {
  if (!query.trim()) return "";
  return supplementalText(rankMemory(memoryEntries(memory,"个人记忆","personal"),query));
}

export function selectProjectNote(note: string, available = projectLimit) {
  note=sharedNote(note);
  const limit = Math.min(available,projectLimit);
  if (note.length <= limit) return note.trim();
  return pick(lines(note),limit,false).text;
}
