import { useEffect, useMemo, useState } from "react";
import { ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES, type Task, type TaskWorkflow } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { useLiveResource } from "../../host/live.js";

export interface OfficeEvidence {
  loading: boolean;
  summary?: string;
  verification?: string;
  image?: string;
}

// A workflow may include every descendant. Neither another card nor a past submission is a fallback.
export function officeResult(task: Task, workflow: TaskWorkflow) {
  const result = workflow.results.filter(row => row.taskId === task.id).at(-1);
  const submitter = result?.submittedByBotId ?? result?.submittedByLead?.botId;
  if (!result || task.remote || task.archivedAt || task.botId || task.holderSwitch || task.commissionedReviewDisabled ||
      submitter && task.holderBot && submitter !== task.holderBot.id ||
      result.withdrawn || result.reopened || workflow.staleResultIds?.includes(result.id) ||
      (result.managerTaskId ?? null) !== (task.managerTaskId ?? null)) return;
  if (task.column === "review" && result.state === "submitted") {
    if (task.finalDelivery && task.finalDelivery.pendingId !== result.id) return;
    if (task.commissionedReview && (task.commissionedReview.resultId !== result.id || task.commissionedReview.sessionId !== result.sessionId)) return;
    return result;
  }
  if (task.column === "done" && result.state === "accepted") return result;
  if (task.column === "done" && result.state === "delivered" && !task.managerTaskId && !result.planePlanHash) {
    const saved = result.autoFinish;
    if (task.finalDelivery && !task.finalDelivery.delivered || saved && (saved.issue || saved.workspaceId !== task.workspaceId ||
        saved.topicId !== task.topicId || saved.generation !== task.holderGeneration)) return;
    return result;
  }
}

export async function officeSnapshot(link: HostLink, task: Task, resultId: string, signal: AbortSignal): Promise<Blob | undefined> {
  const groups = await call(link, "POST /api/outcomes/list", {}, { taskId: task.id, resultId });
  signal.throwIfAborted();
  for (const group of groups) {
    if (group.taskId !== task.id || group.workspaceId !== task.workspaceId) continue;
    const version = group.versions.find(v => v.id && v.kind === "image" && v.resultId === resultId && !v.removed && !v.decision);
    if (!version) continue;
    const source = { taskId: task.id, path: group.path, versionId: version.id };
    const preview = await call(link, "POST /api/outcomes/preview", {}, source);
    signal.throwIfAborted();
    if (!preview.image || preview.source.taskId !== task.id || preview.source.versionId !== version.id || preview.source.path !== group.path ||
        preview.version.id !== version.id || preview.version.resultId !== resultId || preview.version.kind !== "image" ||
        preview.version.removed || preview.version.decision) return;
    // Keep the Host credential out of scene textures. Only attachment bytes from the pinned snapshot enter the renderer.
    const response = await fetch(link.url + "/api/attachments/" + encodeURIComponent(preview.image), {
      headers: { authorization: "Bearer " + link.token }, signal, redirect: "error", cache: "no-store",
    });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_ATTACHMENT_BYTES) return;
    const blob = await response.blob();
    if (blob.size && blob.size <= MAX_ATTACHMENT_BYTES && ATTACHMENT_MIMES.some(mime => mime === blob.type)) return blob;
    return;
  }
}

export function useOfficeEvidence(link: HostLink, task: Task | undefined): OfficeEvidence {
  const request = useMemo(() => task && !task.remote && !task.archivedAt && !task.botId && (task.column === "review" || task.column === "done")
    ? { task } : null, [task, link.url, link.token]);
  const [pending, setPending] = useState(false);
  const [snapshot] = useLiveResource<{ request: typeof request; result: ReturnType<typeof officeResult> } | null>({
    initial: null, reset: true, onLoading: setPending,
    load: request ? async () => {
      const workflow = await call(link, "GET /api/tasks/:id/workflow", { id: request.task.id }, undefined, { view: "current" }).catch(() => null);
      return { request, result: workflow ? officeResult(request.task, workflow) : undefined };
    } : null,
    reloadOn: e => e.type === "bots.changed" || e.type === "data.purged" ||
      e.type === "workspace.upserted" && e.workspace.id === task?.workspaceId ||
      e.type === "topic.upserted" && e.topic.id === task?.topicId ||
      e.type === "task.upserted" && e.task.id === task?.id,
  }, [request]);
  const result = request && !pending && snapshot?.request === request ? snapshot.result : undefined;
  const [asset, setAsset] = useState<{ result: typeof result; url: string }>();
  useEffect(() => {
    if (!request || !result) return;
    const controller = new AbortController();
    let url: string | undefined;
    void officeSnapshot(link, request.task, result.id, controller.signal).then(blob => {
      if (!blob || controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setAsset({ result, url });
    }).catch(() => { /* The delivery text remains usable when a saved image is missing. */ });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [request, result]);
  if (!result) return { loading: !!request && (pending || snapshot?.request !== request) };
  return { loading: false, summary: result.summary, verification: result.verification, image: asset?.result === result ? asset.url : undefined };
}
