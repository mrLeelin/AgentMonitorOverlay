import { useState } from "react";
import { reopenedCompletion } from "@amo-studio/protocol";
import type { RootDeliveryHook } from "./RootDeliveryReview.js";

type Input = Pick<RootDeliveryHook, "root" | "latestRootResult" | "childLatest" | "workflow">;
type Gap = { taskId: string; title: string; label: string; detail: string; key: string; sources?: { taskId: string; title: string }[] };
const labels = { failed: "未通过", unverified: "未验证", "needs-human": "需人工复核" };

export function deliveryGaps({ root, latestRootResult, childLatest, workflow }: Input): Gap[] {
  if (!root) return [];
  const rows: Gap[] = [];
  const byCheck = new Map<string, Gap>();
  const stale = new Set(workflow.staleResultIds);
  for (const { task, result } of [{ task: root, result: latestRootResult }, ...childLatest]) {
    if (task.remote || task.archivedAt) continue;
    const add = (label: string, detail: string, index = -1) => rows.push({ taskId: task.id, title: task.title, label, detail, key: task.id + "/" + result?.id + "/" + index });
    if (!result || result.withdrawn || result.managerTaskId !== (task.managerTaskId ?? null)) {
      if (task.id !== root.id) add("未记录", "没有当前归属下的交付记录");
      continue;
    }
    if (reopenedCompletion(result)) {
      add("未记录", "任务重开后尚未重新交付");
      continue;
    }
    if (result.recheck && !result.recheck.stopped) {
      add("待复验", result.recheck.targetResultId ? "依据已更新，等待新版检查报告" : "等待修复通过后复验");
      continue;
    }
    if (result.state === "returned" || stale.has(result.id)) {
      add("需重新核对", result.state === "returned" ? result.chatRevision ? "已提出修改，等待新版" : "已退回，等待重新提交" : "交付依据已变化");
      continue;
    }
    const checks = result.planeBotVerification?.acceptanceChecks ?? result.acceptanceChecks;
    if (!checks?.length) add("未记录", "本版没有逐项检查记录");
    checks?.forEach((check, i) => {
      if (check.status === "verified") return;
      // Only fold the same observation. A different cause, outcome or test evidence is a separate risk.
      const id = JSON.stringify([check.status, check.criterion.trim(), check.detail?.trim(), check.testEvidence, check.deferTo]);
      const seen = byCheck.get(id);
      if (seen) {
        if (seen.taskId !== task.id && !seen.sources?.some(s => s.taskId === task.id))
          (seen.sources ??= []).push({ taskId: task.id, title: task.title });
        return;
      }
      add(labels[check.status], check.criterion + " · " + (check.detail || "未说明原因"), i);
      byCheck.set(id, rows.at(-1)!);
    });
  }
  return rows;
}

export function gapSummary(rows: Gap[]) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
  return [...counts].map(([label, n]) => n + " 项" + label).join(" · ");
}

export function DeliveryGaps({ delivery, open }: { delivery: Input; open(id: string): void }) {
  const [limit, setLimit] = useState(8);
  const rows = deliveryGaps(delivery);
  if (!rows.length) return null;
  return <details open className="root-review-card delivery-gaps" data-testid="delivery-gaps">
    <summary>仍需关注 · {gapSummary(rows)}</summary>
    {rows.slice(0, limit).map(row => <div key={row.key}>
      <strong>{row.label}</strong>　{row.title}
      {row.taskId !== delivery.root?.id && <>　<button type="button" className="link-btn" onClick={() => open(row.taskId)}>查看原卡</button></>}
      <div className="dim">{row.detail}</div>
      {row.sources?.map(source => <span className="dim" key={source.taskId}>同一检查也见
        <button type="button" className="link-btn" onClick={() => open(source.taskId)}>{source.title || "原任务"}</button>
      </span>)}
    </div>)}
    {rows.length > limit && <button type="button" className="link-btn" onClick={() => setLimit(limit + 8)}>继续查看（余 {rows.length - limit} 项）</button>}
  </details>;
}
