import type { InternalPlugin } from "../sdk.js";

// Only anonymous capacities cross the plugin boundary. Leave room for other writes on the host.
const plugin: InternalPlugin<"refs.suggest"> = {
  id: "refs-drive", version: "1.0.0", apiVersion: 1,
  handlers: {
    "refs.suggest"({ space }) {
      const best = Math.max(...space);
      return best < 60 ? null : { index: space.indexOf(best), sizeGiB: Math.min(100, best - 10) };
    },
  },
};
export default plugin;
