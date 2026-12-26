import type { InternalPlugin } from "../sdk.js";

// No screen contents, paths, cursor coordinates or Bot identifiers cross the process boundary.
const plugin: InternalPlugin<"desktop.plan"> = {
  id: "desktop", version: "1.0.0", apiVersion: 1,
  handlers: {
    "desktop.plan"({ action, capture }) {
      const region = action === "region" || action === "region-hidden";
      return {
        capture: capture && (region || action === "drop" || action === "point"),
        hide: action === "point" || action === "region-hidden",
        timeoutMs: region ? 30000 : action === "point" ? 15000 : action === "drop" ? 2800 : 0,
        maxBytes: action === "media" ? 64 * 1024 * 1024 : 0,
      };
    },
  },
};
export default plugin;
