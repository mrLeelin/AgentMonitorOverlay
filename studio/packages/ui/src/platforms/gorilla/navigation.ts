import type { GorillaCardSelection, GorillaRobotStatus } from "@amo-studio/protocol";

export const OPEN_GORILLA_SETTINGS = "amo:open-gorilla-settings";

export interface GorillaSettingsTarget {
  section: "board" | "chat";
  pendingCard?: GorillaCardSelection;
  botId?: string;
  onConnected?: (status: GorillaRobotStatus) => void;
  onCancel?: () => void;
}

export function openGorillaSettings(target: GorillaSettingsTarget): void {
  window.dispatchEvent(new CustomEvent<GorillaSettingsTarget>(OPEN_GORILLA_SETTINGS, { detail: target }));
}
