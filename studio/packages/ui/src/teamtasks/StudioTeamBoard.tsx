import { useEffect, useState, type ReactNode } from "react";
import { GORILLA_BOARD_ORIGIN, GORILLA_ITEM_ID_PATTERN, GORILLA_PROJECT_ID_PATTERN, type GorillaBoardReference, type PlaneTaskReference } from "@amo-studio/protocol";
import type { ViewDef } from "../shell/views.js";
import { call, type HostLink } from "../host/client.js";
import { showToast } from "../lib/toast.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import { NativeGorillaBoard } from "./NativeGorillaBoard.js";
import { below, PopMenu, type Anchor } from "../task/TaskHead.js";
import "./teamtasks.css";

function openOriginal(url: string | undefined, fail: (message: string) => void): (() => void) | undefined {
  if (!url || !window.amo?.openExternal) return undefined;
  return () => { void window.amo?.openExternal?.(url).catch((err) => fail(teamBoardMessage(err))); };
}

export function parseGorillaReference(reference: PlaneTaskReference | null | undefined): GorillaBoardReference | null {
  if (!reference?.url) return null;
  const parsed = URL.parse(reference.url);
  if (!parsed || parsed.origin !== GORILLA_BOARD_ORIGIN || parsed.pathname !== "/ai/board/") return null;
  const projectId = parsed.searchParams.get("project") ?? "";
  const itemId = parsed.searchParams.get("card") ?? "";
  if (!GORILLA_PROJECT_ID_PATTERN.test(projectId) || !GORILLA_ITEM_ID_PATTERN.test(itemId)) return null;
  return { projectId, itemId, projectName: "", key: reference.number ?? "", title: reference.title ?? "" };
}

export const teamBoardView: ViewDef<"team"> = {
  kind: "team",
  render: (view, { link, scope, state, setView }) => (
    <NativeGorillaBoard
      key={`${view.gorillaProject ?? ""}:${view.gorillaItem ?? ""}`}
      link={link}
      scope={scope}
      workspaces={state.workspaces}
      topics={state.topics}
      profiles={state.profiles}
      target={{ projectId: view.gorillaProject, itemId: view.gorillaItem }}
      onOpen={(taskId, sessionId, gorillaProject, gorillaItem) =>
        setView({ kind: "task", taskId, ...(sessionId ? { sessionId, created: true } : {}), back: { kind: "team", gorillaProject, gorillaItem } })
      }
    />
  ),
};

export function LocalTeamBoardTask({ link, taskId, archived, onOpenGorillaOriginal, onUnlinked, actions, onDescribe }: {
  link: HostLink; taskId: string; archived: boolean; onOpenGorillaOriginal?(reference: GorillaBoardReference): void; onUnlinked?(): void; actions?(openOriginal: ReactNode): ReactNode; onDescribe?(): void;
}) {
  const [error, setError] = useState("");
  const [reference, setReference] = useState<PlaneTaskReference | null>();
  const [options, setOptions] = useState<Anchor | null>(null);
  useEffect(() => {
    let live = true;
    void call(link, "GET /api/team-board/local/:id/reference", { id: taskId }).then(
      (value) => { if (live) setReference(value); },
      () => { if (live) setReference(null); },
    );
    return () => { live = false; };
  }, [link, taskId]);
  if (!reference && !error && !actions) return null;
  const gorillaRef = parseGorillaReference(reference);
  const openLinkedOriginal = gorillaRef && onOpenGorillaOriginal
    ? () => onOpenGorillaOriginal(gorillaRef)
    : openOriginal(reference?.url, setError);
  const unlink = () => void call(link, "DELETE /api/team-board/local/:id/reference", { id: taskId }).then(
    () => { setReference(null); onUnlinked?.(); showToast("原单链接已移除。"); }, (err) => setError(teamBoardMessage(err)),
  );
  if (actions) return <section className="tb-panel tb-local plane-bot-task" aria-label="关联的团队原单">
    <div className="plane-bot-source">
      <h3>{gorillaRef ? "猩球原单" : "团队原单"}</h3>
      {!archived && (onDescribe || reference) && <button type="button" className="btn-ghost small plane-bot-options" aria-label="原单与任务说明" aria-haspopup="menu"
        aria-expanded={!!options} onClick={(event) => setOptions(options ? null : below(event.currentTarget))}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="13" cy="8" r="1.2"/></svg>
      </button>}
      {options && <PopMenu at={options} label="原单与任务说明" onClose={() => setOptions(null)}>
        {onDescribe && <button type="button" role="menuitem" onClick={() => { setOptions(null); onDescribe(); }}>任务说明…</button>}
        {reference && <button type="button" role="menuitem" onClick={() => { setOptions(null); unlink(); }}>移除原单链接</button>}
      </PopMenu>}
    </div>
    {reference && <div className="plane-bot-reference">
      {reference.number && <strong>{reference.number}</strong>}
      <p>{reference.title}</p>
    </div>}
    {reference === null && <p className="side-note">原单链接不可用</p>}
    {actions(reference && <button type="button" className="btn-ghost small" title={reference.title} disabled={!openLinkedOriginal}
      aria-label={reference.number ? `查看原单 ${reference.number}` : undefined} onClick={openLinkedOriginal}>查看原单</button>)}
    {error && <p className="tb-error" role="alert">{error}</p>}
  </section>;
  return <section className="tb-panel tb-local" aria-label="关联的团队原单">
    <div className={reference ? "tb-row tb-source-row" : "tb-row"}>
      {reference && <>
        {reference.number && <strong className="tb-source-summary" title={reference.title}>{reference.number} · {reference.title}</strong>}
        {reference.creator && <span className="tb-source-avatar" role="img" aria-label={`提出人 ${reference.creator}`} title={`提出人 ${reference.creator}`}>
          <span aria-hidden="true">{Array.from(reference.creator.trim())[0]?.toUpperCase() ?? "?"}</span>
          {reference.creatorAvatarUrl && <img key={reference.creatorAvatarUrl} src={reference.creatorAvatarUrl} alt="" referrerPolicy="no-referrer"
            onError={(event) => { event.currentTarget.hidden = true; }} />}
        </span>}
        <button type="button" className="tb-button" disabled={!openLinkedOriginal}
          onClick={openLinkedOriginal}>{gorillaRef ? "查看猩球原单" : "打开原单"}</button>
        {!archived && <button type="button" className="tb-button tb-quiet" onClick={unlink}>移除链接</button>}
      </>}
    </div>
    {error && <p className="tb-error" role="alert">{error}</p>}
  </section>;
}
