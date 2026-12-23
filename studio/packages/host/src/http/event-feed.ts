import type { HostEvent } from "@amo-studio/protocol";
import { timeSync } from "../core/stalls.js";
import type { DesktopApi } from "../desktop/server.js";
import type { Store } from "../store/store.js";

type Listen = (name: "event", listener: (event: HostEvent) => void) => void;

/** One ordered stream per server, shared by all its windows. */
export function eventFeed(service: { store: Store; liveWindows: number; on: Listen; off: Listen }): NonNullable<DesktopApi["subscribe"]> {
  const listeners = new Set<(event: HostEvent) => void>();
  const broadcast = (event: HostEvent) => timeSync("broadcast", () => { for (const listener of listeners) listener(event); });
  return (since, emit) => {
    // One synchronous cut between durable backlog and live delivery, even if the desktop
    // was absent when an item finished. Streaming text is in the session items snapshot.
    let cursor = since;
    for (;;) {
      const batch = service.store.listEvents(cursor, 1000);
      for (const event of batch) emit(event);
      if (batch.length < 1000) break;
      cursor = batch.at(-1)!.seq;
    }
    if (!listeners.size) service.on("event", broadcast);
    listeners.add(emit);
    service.liveWindows++;
    return () => {
      if (!listeners.delete(emit)) return;
      service.liveWindows--;
      if (!listeners.size) service.off("event", broadcast);
    };
  };
}
