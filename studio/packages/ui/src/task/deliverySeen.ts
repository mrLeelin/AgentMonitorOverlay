import { readStoredJson, writeStoredJson } from "../lib/stored.js";

export const seenKey = "amo.delivery.seen.v1";

export function seenIds(): string[] {
  const ids = readStoredJson(seenKey);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function markSeen(id: string) {
  const ids = seenIds();
  if (ids.includes(id)) return;
  writeStoredJson(seenKey, [id, ...ids].slice(0, 500));
  window.dispatchEvent(new Event(seenKey));
}
