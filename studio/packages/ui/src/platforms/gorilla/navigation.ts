import type { GorillaCardSelection, GorillaRobotStatus } from "@amo-studio/protocol";
export type GorillaAttentionTarget = { kind: "intake" | "chat" | "error"; id: string };

export function gorillaAttentionOf(value: unknown): GorillaAttentionTarget | undefined {
  if (!value || typeof value !== "object" || !("kind" in value) || !("id" in value)) return;
  const { kind, id } = value;
  if ((kind === "intake" || kind === "chat" || kind === "error") && typeof id === "string" && id) return { kind, id };
}

// A running Electron shell can predate the current UI. Use its existing show-only command
// and pass the destination directly between the two pages of the same Host.
function focusChannel(hostUrl: string) {
  return new BroadcastChannel(`amo.gorilla.focus:${hostUrl}`);
}

export function jumpToGorilla(hostUrl: string, target: GorillaAttentionTarget) {
  const channel = focusChannel(hostUrl);
  channel.postMessage(target);
  channel.close();
  void window.amo?.openInWorkbench?.({ show: true });
}

export function listenForGorillaJump(hostUrl: string) {
  const channel = focusChannel(hostUrl);
  channel.onmessage = ({ data }) => {
    const target = gorillaAttentionOf(data);
    if (target) openGorillaSettings(settingsForAttention(target));
  };
  return () => channel.close();
}

export const GORILLA_SETTINGS_PAGE = { id: "gorilla", enabledBy: "teamPlatform", group: null, layout: "split", label: "平台接入", keywords: "猩球办公 团队任务 看板 接单 聊天 机器人 配对码 钥匙" } as const;
export const OPEN_GORILLA_SETTINGS = "amo:open-gorilla-settings";

export interface GorillaSettingsTarget {
  section: "board" | "chat";
  boardPage?: "connection" | "rules" | "dispatch" | "replies";
  attentionId?: string;
  pendingCard?: GorillaCardSelection;
  botId?: string;
  onConnected?: (status: GorillaRobotStatus) => void;
  onCancel?: () => void;
}

export function settingsForAttention({ kind, id }: GorillaAttentionTarget): GorillaSettingsTarget {
  if (kind === "chat") return { section: "chat", attentionId: id };
  if (kind === "intake") return { section: "board", boardPage: "dispatch", attentionId: id };
  return { section: "board", boardPage: "rules" };
}

// A stable callback ref scrolls once when the Host returns the row, never on periodic refresh.
export function revealAttention(row: HTMLDivElement | null) {
  row?.scrollIntoView({ block: "center" });
}

export function openGorillaSettings(target: GorillaSettingsTarget): void {
  window.dispatchEvent(new CustomEvent<GorillaSettingsTarget>(OPEN_GORILLA_SETTINGS, { detail: target }));
}
