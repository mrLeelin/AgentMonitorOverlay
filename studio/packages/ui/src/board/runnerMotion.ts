import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "../lib/stored.js";

// Keep the original key so a choice made for the chat runner also applies to the board and canvas.
const KEY = "amo.chatRunnerMotion";
const EVENT = "amo:runner-motion";

export type RunnerMotion = "system" | "on";

export function setRunnerMotion(motion: RunnerMotion): void {
  writeStored(KEY, motion);
  window.dispatchEvent(new Event(EVENT));
}

function runnerMotion(): RunnerMotion {
  return readStored(KEY) === "on" ? "on" : "system";
}

function subscribe(update: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) update();
  };
  window.addEventListener(EVENT, update);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT, update);
    window.removeEventListener("storage", onStorage);
  };
}

export function useRunnerMotion(): RunnerMotion {
  return useSyncExternalStore(subscribe, runnerMotion);
}
