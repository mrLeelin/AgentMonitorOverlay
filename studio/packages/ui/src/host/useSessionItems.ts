import { useEffect, useState } from "react";
import type { HostEvent, SessionItem } from "@amo-studio/protocol";
import { call, type HostLink } from "./client.js";
import { onHostEvent, onHostReconnect } from "./events.js";

// Items of one session, kept live from the Host event bus. While an agent message streams, the stored markdown stays
// empty and deltas accumulate here; the final text arrives with item.updated.

function streamingText(item: SessionItem): string | undefined {
  if (item.type === "agent" && item.streaming) return item.markdown;
  if (item.type === "reasoning" && item.streaming) return item.text;
  if (item.type === "tool" && item.status === "running") return item.detail ?? "";
}

function appendText(item: SessionItem, append: string): SessionItem {
  if (!append) return item;
  if (item.type === "agent" && item.streaming) return { ...item, markdown: item.markdown + append };
  if (item.type === "reasoning" && item.streaming) return { ...item, text: item.text + append };
  if (item.type === "tool" && item.status === "running") return { ...item, detail: (item.detail ?? "") + append };
  return item;
}

function applyDeltas(items: readonly SessionItem[], pending: ReadonlyMap<string, string>): readonly SessionItem[] {
  let next: SessionItem[] | undefined;
  for (const [i, item] of items.entries()) {
    const append = pending.get(item.id);
    if (!append) continue;
    const updated = appendText(item, append);
    if (updated !== item) (next ??= items.slice())[i] = updated;
  }
  return next ?? items;
}

export function applyItemEvent(items: readonly SessionItem[], e: HostEvent, sessionId: string): readonly SessionItem[] {
  switch (e.type) {
    case "item.appended":
      if (e.item.sessionId !== sessionId || items.some((i) => i.id === e.item.id)) return items;
      return [...items, e.item].sort((a, b) => a.seq - b.seq);
    case "item.updated": {
      if (e.item.sessionId !== sessionId) return items;
      const i = items.findIndex((item) => item.id === e.item.id);
      if (i < 0 || items[i] === e.item) return items;
      const next = items.slice();
      next[i] = e.item;
      return next;
    }
    case "item.delta":
      return e.sessionId === sessionId && e.append ? applyDeltas(items, new Map([[e.itemId, e.append]])) : items;
    default:
      return items;
  }
}

const emptyItems: readonly SessionItem[] = [];
const DELTA_INTERVAL_MS = 16;

/** A fetch only has persisted text. Keep an observed prefix while the same item is still streaming. */
function restoreStreamingText(fetched: readonly SessionItem[], current: readonly SessionItem[]): readonly SessionItem[] {
  const previous = new Map(current.map((item) => [item.id, item]));
  return fetched.map((item) => {
    const prior = previous.get(item.id);
    if (!prior || prior.type !== item.type) return item;
    const stored = streamingText(item);
    const live = streamingText(prior);
    return stored !== undefined && live?.startsWith(stored) ? appendText(item, live.slice(stored.length)) : item;
  });
}

/** One renderer subscription. The timer starts at the first delta, so a sustained stream still gets published. */
export function subscribeSessionItems(
  sessionId: string,
  readItems: () => Promise<readonly SessionItem[]>,
  publish: (items: readonly SessionItem[]) => void,
  onError: (error: string) => void,
): () => void {
  let items = emptyItems;
  let cancelled = false;
  let loaded = false;
  let reads = 0;
  const buffered: Array<HostEvent | Map<string, string>> = [];
  let pending = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = (next: readonly SessionItem[]) => {
    if (next === items) return;
    items = next;
    publish(items);
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.size) return;
    const batch = pending;
    pending = new Map();
    if (loaded) update(applyDeltas(items, batch));
    else buffered.push(batch);
  };
  const load = () => {
    flush();
    loaded = false;
    const read = ++reads;
    void readItems().then((fetched) => {
      if (cancelled || read !== reads) return;
      flush();
      let next = items.length ? restoreStreamingText(fetched, items) : fetched;
      for (const event of buffered.splice(0)) {
        next = event instanceof Map ? applyDeltas(next, event) : applyItemEvent(next, event, sessionId);
      }
      loaded = true;
      update(next);
    }).catch((err: unknown) => {
      if (!cancelled && read === reads) onError(err instanceof Error ? err.message : String(err));
    });
  };
  // Subscribe before loading so nothing between the fetch and the subscription is lost.
  const offEvent = onHostEvent((event) => {
    switch (event.type) {
      case "items.reloaded":
        if (event.sessionId === sessionId) load();
        return;
      case "session.upserted":
        if (event.session.id === sessionId) flush();
        return;
      case "item.delta":
        if (event.sessionId !== sessionId || !event.append) return;
        pending.set(event.itemId, (pending.get(event.itemId) ?? "") + event.append);
        if (loaded) timer ??= setTimeout(flush, DELTA_INTERVAL_MS);
        return;
      case "item.appended":
      case "item.updated":
        if (event.item.sessionId !== sessionId) return;
        flush();
        if (!loaded) buffered.push(event);
        else update(applyItemEvent(items, event, sessionId));
        return;
    }
  });
  const offReconnect = onHostReconnect(load);
  load();
  return () => {
    cancelled = true;
    clearTimeout(timer);
    offEvent();
    offReconnect();
  };
}

/** `tail`: only the last that many items, and those that come after (Focus: a session's latest, 2026-10-24). */
export function useSessionItems(link: HostLink, sessionId: string | null, tail?: number) {
  const { url, token } = link;
  const [state, setState] = useState<{ link: HostLink; sessionId: string; tail: number | undefined; items: readonly SessionItem[]; error: string | null }>();

  useEffect(() => {
    if (!sessionId) return;
    // Reconnecting can yield a new link object for the same Host. Keep its live prefix until the reconnect read.
    const link = { url, token };
    return subscribeSessionItems(
      sessionId,
      () => call(link, "GET /api/sessions/:id/items", { id: sessionId }, undefined, tail ? { tail: String(tail) } : undefined),
      (items) => setState({ link, sessionId, tail, items, error: null }),
      (error) => setState((prev) => ({
        link, sessionId, tail, error,
        items: prev?.link.url === url && prev.link.token === token && prev.sessionId === sessionId && prev.tail === tail ? prev.items : emptyItems,
      })),
    );
  }, [url, token, sessionId, tail]);

  return state?.link.url === url && state.link.token === token && state.sessionId === sessionId && state.tail === tail
    ? { items: state.items, error: state.error }
    : { items: emptyItems, error: null };
}
