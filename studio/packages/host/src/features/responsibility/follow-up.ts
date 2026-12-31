import type { SessionItem } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { ResponsibilitySnapshot, type ResponsibilityHost } from "./service.js";
import { changed, revision } from "./requests.js";

const RECEIPT_KEY = "task.responsibility-input:";
type Receipt = { operationId: string; stamp: string; queued?: boolean; sessionId?: string };
type FollowUp = NonNullable<Extract<SessionItem, { type: "user" }>["responsibilityFollowUp"]>;

function recipient(host: ResponsibilityHost, source: FollowUp, queuedSessionId?: string) {
  const { kind, id, rootId, revision, reopen } = source;
  const route = new ResponsibilitySnapshot(host, queuedSessionId).view(kind, id).chains.find(c => c.rootId === rootId)?.followUp;
  if (!route || route.reopen !== reopen || route.revision !== revision) return;
  if (source.chatReply) {
    const { sessionId, requestId, stamp } = source.chatReply;
    try {
      if (kind !== "bot" || reopen || host.bots.chatReplyOrigin(sessionId, requestId, id).stamp !== stamp) return;
    } catch { return; }
  }
  return route.sessionId;
}

/** Both the inbox and the native transports check this row again, including after restart and on manual resend. */
export function validateFollowUp(host: ResponsibilityHost, item: SessionItem) {
  if (item.type !== "user" || !item.responsibilityFollowUp || item.delivery === "expired" || host.stopping) return;
  const source = item.responsibilityFollowUp;
  // A paused lead has no active teamSession. Reject an early manual retry without destroying the held request.
  if (host.sessions.inbox.isPaused(item.sessionId) && host.store.getTask(source.rootId)?.lead)
    throw new HostError("conflict", "主控已暂停，请先在原任务恢复主控，再发送这条追加要求。");
  if (item.messagePurpose === (source.reopen ? "reopen" : "work") && recipient(host, source, item.sessionId) === item.sessionId) return;
  const reason = "原入口、负责人、项目或任务状态已变化，追加要求未发送。请回到责任链核对后重新发起。";
  host.sessions.inbox.expire(item.id, reason);
  throw new HostError("conflict", reason);
}

/** The person addresses the root only. Never direct work to a descendant, or fall back to another chat after a transfer. */
export async function followUp(host: ResponsibilityHost, kind: string, id: string, input: Record<string, unknown>,
  reply?: { attachments: string[]; chatReply: NonNullable<FollowUp["chatReply"]> }) {
  const { rootId, text, reopen, operationId } = input;
  // Image ids are validated against the selected recipient by the chat endpoint, never taken from a raw follow-up.
  if (input.attachments !== undefined || input.chatReply !== undefined) throw new HostError("bad_request", "请从原聊天附加图片或引用回复。");
  const attachments = reply?.attachments ?? [];
  if (typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(operationId) ||
      typeof rootId !== "string" || typeof input.revision !== "string" || typeof reopen !== "boolean" || typeof text !== "string" || !text.trim() || text.length > 6000)
    throw new HostError("bad_request", "请确认原任务和本次要求，最多 6000 字。");
  const responsibilityFollowUp = { kind, id, rootId, operationId, revision: input.revision, reopen, ...(reply && { chatReply: reply.chatReply }) };
  const validate = () => {
    const sessionId = recipient(host, responsibilityFollowUp);
    if (!sessionId || host.stopping) throw changed();
    host.assertPlatformAvailable(rootId);
    return sessionId;
  };
  const key = RECEIPT_KEY + rootId;
  const { store } = host;
  const read = () => JSON.parse(store.getKv(key)?.value ?? "[]") as Receipt[];
  const stamp = revision([kind, id, input.revision, text, reopen, ...(reply ? [reply.chatReply, attachments] : [])]);
  const receipts = read(), previous = receipts.find(r => r.operationId === operationId);
  if (previous) {
    if (previous.stamp !== stamp) throw changed();
    if (previous.queued === undefined) throw new HostError("conflict", "这条追加要求已登记，请打开原会话核对送达情况。");
    // A replay must never report a cancelled or failed delivery as still queued, nor create a second user row.
    if (previous.sessionId) {
      const [item] = store.findItems(previous.sessionId, "user", { "responsibilityFollowUp.operationId": operationId }, { newest: true, limit: 1 });
      if (item?.type === "user" && (item.delivery === "expired" || item.delivery === "unsent"))
        throw new HostError("conflict", item.deliveryReason || "追加要求未送达，请在原会话核对。");
    }
    return { queued: previous.queued };
  }
  const sessionId = validate();
  // Reserve before the first await. An ambiguous transport error must never silently open a new card.
  store.setKv(key, JSON.stringify([...receipts, { operationId, stamp, sessionId }]));
  const sent = await host.sessions.sendMessage(sessionId, text.trim(), attachments, [], { purpose: reopen ? "reopen" : "work", fromPerson: true, responsibilityFollowUp, beforeDispatch: validate });
  const queued = sent.mode === "queue";
  if (kind==="bot" && !responsibilityFollowUp.chatReply) host.bots.work.recordAddition(id,rootId,text.trim());
  const current = read();
  const receipt = current.find(r => r.operationId === operationId);
  if (receipt) {
    receipt.queued = queued;
    store.setKv(key, JSON.stringify(current));
  }
  return { queued };
}
