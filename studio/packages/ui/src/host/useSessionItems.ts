import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { readExecutionPlan, type HostEvent, type SessionItem } from "@amo-studio/protocol";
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
export const HISTORY_PAGE_SIZE = 500;

export interface EarlierItems {
  loading: boolean;
  /** Most recent plan outside the loaded history, kept separate from visible turns. */
  plan?: SessionItem;
  error?: string;
  load(beforePublish: () => void, untilId?: string): void;
}

interface HistoryPages {
  size: number;
  read(before: number): Promise<readonly SessionItem[]>;
  keep?: string;
  recent?: ReturnType<typeof createRecentHistory>;
  link?: HostLink;
}

// Retain at most one plan before the cached page. A clear also ends the search.
function recentRows(items: readonly SessionItem[], size: number) {
  if (items.length <= size) return items;
  const rows = items.slice(-size);
  for (let i = items.length - size - 1; i >= 0; i--) {
    const item = items[i]!;
    const plan = readExecutionPlan(item);
    if (!plan) continue;
    if (plan.steps.length) rows.unshift(item);
    break;
  }
  return rows;
}

// Keep only the last few closed transcripts. Continue applying events while away so
// a fast return also sees edits, resolved approvals and the current streaming text.
export function createRecentHistory() {
  const entries = new Map<string, { link: HostLink; size: number; items: readonly SessionItem[] }>();
  const offReconnect = onHostReconnect(() => entries.clear());
  const offEvent = onHostEvent(event => {
    if (event.type === "data.purged") {
      for (const id of event.sessionIds) entries.delete(id);
    } else if (event.type === "items.reloaded") entries.delete(event.sessionId);
    else if (event.type === "item.appended" || event.type === "item.updated" || event.type === "item.delta") {
      const id = event.type === "item.delta" ? event.sessionId : event.item.sessionId;
      const entry = entries.get(id);
      if (entry) {
        entry.items = applyItemEvent(entry.items, event, id);
        if (event.type === "item.appended") entry.items = recentRows(entry.items, entry.size);
      }
    }
  });
  return {
    get(link: HostLink, id: string, size: number) {
      const entry = entries.get(id);
      return entry && entry.link.url === link.url && entry.link.token === link.token && entry.size === size ? entry.items : undefined;
    },
    remove(id: string) { entries.delete(id); },
    save(link: HostLink, id: string, size: number, items: readonly SessionItem[]) {
      entries.delete(id);
      if (!items.length) return;
      entries.set(id, { link, size, items: recentRows(items, size) });
      if (entries.size > 3) entries.delete(entries.keys().next().value!);
    },
    close() { offEvent(); offReconnect(); entries.clear(); },
  };
}
const recentHistory = createRecentHistory();

function mergeHistory(older: readonly SessionItem[], current: readonly SessionItem[]) {
  // The first tail may also contain much older pending approvals. Keep their live state.
  const known = new Set(current.map(row => row.id));
  return [...older.filter(row => !known.has(row.id)), ...current].sort((a, b) => a.seq - b.seq);
}

/** Keep Review available for edits older than the visible transcript without fetching all message bodies. */
export function useReviewItems(link: HostLink, sessionId: string | null, items: readonly SessionItem[]) {
  const { url, token } = link;
  const [edits, setEdits] = useState<readonly SessionItem[]>(emptyItems);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const read = () => void call({ url, token }, "GET /api/sessions/:id/items", { id: sessionId }, undefined, { edits: "1" })
      .then(rows => { if (!cancelled) setEdits(rows); })
      .catch(() => { if (!cancelled) setEdits(emptyItems); });
    read();
    const off = onHostReconnect(read);
    return () => { cancelled = true; off(); };
  }, [sessionId, url, token]);
  return useMemo(() => sessionId && edits[0]?.sessionId === sessionId ? mergeHistory(edits, items) : items, [sessionId, edits, items]);
}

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
  onPublish: (items: readonly SessionItem[], earlier: EarlierItems | undefined, ready: boolean) => void,
  onError: (error: string, retry: () => void) => void,
  pages?: HistoryPages,
): () => void {
  let before: number | undefined;
  let earlier: EarlierItems | undefined;
  const outsidePlans = new Set<string>();
  const identifyPlans = (rows: readonly SessionItem[], boundary?: number) => {
    outsidePlans.clear();
    if (!boundary) return;
    for (const row of rows) {
      if (row.seq >= boundary) break;
      if (readExecutionPlan(row)) outsidePlans.add(row.id);
    }
  };
  // Keep out-of-page plans in the subscription for live updates and paging deduplication.
  // Only expose them as normal rows once their own page has been loaded.
  const publish = (rows: readonly SessionItem[], older = earlier) => {
    if (!older || !before || !outsidePlans.size) return onPublish(rows, older, loaded);
    const boundary = before;
    let plan: SessionItem | undefined;
    const visible = rows.filter(row => {
      if (row.seq >= boundary || !outsidePlans.has(row.id)) return true;
      if (readExecutionPlan(row)) plan = row;
      return false;
    });
    onPublish(visible, plan ? { ...older, plan } : older, loaded);
  };
  let items = emptyItems;
  const recent = pages?.recent, link = pages?.link;
  const cached = recent && link && pages ? recent.get(link, sessionId, pages.size) : undefined;
  recent?.remove(sessionId);
  let preview = pages?.keep && !cached?.some(row => row.id === pages.keep) ? undefined : cached;
  // Keep the initial prefix separate. Buffered events are replayed once on the HTTP snapshot.
  let prefix = preview;
  let cancelled = false;
  let loaded = false;
  let reads = 0;
  const cursor = (rows: readonly SessionItem[]) => {
    const first = pages && rows.at(-pages.size);
    return first && first.seq > 1 ? first.seq : undefined;
  };
  // Do not lose a change to a row whose page is currently in flight.
  let updates: Map<string, SessionItem> | undefined;
  const loadEarlier = async (beforePublish: () => void, untilId?: string) => {
    if (!pages || !loaded || !before || earlier?.loading) return;
    const read = reads;
    let boundary: number | undefined = before;
    earlier = { loading: true, load: loadEarlier };
    publish(items, earlier);
    updates = new Map();
    try {
      const chunks: (readonly SessionItem[])[] = [];
      do {
        const page = await pages.read(boundary);
        if (cancelled || read !== reads) return;
        if (page.length && page.at(-1)!.seq >= boundary) throw new Error("请更新后台后重试。");
        chunks.push(page);
        boundary = cursor(page);
        if (!untilId || page.some(row => row.id === untilId)) break;
      } while (boundary);
      const older = chunks.reverse().flat().map(row => updates?.get(row.id) ?? row);
      before = boundary;
      earlier = before ? { loading: false, load: loadEarlier } : undefined;
      beforePublish();
      items = mergeHistory(older, items);
      identifyPlans(items, before);
      publish(items, earlier);
    } catch (error) {
      if (cancelled || read !== reads) return;
      earlier = { loading: false, load: loadEarlier, error: error instanceof Error ? error.message : String(error) };
      publish(items, earlier);
    } finally {
      if (read === reads) updates = undefined;
    }
  };
  if (preview && pages) {
    if (preview.length > pages.size) {
      before = cursor(preview);
      earlier = { loading: true, load: loadEarlier };
      identifyPlans(preview, before);
    }
    publish(preview);
  }
  const buffered: Array<HostEvent | Map<string, string>> = [];
  let pending = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = (next: readonly SessionItem[]) => {
    if (next === items) return;
    items = next;
    publish(items, earlier);
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.size) return;
    const batch = pending;
    pending = new Map();
    if (loaded) update(applyDeltas(items, batch));
    else {
      buffered.push(batch);
      if (preview) publish(preview = applyDeltas(preview, batch));
    }
  };
  const load = () => {
    flush();
    if (reads && preview) {
      // A reload invalidates the cached version even if its first read is still pending.
      prefix = preview = undefined;
      buffered.length = 0;
      before = earlier = undefined;
      outsidePlans.clear();
      publish(emptyItems);
    }
    loaded = false;
    const read = ++reads;
    updates = undefined;
    void readItems().then(async (fetched) => {
      if (cancelled || read !== reads) return;
      // On back/bookmark navigation include the target before the first layout. On reconnect
      // refresh the displayed range, so a reader halfway up doesn't jump to the latest page.
      let boundary = cursor(fetched);
      const keep = items.length ? undefined : pages?.keep;
      let missing = keep && !fetched.some(row => row.id === keep);
      const chunks: (readonly SessionItem[])[] = [];
      while (pages && boundary && (missing || (items.length && (!before || boundary > before)))) {
        const page = await pages.read(boundary);
        if (cancelled || read !== reads) return;
        if (page.length && page.at(-1)!.seq >= boundary) break;
        chunks.push(page);
        boundary = cursor(page);
        if (missing) missing = !page.some(row => row.id === keep);
      }
      if (chunks.length) fetched = mergeHistory(chunks.reverse().flat(), fetched);
      flush();
      before = boundary;
      earlier = before ? { loading: false, load: loadEarlier } : undefined;
      identifyPlans(fetched, boundary);
      let next = items.length || prefix ? restoreStreamingText(fetched, prefix ?? items) : fetched;
      prefix = preview = undefined;
      for (const event of buffered.splice(0)) {
        next = event instanceof Map ? applyDeltas(next, event) : applyItemEvent(next, event, sessionId);
      }
      loaded = true;
      update(next);
    }).catch((err: unknown) => {
      if (!cancelled && read === reads) onError(err instanceof Error ? err.message : String(err), () => {
        if (!cancelled && read === reads) load();
      });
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
        if (loaded || preview) timer ??= setTimeout(flush, DELTA_INTERVAL_MS);
        return;
      case "item.appended":
      case "item.updated":
        if (event.item.sessionId !== sessionId) return;
        if (event.type === "item.updated") updates?.set(event.item.id, event.item);
        flush();
        if (!loaded) {
          buffered.push(event);
          if (preview) publish(preview = applyItemEvent(preview, event, sessionId));
        }
        else update(applyItemEvent(items, event, sessionId));
        return;
    }
  });
  const offReconnect = onHostReconnect(load);
  load();
  return () => {
    if (recent && link && pages && (loaded || preview)) recent.save(link, sessionId, pages.size, applyDeltas(preview ?? items, pending));
    cancelled = true;
    clearTimeout(timer);
    offEvent();
    offReconnect();
  };
}

/** `tail`: only the last that many items, and those that come after (Focus: a session's latest, 2026-10-24). */
export function useSessionItems(link: HostLink, sessionId: string | null, tail?: number, paged = false, keep?: string) {
  const { url, token } = link;
  const [state, setState] = useState<{ link: HostLink; sessionId: string; tail: number | undefined; items: readonly SessionItem[]; ready: boolean; error: string | null; earlier: EarlierItems | undefined }>();

  // Start history before the child panels' passive effects compete for Host connections.
  // On a return visit, commit the preview before painting the empty conversation.
  useLayoutEffect(() => {
    if (!sessionId) return;
    const link = { url, token };
    return subscribeSessionItems(
      sessionId,
      () => call(link, "GET /api/sessions/:id/items", { id: sessionId }, undefined, tail ? { tail: String(tail), ...(paged ? { includePlan: "1" } : {}) } : undefined),
      (items, earlier, ready) => setState({ link, sessionId, tail, items, earlier, ready, error: null }),
      (error, retry) => setState((prev) => {
        const same = prev?.link.url === url && prev.link.token === token && prev.sessionId === sessionId && prev.tail === tail;
        const earlier = same && prev.earlier ? { ...prev.earlier, loading: false, error, load: retry } : undefined;
        return { link, sessionId, tail, error, earlier, ready: false, items: same ? prev.items : emptyItems };
      }),
      paged && tail ? { size: tail, recent: recentHistory, link, ...(keep ? { keep } : {}), read: (before) => call(link, "GET /api/sessions/:id/items", { id: sessionId }, undefined, { tail: String(tail), before: String(before) }) } : undefined,
    );
  }, [url, token, sessionId, tail, paged, keep]);

  return state?.link.url === url && state.link.token === token && state.sessionId === sessionId && state.tail === tail
    ? { items: state.items, error: state.error, earlier: state.earlier, ready: state.ready }
    : { items: emptyItems, error: null, earlier: undefined, ready: false };
}
