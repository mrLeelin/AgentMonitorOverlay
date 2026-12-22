import { useEffect, useState } from "react";
import type { GorillaBoardReference } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import "./team-board.css";
import "../platforms/gorilla/board.css";

export function LocalGorillaTask({ link, taskId, onOpen }: { link: HostLink; taskId: string; onOpen?(reference: GorillaBoardReference): void }) {
  const [reference, setReference] = useState<GorillaBoardReference | null>(null);
  useEffect(() => {
    let live = true;
    void call(link, "GET /api/team-board/gorilla/local/:id/reference", { id: taskId }).then(
      (value) => { if (live) setReference(value); }, () => { if (live) setReference(null); },
    );
    return () => { live = false; };
  }, [link, taskId]);
  if (!reference) return null;
  return <div className="tb-panel gorilla-reference">
    <strong>猩球办公原单</strong>
    <span>{reference.projectName} · {reference.key} {reference.title}</span>
    {onOpen && <button type="button" className="tb-button" onClick={() => onOpen(reference)}>查看猩球原单</button>}
  </div>;
}
