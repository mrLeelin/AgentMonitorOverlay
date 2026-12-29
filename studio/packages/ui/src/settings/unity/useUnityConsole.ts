import { useCallback, useRef, useSyncExternalStore } from "react";
import type { UnityConsole, UnityControl, UnitySummary } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { onHostReconnect } from "../../host/events.js";

interface Snapshot {
  summary?: UnitySummary;
  detail?: UnityConsole;
  busy: boolean;
  error?: string;
  controlError?: string;
}

const initial: Snapshot = { busy: false };
const feeds = new Map<string, ReturnType<typeof createUnityFeed>>();
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// The sidebar and settings window share one reader. Only the open management page needs paths, metrics and history.
export function createUnityFeed(link: HostLink) {
  let value = initial, generation = 0;
  const listeners = new Map<() => void, boolean>();
  const detailed = () => [...listeners.values()].some(Boolean);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off: (() => void) | undefined;

  function publish(next: Snapshot) {
    value = next;
    for (const notify of listeners.keys()) notify();
  }
  function schedule() {
    clearTimeout(timer);
    if (!listeners.size || document.hidden) return;
    const summary = value.summary;
    const active = summary?.state === "busy" || summary?.state === "starting" || summary?.state === "stopping" || summary?.waiting || value.detail?.relocations?.some(project => project.phase);
    timer = setTimeout(refresh, active && !value.error ? 2_000 : 10_000);
  }
  async function refresh() {
    clearTimeout(timer);
    if (!listeners.size || (document.hidden && value.summary && !detailed()) || value.busy) return;
    const id = ++generation;
    try {
      const detail = detailed() ? await call(link, "GET /api/unity/console") : undefined;
      const summary = detail ?? await call(link, "GET /api/unity/summary");
      if (generation !== id) return;
      publish({ busy: false, summary, detail, controlError: value.controlError });
    } catch (error) {
      if (generation === id) publish({ ...value, error: message(error) });
    }
    if (generation === id) schedule();
  }
  return {
    read: () => value,
    refresh() {
      if (value.controlError) publish({ ...value, controlError: undefined });
      return refresh();
    },
    get empty() { return listeners.size === 0; },
    subscribe(listener: () => void, detail: boolean) {
      const wasDetailed = detailed();
      listeners.set(listener, detail);
      if (listeners.size === 1) {
        off = onHostReconnect(refresh);
        document.addEventListener("visibilitychange", refresh);
      }
      if (listeners.size === 1 || wasDetailed !== detailed()) void refresh();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          ++generation;
          clearTimeout(timer);
          off?.();
          document.removeEventListener("visibilitychange", refresh);
          value = initial;
        } else if (detail && !detailed() && !value.busy) {
          ++generation;
          value = { summary: value.summary, busy: false, error: value.error };
          schedule();
        }
      };
    },
    async control(command: UnityControl) {
      if (!listeners.size || value.busy) return;
      ++generation;
      clearTimeout(timer);
      publish({ ...value, busy: true, controlError: undefined });
      try {
        const next = await call(link, "POST /api/unity/control", {}, command);
        if (!listeners.size) return;
        publish({ busy: false, summary: next, detail: detailed() ? next : undefined });
        schedule();
      } catch (error) {
        if (!listeners.size) return;
        publish({ ...value, busy: false, controlError: message(error) });
        // A second settings window may have updated the revision first.
        void refresh();
      }
    },
  };
}

export function useUnityConsole(link: HostLink, detail: boolean, enabled = true) {
  const key = link.url + "\n" + link.token;
  const linkRef = useRef(link);
  linkRef.current = link;
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled || !linkRef.current.url) return () => {};
    const feed = feeds.get(key) ?? createUnityFeed(linkRef.current);
    feeds.set(key, feed);
    const stop = feed.subscribe(listener, detail);
    return () => {
      stop();
      if (feed.empty) feeds.delete(key);
    };
  }, [key, detail, enabled]);
  const value = useSyncExternalStore(subscribe, () => enabled ? feeds.get(key)?.read() ?? initial : initial, () => initial);
  return { ...value, reload: () => void feeds.get(key)?.refresh(), control: (command: UnityControl) => void feeds.get(key)?.control(command) };
}
