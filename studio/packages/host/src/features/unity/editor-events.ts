import type { Store } from "../../store/store.js";

// No checkout paths, project contents or command lines. A failed diagnostic write must never
// affect a lease, the test verdict or shutdown.
export type ReleaseCause = "idle-capacity" | "admission-capacity" | "pressure" | "growth" | "visible" |
  "incompatible" | "next-incompatible" | "restore" | "transition" | "canceled" | "failure" | "standby" | "manual" | "shutdown" | "release";
export type EditorEvent = {
  event: "capacity-wait" | "idle-low" | "recovered" | "start" | "dispatch" | "protection" | "release" | "exit" | "skip-restore-reload";
  runId?: string; nextId?: string; pid?: number; started?: number; cause?: ReleaseCause | "unexpected";
  availableBytes?: number; commitAvailableBytes?: number; sampledAt?: number;
  execution?: "batch" | "resident" | "reused"; code?: number | null; signal?: string | null; forced?: boolean;
};
export type EditorRecorder = (event: EditorEvent) => void;
export const editorEventsKey = "unity.acceptance.editor-events";
export function editorRecorder(getStore: () => Store): EditorRecorder {
  return event => {
    try {
      const store = getStore();
      if (!store.db.isOpen) return;
      const rows: unknown = JSON.parse(store.getKv(editorEventsKey)?.value ?? "[]");
      if (!Array.isArray(rows)) return;
      store.setKv(editorEventsKey, JSON.stringify([...rows.slice(-511), { ...event, at: Date.now() }]));
    } catch { /* Retain an unreadable history for diagnosis. */ }
  };
}
