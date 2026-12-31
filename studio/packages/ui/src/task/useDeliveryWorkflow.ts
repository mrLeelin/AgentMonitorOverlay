import { useState } from "react";
import type { TaskWorkflow } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";

export interface DeliveryResource { workflow: TaskWorkflow; error: string }
const empty: TaskWorkflow = { rootTaskId: null, results: [], decisions: [], deliveryIssues: [] };

// 团队工单的标题、正文、版本对照和验收操作必须共用同一次读取，不能各自认定最新版本。
export function useDeliveryWorkflow(link?: HostLink, taskId?: string, resultId?: string): DeliveryResource {
  const [error, setError] = useState("");
  const [workflow] = useLiveResource<TaskWorkflow>({
    load: link && taskId ? () => call(link, "GET /api/tasks/:id/workflow", { id: taskId }, undefined, resultId ? { view: "delivery" } : undefined)
      .then(value => { setError(""); return value; }) : null,
    initial: empty, reset: true,
    reloadOn: event => event.type === "task.upserted" || event.type === "decision.upserted" || event.type === "task.note.added"
      || event.type === "item.updated" && (event.item.type === "user" || event.item.type === "turn" && !!event.item.retry),
    reloadDelay: 60,
    onError: err => setError(err instanceof Error ? err.message : String(err)),
  }, [link, taskId, resultId]);
  return { workflow, error };
}
