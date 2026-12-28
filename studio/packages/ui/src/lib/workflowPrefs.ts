import { useEffect, useState } from "react";
import { readStored, writeStored } from "./stored.js";

const KEYS = {
  confirmArchive: "amo.confirmArchive",
  confirmDelete: "amo.confirmDelete",
} as const;

export type WorkflowPrefKey = keyof typeof KEYS;
export type WorkflowPrefs = Record<WorkflowPrefKey, boolean>;

const EVENT = "amo:workflowPrefs";

export function readWorkflowPrefs(): WorkflowPrefs {
  return {
    confirmArchive: readStored(KEYS.confirmArchive) !== "0",
    confirmDelete: readStored(KEYS.confirmDelete) !== "0",
  };
}

export function setWorkflowPref(key: WorkflowPrefKey, on: boolean): void {
  writeStored(KEYS[key], on ? "1" : "0");
  window.dispatchEvent(new Event(EVENT));
}

export function useWorkflowPrefs(): WorkflowPrefs {
  const [prefs, setPrefs] = useState(readWorkflowPrefs);
  useEffect(() => {
    const sync = () => setPrefs(readWorkflowPrefs());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || Object.values(KEYS).includes(e.key as (typeof KEYS)[WorkflowPrefKey])) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(EVENT, sync);
    };
  }, []);
  return prefs;
}
