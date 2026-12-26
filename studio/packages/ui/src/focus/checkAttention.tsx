import { CHECK_TRIGGERS, type Session, type StateSnapshot, type WorkCheck } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import type { LeadReviewAttention } from "./leadAttention.js";

export function checkGroups(events: WorkCheck[], reviews: readonly LeadReviewAttention[], covered: ReadonlySet<string | null>) {
  const groups = new Map<string, WorkCheck[]>();
  for (const e of events) {
    if (e.resolvedAt || covered.has(e.taskId)) continue;
    const group = groups.get(e.key) ?? [];
    group.push(e);
    groups.set(e.key, group);
  }
  const existing = new Set(reviews.map(r => "result:" + r.resultId));
  const extra = [...groups].filter(([key]) => !existing.has(key)).map(([, rows]) => rows);
  const duplicates = (s: Session) => extra.some(([e]) => e?.taskId === s.taskId &&
    (e.trigger === "failures" && s.status === "error" || !!e.resultId && s.status === "completed"));
  return { groups, extra, duplicates };
}

export function useCheckAttention(link: HostLink | null, live: StateSnapshot | null, reviews: readonly LeadReviewAttention[], covered: ReadonlySet<string | null>) {
  const [events, set] = useLiveResource<WorkCheck[]>({
    initial: [], reset: true, reloadDelay: 150,
    load: link ? () => call(link, "GET /api/bot-checks", {}) : null,
    onError: () => set([]),
    reloadOn: e => e.type === "bots.changed" || e.type === "workspace.upserted" || e.type === "workspace.removed" ||
      e.type === "data.purged" || e.type === "topic.upserted" || e.type === "task.upserted" || e.type === "settings.updated",
  }, [link?.url, link?.token]);
  return checkGroups(events.filter(e => link && live?.tasks.some(t => t.id === e.taskId && !t.archivedAt && t.workspaceId === e.workspaceId &&
    t.column !== "done" && (!e.resultId || t.column === "review" && (!t.commissionedReview || t.commissionedReview.resultId === e.resultId)))), reviews, covered);
}

export function waitLabel(at: string | undefined, now: number) {
  const elapsed = at ? now - Date.parse(at) : NaN;
  if (!Number.isFinite(elapsed) || elapsed < 0) return "";
  const minutes = Math.floor(elapsed / 60000);
  return minutes < 1 ? "刚刚" : minutes < 60 ? "已等 " + minutes + " 分钟" : "已等 " + Math.floor(minutes / 60) + " 小时";
}

export function checkCategory(rows: WorkCheck[]) {
  if (rows.some(e => e.dispatch === "blocked")) return "异常";
  if (rows.some(e => e.mode === "propose" && !e.dispatch)) return "待决定";
  return rows[0]?.resultId ? "待验收" : "异常";
}

export function CheckInfo({ rows, now }: { rows: WorkCheck[]; now: number }) {
  const e = rows[0]!;
  const detail = rows.map(r => {
    const action = r.dispatch === "blocked" ? "已停止开工" : r.mode === "propose" && !r.dispatch ? "方案待确认" :
      r.mode === "remind" ? "" : r.lines.filter(l => l.state !== "通过").length + " 项待核对";
    return CHECK_TRIGGERS[r.trigger] + " " + action;
  });
  return <>
    <span className="focus-sub">{e.project}{e.owner && <> · <BotAvatar botId={e.ownerId} name={e.owner} size={15}/> {e.owner}</>}{e.at && ` · ${waitLabel(e.at, now)}`}</span>
    {detail.map((line, n) => <span key={n} className="focus-sub" title={line}>{line}</span>)}
    <span className="focus-sub">{e.impact.length ? "影响 " + e.impact.join("、") : "暂无已知后续依赖"} · 打开原任务 ↗</span>
  </>;
}
