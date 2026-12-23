import type { SessionItem } from "@amo-studio/protocol";
import { HostError } from "./shared.js";

// Persisted producer IDs outlive the service which verifies the message.
export const GROUP_MENTION = "i-gorilla-mention-";
export const WORKER_CONTINUATION = "plane-bot-continuation:";
export const LEAD_DISPATCH = "plane-bot-lead-dispatch:";
export const LEAD_SUMMARY = "plane-bot-lead-summary:";
export const LEAD_RECOVERY = "plane-bot-lead-recovery:";

export function assertLocalMessage(item: SessionItem): void {
  if (item.type === "user" && [GROUP_MENTION, WORKER_CONTINUATION, LEAD_DISPATCH, LEAD_SUMMARY, LEAD_RECOVERY].some(prefix => item.id.startsWith(prefix))) {
    throw new HostError("read_only", "这条消息需要在装配团队工单的工作台核实。");
  }
}
