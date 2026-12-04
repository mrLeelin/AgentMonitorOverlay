/** The edit for a line break at the end of a numbered item, if there is one. */
export function numberedListBreak(text: string, start: number, end: number): { from: number; text: string } | undefined {
  if (start === 0 || start !== end || (end < text.length && text[end] !== "\n")) return;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const item = /^([ \t]*)(\d{1,9})\.[ \t]+(.*)$/.exec(text.slice(lineStart, start));
  if (!item) return;
  if (!item[3]!.trim()) return { from: lineStart, text: "" };
  const number = item[2]!;
  return { from: start, text: `\n${item[1]}${String(Number(number) + 1).padStart(number.length, "0")}. ` };
}
