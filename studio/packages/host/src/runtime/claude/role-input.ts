import { parseSlashCommand } from "@amo-studio/protocol";
import type { SDKPartialAssistantMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

type Content = SDKUserMessage["message"]["content"];
type Receipt = { received: () => void; valid?: () => boolean };
type Card = Receipt & { text: string };
type PendingCard = Receipt & { sequence: number; started: boolean };

export const ROLE_CARD_GUIDANCE = "AMO 身份与任务范围以当前用户输入末尾由 Studio 提供的「AMO 当前角色卡」为准。恢复的系统提示、分支父会话和历史消息里的角色卡都只作历史记录。同一会话里，晚到的排队消息如果带的是更早的发送版本，不能覆盖已收到的新版。没有当前卡或版本有冲突时，调用 amo_whoami 核对。";

export function appendSystemReminder(content: Content, text: string): Content {
  const blocks = typeof content === "string" ? (content ? [{ type: "text" as const, text: content }] : []) : content;
  return [...blocks, { type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }];
}

/** One query tracks which UUIDs went to the CLI and which actually entered a main-model request. */
export class ClaudeRoleInput {
  private sequence = Date.now() * 1_000;
  private confirmed = 0;
  private readonly pending = new Map<string, PendingCard>();

  attach(content: Content, uuid: string, startsTurn: boolean, load: () => Card): Content {
    const blocks = typeof content === "string" ? (content ? [{ type: "text" as const, text: content }] : []) : content;
    const text = blocks.find((block) => block.type === "text")?.text;
    // Keep CLI command and skill recognition, including native /compact. The next prompt carries its own card.
    if (text && parseSlashCommand(text)) return content;
    const card = load();
    this.sequence = Math.max(this.sequence + 1, Date.now() * 1_000);
    this.pending.set(uuid, { sequence: this.sequence, started: startsTurn, received: card.received, valid: card.valid });
    return appendSystemReminder(blocks, `【AMO 当前角色卡】\n发送版本 ${this.sequence}\n${ROLE_CARD_GUIDANCE}\n\n${card.text}`);
  }

  lifecycle(uuid: string, state: unknown): void {
    const entry = this.pending.get(uuid);
    if (!entry) return;
    if (state === "cancelled") this.pending.delete(uuid);
    else if (state === "started" || state === "queued") entry.started = state === "started";
  }

  modelStarted(message: Pick<SDKPartialAssistantMessage, "user_message_uuid" | "user_message_uuids">): void {
    const uuids = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : undefined);
    let newest: PendingCard | undefined;
    for (const [id, entry] of this.pending) {
      if (uuids ? !uuids.includes(id) : !entry.started) continue;
      this.pending.delete(id);
      if (entry.valid && !entry.valid()) continue;
      if (!newest || entry.sequence > newest.sequence) newest = entry;
    }
    if (newest && newest.sequence > this.confirmed) {
      this.confirmed = newest.sequence;
      newest.received();
    }
  }

  turnEnded(): void {
    for (const [id, entry] of this.pending) if (entry.started) this.pending.delete(id);
  }
}
