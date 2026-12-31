import type { Workspace } from "@amo-studio/protocol";

/** Keep duplicate names ambiguous, but ignore a shorter name contained in a longer one. */
export function mentionedWorkspaces(workspaces: readonly Workspace[], text: string, ignoreCase = false, excludeFilenames = false): Workspace[] {
  if (ignoreCase) text = text.toLowerCase();
  const spans = workspaces.flatMap((workspace) => [workspace.name, workspace.id].filter(Boolean).flatMap((name) => {
    if (ignoreCase) name = name.toLowerCase();
    const matches: Array<{ id: string; first: number; last: number }> = [];
    for (let first = text.indexOf(name); first >= 0; first = text.indexOf(name, first + name.length)) {
      const last = first + name.length;
      // A file basename is not a workspace reference. Keep exact registered names containing dots.
      if (excludeFilenames && /^\.[\p{L}\p{N}_-]/u.test(text.slice(last, last + 3))) continue;
      if ((/[\w-]/u.test(name[0]!) && /[\w-]/u.test(text[first - 1] ?? "")) || (/^[\w-]+$/u.test(name) && /[\w-]/u.test(text[last] ?? ""))) continue;
      matches.push({ id: workspace.id, first, last });
    }
    return matches;
  }));
  return workspaces.filter((workspace) => spans.some((span) => span.id === workspace.id && !spans.some((outer) =>
    outer.first <= span.first && outer.last >= span.last && (outer.first < span.first || outer.last > span.last),
  )));
}
