import type { Id, Task } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";

export interface VerificationGuide {
  version: number;
  text: string;
  applies(store: Store, sessionId: Id): boolean;
  preview(path: string, task: Task): boolean;
  legacyReceipts?: boolean;
  worktreeProject?(path: string, task?: Task): boolean;
}

// Store identity scopes registrations to one Host, including when multiple test Hosts are alive.
const guides = new WeakMap<Store, Map<string, VerificationGuide>>();
export function registerGuide(store: Store, provider: string, guide: VerificationGuide) {
  let entries = guides.get(store);
  if (!entries) guides.set(store, entries = new Map());
  entries.set(provider, guide);
  return () => { if (entries.get(provider) === guide) entries.delete(provider); };
}

export function worktreeGuide(store: Store) {
  return [...(guides.get(store) ?? [])].find(([, guide]) => guide.worktreeProject)?.[1].worktreeProject;
}

export function verificationGuides(store: Store, sessionId: Id | null, preview?: { path: string; task: Task }) {
  return [...(guides.get(store) ?? [])].filter(([, guide]) =>
    sessionId ? guide.applies(store, sessionId) : !!preview && guide.preview(preview.path, preview.task));
}

export function guideStamp(store: Store, sessionId: Id | null) {
  const enabled = verificationGuides(store, sessionId);
  return enabled.length ? Object.fromEntries(enabled.map(([key, guide]) => [key, guide.version])) : undefined;
}
