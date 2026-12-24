import type { SettingsTargetPage } from "./catalog.js";

export const OPEN_SETTINGS_EVENT = "amo:open-settings";

/** Preserve the event name and the page id used by existing windows. */
export function openSettingsPage(page: SettingsTargetPage) {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: page }));
}
