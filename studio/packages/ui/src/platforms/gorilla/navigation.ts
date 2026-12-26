import type { GorillaCardSelection, GorillaRobotStatus } from "@amo-studio/protocol";
import type { workbenchEntries } from "../../shell/entries.js";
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

export function listenForGorillaJump(hostUrl: string, canOpen: (target: GorillaSettingsTarget) => boolean) {
  const channel = focusChannel(hostUrl);
  channel.onmessage = ({ data }) => {
    const target = gorillaAttentionOf(data);
    if (!target) return;
    const destination = settingsForAttention(target);
    if (canOpen(destination)) openGorillaSettings(destination);
  };
  return () => channel.close();
}

export const GORILLA_SETTINGS_PAGE = { id: "gorilla", group: null, layout: "split", label: "平台接入", keywords: "猩球办公 团队任务 看板 接单 聊天 机器人 配对码 钥匙 红点 角标 提醒 未处理 待办 进行中" } as const;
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

export function gorillaTargetAvailable(entries: ReturnType<typeof workbenchEntries>, target: GorillaSettingsTarget) {
  if (!entries.teamPlatform) return false;
  if (target.section === "chat") return entries.chat;
  if (target.pendingCard) return entries.teamTasksEnabled;
  return !target.boardPage || target.boardPage === "connection" || entries.orders;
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
