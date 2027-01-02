import type { StudioModules } from "@amo-studio/protocol";

// Operation receipts use a job or a composite id. They must never be purged as task or session ids.
export type KvScope = "global" | "operation" | "module" | "session" | "task" | "workspace" | "folder" | "token" | "outside" | "profile" | "bot" | "review";

export interface KvKey {
  /** The whole key, or for a scope other than global the prefix the id is appended to. */
  key: string;
  scope: KvScope;
  /** Where it is read and written (under packages/host/src). */
  owner: string;
  /** Storage ownership only. Disabled modules keep their data and the same migration and cleanup order. */
  module?: keyof StudioModules;
  what: string;
}

export function moduleKeys<M extends keyof StudioModules>(module: M) {
  return (keys: readonly Omit<KvKey, "module">[]) => keys.map(key => ({ ...key, module }));
}
