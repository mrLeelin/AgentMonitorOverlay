import { activeWorkSession, recordedFileEdits, type Session, type WorkActivity } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

function fileName(path?: string) {
  const name = path?.split(/[\\/]/).at(-1);
  return name && /^[\p{L}\p{N}_.() -]{1,120}$/u.test(name) ? name : undefined;
}

/** Summarize only the newest tool of this turn, never a previous run or a private message. */
export function workActivitySnapshot(store: Store, session: Session): WorkActivity | undefined {
  if (session.status !== "running" || !activeWorkSession(session)) return;
  const live: WorkActivity = { sessionId: session.id };
  const latest = { newest: true, limit: 1 };
  const turn = store.findItems(session.id, "turn", {}, latest)[0];
  if (turn?.type !== "turn") return live;
  if (turn.state !== "running") return;
  live.startedAt = turn.startedAt;
  const item = store.findItems(session.id, "tool", {}, latest)[0];
  if (item?.type !== "tool" || item.seq <= turn.seq) return live;
  const edits = recordedFileEdits(item);
  const kind = edits.length ? "edit" : item.kind ?? "other";
  const tool: NonNullable<WorkActivity["tool"]> = { kind, status: item.status };
  if (kind === "read" && /^[\p{L}\p{N}_.():/\\ -]+$/u.test(item.summary)) tool.file = fileName(item.summary);
  if (kind === "edit") {
    const files = edits.length ? edits : item.files;
    if (files?.length === 1) tool.file = fileName(files[0]?.path);
    if (edits.length) tool.changes = edits.reduce((sum, f) => ({
      files: sum.files + 1, added: sum.added + f.added, removed: sum.removed + f.removed,
    }), { files: 0, added: 0, removed: 0 });
  }
  return { ...live, tool };
}
