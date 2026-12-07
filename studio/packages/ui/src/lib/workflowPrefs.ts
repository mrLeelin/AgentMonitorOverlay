import { useEffect, useState } from "react";
import type { ProfileChoices } from "@amo-studio/protocol";
import { readStored, writeStored } from "./stored.js";

const KEYS = {
  worktreeAutoPermission: "amo.worktreeAutoPermission",
  confirmArchive: "amo.confirmArchive",
  confirmDelete: "amo.confirmDelete",
} as const;

export type WorkflowPrefKey = keyof typeof KEYS;
export type WorkflowPrefs = Record<WorkflowPrefKey, boolean>;

const EVENT = "amo:workflowPrefs";

export function readWorkflowPrefs(): WorkflowPrefs {
  return {
    worktreeAutoPermission: readStored(KEYS.worktreeAutoPermission) !== "0",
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

/** Recommended relaxed permission when running inside an isolated Git worktree. */
const WORKTREE_PREFERRED_PERMISSIONS = ["acceptEdits", "full-auto", "full-access"] as const;

export function recommendedWorktreePermission(choices: ProfileChoices | undefined): { id: string; label: string } | null {
  if (!choices) return null;
  for (const id of WORKTREE_PREFERRED_PERMISSIONS) {
    const found = choices.permissions.find((p) => p.id === id);
    if (found && found.id !== choices.defaultPermission) return { id: found.id, label: found.label };
  }
  return null;
}
