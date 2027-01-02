import { createHash } from "node:crypto";
import { splitAnnotationRefs, splitFileRefItems, splitHandoffContext, splitRoleUpdate } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { botChatSkill } from "./bot-chat-skill.js";
import { HostError } from "./shared.js";

export const LEAD_REQUEST_GUIDANCE = botChatSkill("task");
export const LEAD_REQUEST_INSTRUCTIONS = LEAD_REQUEST_GUIDANCE;

export function latestPersonMessage(store: Store, sessionId: string): { id: string; text: string } | undefined {
  const item = store.findItems(sessionId, "user", {}, { newest: true, limit: 1 })[0];
  if (item?.type !== "user" || !item.fromPerson || !item.desktopInput || item.delivery || item.queueCancelled || item.relayFromSessionId || item.delegationReport ||
      item.botLetter || item.answersDecisionId || item.asyncAnswer || item.replyRef || item.communication || item.reportSources?.length ||
      item.queuedFromDevice || item.responsibilityFollowUp || item.messagePurpose && item.messagePurpose !== "work") return;
  // These envelopes can contain someone else's words even on a message sent by the person.
  const body = splitRoleUpdate(splitHandoffContext(item.text).text).text;
  const text = splitFileRefItems(splitAnnotationRefs(body).text).text;
  if (text.trim()) return { id:item.id, text };
}

export function leadRequestMessage(store: Store, sessionId: string) {
  const item = latestPersonMessage(store, sessionId);
  if (!item) throw new HostError("bad_request", "只能根据本人最新送达的消息申请主控升级。");
  return { ...item, revision:createHash("sha256").update(item.text).digest("hex") };
}

// The model owns the decision. A literal excerpt binds it to the message, including edits outside that excerpt.
export function leadEvidence(store: Store, sessionId: string, raw: unknown, confirm: boolean) {
  const item = leadRequestMessage(store, sessionId);
  const evidence = typeof raw === "string" ? raw.trim() : "";
  const start = item.text.indexOf(evidence);
  if (!evidence || evidence.length > 2000 || start < 0) {
    throw new HostError("bad_request", "请在 evidence 中逐字摘录本人最新消息中的授权原句，不能改写或使用交接摘要。");
  }
  const excerpt = confirm ? item.text.slice(Math.max(0, start - 100), start + evidence.length + 100) : undefined;
  return { itemId: item.id, revision:item.revision, evidence, confirm, excerpt };
}
