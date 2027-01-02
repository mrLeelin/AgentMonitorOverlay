const normalized = (text: string) => text.normalize("NFKC").toLowerCase();
const mentionStart = /(^|[\s([{【“‘、。,.!?;:])@/gu;
const mentionEnd = /^($|[\s)\]}）】"'”’，、。；：！？!?.,:;])/u;

/** An address is a leading list of @names on the first line. A mention in the body is not an address. */
export function botMentionNames(text: string, names: readonly string[], scope: "anywhere" | "address" = "anywhere"): string[] {
  const source = normalized(text);
  const choices = names.map((name) => ({ name, token: normalized(name) })).sort((a, b) => b.token.length - a.token.length);
  const found = new Set<string>();
  let end = 0;
  for (const match of source.matchAll(mentionStart)) {
    const start = match.index + match[0].length;
    if (scope === "address" && /[^ \t]/u.test(source.slice(end, start - 1))) break;
    const hit = choices.find(({ token }) => source.startsWith(token, start) && mentionEnd.test(source.slice(start + token.length, start + token.length + 1)));
    if (hit) {
      found.add(hit.name);
      end = start + hit.token.length;
    } else if (scope === "address") break;
  }
  return [...found];
}
