/** The caller constructs the permitted corpus first. No persistent index or cross-bot document statistics. */
export interface MemoryDocument {
  source: string;
  text: string;
  /** Searchable words for a structured excerpt, without its field names or boilerplate. */
  keywords?: string;
  importance?: number;
  date?: string;
}

const noise = /(?:请问|帮我|给我|看看|这个|那个|一下|可以|怎么|什么|我们|刚才|刚刚|之前|还有|讨论|能不能|是不是|如果|项目|方案|群里|群聊|刚说|说了|记得|记忆|查询|如何|需要|多少|要求|知道|有没有|时候|上次|关于|应该|已经|现在|告诉我|的事|的内容)|\b(?:a|an|and|are|for|from|have|how|in|is|it|of|on|our|the|to|was|we|what|where|with|you)\b/giu;

// Adjacent Han pairs work without a dictionary. Keep code identifiers and their components searchable.
function* terms(input: string, single = false) {
  for (const [word] of input.normalize("NFKC").toLowerCase().matchAll(/\p{Script=Han}+|[a-z0-9][a-z0-9_+#-]*/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      if (single) yield* chars;
      else for (let i=1;i<chars.length;i++) yield chars[i-1]! + chars[i]!;
    } else {
      if (single || word.length > 1) yield word;
      if (/[_-]/u.test(word)) for (const part of word.split(/[_-]+/u)) if (part.length > 1) yield part;
    }
  }
}

export function rankMemory<T extends MemoryDocument>(documents: T[], query: string, mode: "auto" | "search" = "auto") {
  const normalized = query.normalize("NFKC").trim();
  const single = mode === "search" && Array.from(normalized).length === 1;
  const wanted = new Set(terms(mode === "search" ? normalized : normalized.replace(noise," "),single));
  if (!wanted.size || !documents.length) return [];
  const frequencies = new Map<string,number>();
  let total = 0;
  const matches = documents.flatMap(doc => {
    const counts = new Map<string,number>();
    let length = 0;
    for (const term of terms(doc.keywords ?? doc.text,single)) {
      length++;
      if (wanted.has(term)) counts.set(term,(counts.get(term) ?? 0) + 1);
    }
    total += length;
    if (!counts.size) return [];
    for (const term of counts.keys()) frequencies.set(term,(frequencies.get(term) ?? 0) + 1);
    return [{ doc, counts, length }];
  });
  const mean = total / documents.length;
  const now = Date.now();
  // BM25 with bounded tie-breakers. Age or a high priority alone can never make an unrelated entry match.
  const k1 = 1.2, b = 0.75;
  return matches.map(({doc,counts,length}) => {
    const normalization = k1 * (1 - b + b * length / mean);
    let score = 0, best = 0, key = "";
    for (const [term,count] of counts) {
      const df = frequencies.get(term)!;
      const idf = Math.log1p((documents.length - df + 0.5) / (df + 0.5));
      const part = idf * count * (k1 + 1) / (count + normalization);
      score += part;
      if (part > best) { best = part; key = term; }
    }
    const time = doc.date ? Date.parse(doc.date) : NaN;
    const days = Math.max(0,now - time) / 86_400_000;
    const freshness = Number.isFinite(days) ? 0.12 / (1 + days / 30) : 0;
    return {doc, key, score:score * (1 + freshness + (doc.importance ?? 0))};
  }).sort((a,b)=>b.score-a.score);
}

/** Prefer a whole matching passage. Always mark omitted text, including when the hit is late in a long line. */
export function matchPreview(text: string, term: string, limit: number) {
  if (text.length <= limit) return text;
  const position = text.normalize("NFKC").toLowerCase().indexOf(term);
  const start = Math.max(0,Math.min(position - Math.floor(limit / 3),text.length - limit + 2));
  const part = text.slice(start,start + limit - 2).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu,"");
  return (start ? "…" : "") + part + (start + limit - 2 < text.length ? "…" : "");
}
