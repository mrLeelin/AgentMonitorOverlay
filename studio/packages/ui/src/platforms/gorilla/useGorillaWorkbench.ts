import { useLayoutEffect } from "react";
import { onHostEvent } from "../../host/events.js";
import { listenForGorillaJump } from "./navigation.js";
import type { workbenchEntries } from "../../shell/entries.js";

/** The desktop board also handles requests while the connection settings are open. */
export function useGorillaWorkbench(hostUrl: string | null, entries: ReturnType<typeof workbenchEntries>) {
  const { orderAttention, chat, orders } = entries;
  useLayoutEffect(() => {
    if (!hostUrl || (!orderAttention && !chat)) return;
    return listenForGorillaJump(hostUrl, target => target.section === "chat" ? chat : orderAttention);
  }, [hostUrl, orderAttention, chat]);
  useLayoutEffect(() => {
    if (!hostUrl || !orders) return;
    return onHostEvent(event => {
      if (event.type === "gorilla.card.read") window.amo?.teamGorilla?.readLinkedCard?.(event.requestId);
    });
  }, [hostUrl, orders]);
}
