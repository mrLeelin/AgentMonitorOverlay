import type { StudioSettings } from "@amo-studio/protocol";

/** Both owners ship in every Studio edition. Older Hosts expose these capabilities directly. */
export function desktopAccess(settings: Pick<StudioSettings, "internalPlugins"> | null) {
  const plugins = settings?.internalPlugins;
  const legacy = !plugins || (plugins.some(p => p.id === "usage" && p.revision === undefined) && !plugins.some(p => p.id === "remote" || p.id === "desktop"));
  function available(id: "remote" | "desktop") {
    if (!settings) return false;
    const permission = id === "remote" ? "remote.control" : "desktop.assistant";
    return legacy || !!plugins?.some(p => p.id === id && p.installed && p.enabled &&
      (p.state === "ready" || p.state === "running") && p.permissions.includes(permission));
  }
  return { remote: available("remote"), desktop: available("desktop") };
}
