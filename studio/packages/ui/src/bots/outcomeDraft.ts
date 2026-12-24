import type { OutcomeDraftPin } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { discardOutcomePin, moveOutcomePins, registerOutcomePin } from "./outcomeDraftPins.js";
import { restoreMessageDraft } from "../attach/useAttachments.js";
import { fileToken, urlResource } from "../attach/inlineResources.js";
import { draftRoutingPicks, readComposerDraft, writeSessionDraft } from "../task/sessionDraft.js";

const EVENT = "amo:append-outcome-draft";
export function receiveOutcomeReferences(link: HostLink) {
  return window.amo?.onOutcomeAppend?.(async (id, req) => {
    try {
      appendOutcomeDraft(await call(link, "POST /api/outcomes/library/reference", {}, req));
      window.amo?.outcomeReply?.(id);
    } catch (e) { window.amo?.outcomeReply?.(id, e instanceof Error ? e.message : String(e)); }
  });
}
type Reference = { workspaceId: string; taskId: string; sessionId?: string; text: string; image?: string; file?: string; url?: string; pin?: OutcomeDraftPin };
const append = (before: string, reference: string) => before.includes(reference) ? before : [before.trimEnd(), reference].filter(Boolean).join("\n\n");
const pendingKey = (workspaceId: string, taskId: string) => "outcome-task/" + workspaceId + "/" + taskId;

export function appendOutcomeDraft({ workspaceId, taskId, sessionId, text, image, file, url, pin }: Reference) {
  const resource = image ? restoreMessageDraft("【图片 1：产出快照】", [{ id: image }]) : file ? fileToken({ path: file }) : url ? urlResource(url) : undefined;
  const reference = resource ? text + "\n" + resource : text;
  const appendToDraft = (before: string) => append(before, reference);
  const key = sessionId ?? pendingKey(workspaceId, taskId);
  if (pin) registerOutcomePin(key, pin, image);
  if (sessionId && !window.dispatchEvent(new CustomEvent(EVENT, { cancelable: true, detail: { sessionId, appendToDraft } }))) return;
  const draft = readComposerDraft(key);
  const next = appendToDraft(draft.text);
  writeSessionDraft(key, next, Date.now(), draft.goal, draft.goalBudget, draftRoutingPicks(key));
  if (readComposerDraft(key).text !== next) {
    if (pin) discardOutcomePin(pin.id);
    throw new Error("无法保存任务草稿，请检查本地存储。");
  }
}

export function pendingOutcomeDraft(workspaceId: string, taskId: string) {
  return readComposerDraft(pendingKey(workspaceId, taskId)).text;
}

export function movePendingOutcomeDraft(workspaceId: string, taskId: string, sessionId: string) {
  const key = pendingKey(workspaceId, taskId);
  const reference = readComposerDraft(key).text;
  if (!reference) return;
  // Writing the new session can evict the oldest pending draft at the storage limit.
  const undoMove = moveOutcomePins(key, sessionId);
  try { appendOutcomeDraft({ workspaceId, taskId, sessionId, text: reference }); }
  catch (error) { undoMove?.(); throw error; }
  writeSessionDraft(key, "");
}

export function clearPendingOutcomeDraft(workspaceId: string, taskId: string) {
  writeSessionDraft(pendingKey(workspaceId, taskId), "");
  return !pendingOutcomeDraft(workspaceId, taskId);
}

export function listenOutcomeDraft(sessionId: string | null, update: (appendToDraft: (before: string) => string) => void) {
  const listener = (event: Event) => {
    const { detail } = event as CustomEvent<{ sessionId: string; appendToDraft(before: string): string }>;
    if (detail.sessionId !== sessionId || event.defaultPrevented) return;
    event.preventDefault();
    update(detail.appendToDraft);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
