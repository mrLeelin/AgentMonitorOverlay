const normalized = (text: string) => text.normalize("NFKC").toLowerCase();
const mentionStart = /(^|[\s([{【“‘、。,.!?;:])@/gu;
const mentionEnd = /^($|[\s)\]}）】"'”’，、。；：！？!?.,:;])/u;

export function botMentionNames(text: string, names: readonly string[]): string[] {
  const source = normalized(text);
  const choices = names.map((name) => ({ name, token: normalized(name) })).sort((a, b) => b.token.length - a.token.length);
  return [...new Set([...source.matchAll(mentionStart)].flatMap((match) => {
    const start = match.index + match[0].length;
    const hit = choices.find(({ token }) => source.startsWith(token, start) && mentionEnd.test(source.slice(start + token.length, start + token.length + 1)));
    return hit ? [hit.name] : [];
  }))];
}
