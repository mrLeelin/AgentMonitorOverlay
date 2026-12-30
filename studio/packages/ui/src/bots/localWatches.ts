import { useEffect, useState } from "react";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { showError } from "../lib/toast.js";
import { storedWatches, watchKey, type Watch } from "./watchActivity.js";

export const WATCH_KEY = "amo.bots.watches";
export function readWatches() { return storedWatches(readStoredJson(WATCH_KEY)); }
export function removeWatch(watch: Watch) {
  const key = watchKey(watch);
  const next = readWatches().filter(row => watchKey(row) !== key);
  writeStoredJson(WATCH_KEY, next);
  if (readWatches().some(row => watchKey(row) === key)) {
    showError("本机无法保存提醒设置，请检查存储空间。");
    return false;
  }
  window.dispatchEvent(new Event(WATCH_KEY));
  return true;
}
export function useWatches() {
  const [list, setList] = useState(readWatches);
  useEffect(() => {
    const sync = (event: Event) => {
      if (!(event instanceof StorageEvent) || !event.key || event.key === WATCH_KEY) setList(readWatches());
    };
    window.addEventListener("storage", sync);
    window.addEventListener(WATCH_KEY, sync);
    // The list may have changed in another window between the initial render and registration.
    setList(readWatches());
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(WATCH_KEY, sync);
    };
  }, []);
  return list;
}
