import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import type { Store } from "../../store/store.js";

/** Isolated queues constructed without HostService still exercise the actual sandboxed plugin. */
export function bindUnityTestPlugin(store: Store) {
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  return {
    manager,
    async stop() { unbind(); await manager.stop(); },
  };
}
