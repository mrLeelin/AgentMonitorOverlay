import type { Store } from "../store/store.js";
import type { InternalPluginManager } from "./manager.js";
import type { Input, Operation, Output } from "./sdk.js";
import { HostError } from "../core/shared.js";

// Each Store belongs to one resident Host. Hot-replaced adapters resolve the same broker, never a global profile.
const bindings = new WeakMap<Store, InternalPluginManager>();

export function bindPluginManager(store: Store, manager: InternalPluginManager) {
  bindings.set(store, manager);
  return () => { if (bindings.get(store) === manager) bindings.delete(store); };
}

export function pluginAccepting(store: Store, id: string): boolean {
  return bindings.get(store)?.accepting(id) ?? false;
}

export function pluginGrant(store: Store, id: string) {
  const manager = bindings.get(store);
  if (!manager?.accepting(id)) return () => false;
  const current = manager.guard([id]);
  return () => current() && manager.accepting(id);
}

export function pluginEnabled(store: Store, id: string): boolean {
  return bindings.get(store)?.enabled(id) ?? false;
}

export function orderPreferences(store: Store) {
  return broker(store).preferences("orders");
}

function broker(store: Store) {
  const manager = bindings.get(store);
  if (!manager) throw new HostError("read_only", "内部插件尚未装配或已退出。");
  return manager;
}

export async function callPlugin<K extends Operation>(store: Store, id: string, operation: K, read: () => Input<K>): Promise<Output<K>> {
  return broker(store).call(id, operation, read);
}

export async function withPluginWork<T>(store: Store, id: string, work: () => Promise<T>): Promise<T> {
  return broker(store).work([id], work);
}
