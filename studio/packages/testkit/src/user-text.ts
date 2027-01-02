/** The wire keeps the Host's last, separate context block for inspection. Scripts echo only the actual
 * composer input. Preserve a literal marker typed by the person, even if it is the whole message. */
export function userTextParts(content: unknown[]): string[] {
  const parts = content.map(part => part && typeof part === "object" && "text" in part ? String(part.text) : "");
  const last = parts.at(-1);
  if (parts.length > 1 && last?.startsWith("[AMO_BOT_CONTEXT]\n\n") && last.endsWith("\n\n[/AMO_BOT_CONTEXT]")) parts.pop();
  return parts;
}
