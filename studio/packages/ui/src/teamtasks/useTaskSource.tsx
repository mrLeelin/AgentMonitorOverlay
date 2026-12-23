import { useEffect, useMemo, useState } from "react";
import { parseGorillaReference, type GorillaBoardReference, type PlaneTaskReference } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { useTaskBarSource } from "../shell/taskSource.js";
import { GorillaCardDialog } from "./GorillaCardDialog.js";

/** The task bar and activity panel share a reference. A null switch means settings are still loading. */
export function useTaskSource(link: HostLink, taskId: string, { enabled, showLink }: { enabled: boolean | null; showLink: boolean }) {
  const host = useMemo(() => ({ url: link.url, token: link.token }), [link.url, link.token]);
  const [source, setSource, reload] = useLiveResource<{ link: HostLink; taskId: string; value: PlaneTaskReference | null; failed?: boolean } | undefined>({
    initial: undefined, reset: true,
    load: enabled ? async () => ({ link: host, taskId, value: await call(host, "GET /api/team-board/local/:id/reference", { id: taskId }) }) : null,
    onError: () => {
      setSource(current => current ?? { link: host, taskId, value: null, failed: true });
    },
  }, [host, taskId, enabled]);
  const current = enabled && source?.link === host && source.taskId === taskId ? source : undefined;
  const reference = current?.value;
  const card = parseGorillaReference(reference);
  // A new port or token invalidates the links immediately. Keep only the already open child
  // (which owns the draft) until the Host confirms the switch or a different binding.
  const [opened, setOpened] = useState<{ taskId: string; card: GorillaBoardReference } | null>(null);
  const expanded = showLink && enabled !== false && opened?.taskId === taskId
    && (!current || current.failed || (card?.projectId === opened.card.projectId && card.itemId === opened.card.itemId));
  useEffect(() => {
    if (!expanded) setOpened(null);
  }, [expanded]);
  useTaskBarSource(showLink && card ? {
    name: "猩球原单",
    taskId,
    label: `猩球${card.key ? ` ${card.key}` : "原单"}`,
    title: `打开猩球原单 ${card.key} ${card.title}`.trim(),
    expanded,
    onOpen: () => setOpened({ taskId, card }),
  } : null);
  return {
    reference, card,
    onUnlinked() {
      setSource(current => current?.link === host && current.taskId === taskId ? { ...current, value: null } : current);
      setOpened(current => current?.taskId === taskId ? null : current);
      // Invalidate a reconnect read that might still carry the old link.
      reload();
    },
    dialog: expanded && <GorillaCardDialog target={card ?? opened.card} onClose={() => setOpened(null)} />,
  };
}
