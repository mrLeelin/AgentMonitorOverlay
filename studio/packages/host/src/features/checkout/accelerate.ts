import type { Store } from "../../store/store.js";
import { pluginAccepting, withPluginWork } from "../../plugins/ports.js";
import { HostError } from "../../core/shared.js";
import { localGit } from "./snapshot.js";

type Accelerator = {
  plugin: string;
  checkout(root: string, projectDir: string, target: string, commit: string): Promise<boolean>;
};
const providers = new WeakMap<Store, Accelerator>();

/** Compatibility only for the temporary branch left by an interrupted pre-Git-baseline checkout. */
export function registerCheckoutAccelerator(store: Store, handler: Accelerator) {
  providers.set(store, handler);
}

export async function resumeLegacyCheckout(store: Store, root: string, projectDir: string, target: string, commit: string) {
  if (!localGit(target, "symbolic-ref", "--quiet", "HEAD")?.startsWith("refs/heads/amo/uwt/")) return;
  const provider = providers.get(store);
  if (!provider || !pluginAccepting(store, provider.plugin))
    throw new HostError("conflict", "工作树缓存复制尚未完成，请恢复原插件并核对目录后重试。");
  return withPluginWork(store, provider.plugin, () => provider.checkout(root, projectDir, target, commit));
}
