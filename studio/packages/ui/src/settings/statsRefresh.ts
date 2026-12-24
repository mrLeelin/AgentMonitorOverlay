import { onHostEvent } from "../host/events.js";

/** Wait for the current query to settle before repeating it, folding bursts into one follow-up. */
export function watchStatsRefresh(pluginId: string, currentRequest: () => Promise<void> | undefined, refresh: () => Promise<void>) {
  let active = true;
  let queued = false;
  let draining = false;

  async function drain() {
    draining = true;
    try {
      while (active && queued) {
        const pending = currentRequest();
        if (pending) await pending;
        if (!active) return;
        queued = false;
        await refresh();
      }
    } finally {
      draining = false;
    }
  }

  const unsubscribe = onHostEvent(event => {
    if (event.type !== "plugin.refresh" || event.pluginId !== pluginId) return;
    queued = true;
    if (!draining) void drain();
  });
  return () => {
    active = false;
    queued = false;
    unsubscribe();
  };
}
