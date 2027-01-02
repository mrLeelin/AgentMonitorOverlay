import { useCallback, useEffect, useState, type RefCallback } from "react";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

export const seenKey = "amo.delivery.seen.v1";

export function seenIds(): string[] {
  const ids = readStoredJson(seenKey);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function markSeen(...read: string[]) {
  const ids = new Set(seenIds());
  const count = ids.size;
  for (const id of read) ids.add(id);
  if (ids.size === count) return;
  writeStoredJson(seenKey, [...ids]);
  window.dispatchEvent(new Event(seenKey));
}

export function useSeenDeliveries() {
  const [seen, setSeen] = useState(() => new Set(seenIds()));
  useEffect(() => {
    const refresh = () => setSeen(new Set(seenIds()));
    const sync = (e: StorageEvent) => { if (e.key === seenKey || e.key === null) refresh(); };
    window.addEventListener(seenKey, refresh);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener(seenKey, refresh); window.removeEventListener("storage", sync); };
  }, []);
  return seen;
}

// The image prefetch margin also includes cards off screen. Only count the visible
// result in a foreground chat, independently of opening or approving anything.
export function useDeliverySeen(id?: string, locate?: RefCallback<HTMLElement>) {
  return useCallback<RefCallback<HTMLElement>>(el => {
    if (!el) return;
    const cleanup = locate?.(el);
    if (!id || seenIds().includes(id)) return cleanup;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (!active || !entry?.isIntersecting || entry.intersectionRatio < .01 ||
          document.visibilityState !== "visible" || !document.hasFocus()) return;
      stop();
      markSeen(id);
    }, { threshold: .01 });
    const observe = () => {
      observer.disconnect();
      observer.observe(el);
    };
    function stop() {
      active = false;
      observer.disconnect();
      window.removeEventListener("focus", observe);
      document.removeEventListener("visibilitychange", observe);
    }
    observe();
    window.addEventListener("focus", observe);
    document.addEventListener("visibilitychange", observe);
    return () => { stop(); cleanup?.(); };
  }, [id, locate]);
}
