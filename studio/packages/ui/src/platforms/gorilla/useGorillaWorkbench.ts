import { useEffect } from "react";
import { onHostEvent } from "../../host/events.js";
import { listenForGorillaJump } from "./navigation.js";

/** The desktop board also handles requests while the connection settings are open. */
export function useGorillaWorkbench(hostUrl: string | null) {
  useEffect(() => {
    if (!hostUrl) return;
    const close = listenForGorillaJump(hostUrl);
    const unsubscribe = onHostEvent(event => {
      if (event.type === "gorilla.card.read") window.amo?.teamGorilla?.readLinkedCard?.(event.requestId);
    });
    return () => { unsubscribe(); close(); };
  }, [hostUrl]);
}
