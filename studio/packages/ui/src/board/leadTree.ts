import type { Session, SessionStatus, Task } from "@amo-studio/protocol";
import { taskSessions, taskStatus } from "../lib/status.js";

/** Five mutually exclusive buckets for execution cards under a root lead (2026-12-14). */
export type LeadBucket = "blocked" | "doing" | "review" | "todo" | "done";

export const LEAD_BUCKET_ORDER: readonly LeadBucket[] = ["blocked", "doing", "review", "todo", "done"];

export const LEAD_BUCKET_META: Record<LeadBucket, { label: string; short: string; rank: number }> = {
  blocked: { label: "阻塞/待决", short: "阻塞", rank: 0 },
  doing: { label: "进行中", short: "运行中", rank: 1 },
  review: { label: "待审阅", short: "待审", rank: 2 },
  todo: { label: "待办", short: "待办", rank: 3 },
  done: { label: "已完成", short: "完成", rank: 4 },
};

export interface LeadBucketCounts {
  total: number;
  blocked: number;
  doing: number;
  review: number;
  todo: number;
  done: number;
  /** Execution cards whose own session is actively running right now. */
  activeRunning: number;
}

export interface LeadChildItem {
  task: Task;
  sessions: Session[];
  status: SessionStatus | null;
  bucket: LeadBucket;
  /** Direct top-level sub-lead id under the root, or null when directly managed by the root. */
  subLeadId: string | null;
  subLeadTitle: string | null;
  decisions: number;
  mail: number;
  blockedReason: string | null;
}

export interface LeadSubGroup {
  /** Sub-lead task, or null for the synthetic "总主控直辖" group. */
  subLead: Task | null;
  id: string;
  title: string;
  items: LeadChildItem[];
  counts: LeadBucketCounts;
  /** Highest-priority bucket in this group (drives the status dot in the sidebar). */
  topBucket: LeadBucket;
}

export interface LeadHeadline {
  tone: "blocked" | "review" | "doing" | "done" | "idle";
  text: string;
  pulse: boolean;
}

export interface RootLeadSummary {
  root: Task;
  /** All descendant tasks (including sub-leads) hidden from the top-level board when folding is on. */
  hiddenIds: Set<string>;
  /** Leaf execution cards counted in progress bars and shown in the command modal. */
  items: LeadChildItem[];
  /** Sidebar groups: each direct sub-lead plus an optional direct-execution group. */
  groups: LeadSubGroup[];
  counts: LeadBucketCounts;
  headline: LeadHeadline;
}

const ATTENTION_STATUSES = new Set<SessionStatus>(["awaiting-answer", "awaiting-approval", "awaiting-review", "error", "interrupted"]);

function isBlockedStatus(status: SessionStatus | null): boolean {
  return !!status && ATTENTION_STATUSES.has(status);
}

function blockedReasonFor(status: SessionStatus | null, decisions: number): string | null {
  if (decisions > 0) return `${decisions} 个待你决策`;
  if (status === "awaiting-answer") return "等待你的回答";
  if (status === "awaiting-approval") return "等待你的批准";
  if (status === "awaiting-review") return "等待审核确认";
  if (status === "error") return "运行出错，需要处理";
  if (status === "interrupted") return "会话中断，需要处理";
  return null;
}

/** Classify one execution card into a single mutually exclusive bucket. */
export function leadBucketOf(task: Task, sessions: readonly Session[], decisions = 0): { bucket: LeadBucket; status: SessionStatus | null; blockedReason: string | null } {
  const status = taskStatus(sessions);
  const blockedReason = blockedReasonFor(status, decisions);
  if (task.completionArchived) return { bucket: "done", status, blockedReason: null };
  if (decisions > 0 || isBlockedStatus(status)) return { bucket: "blocked", status, blockedReason };
  if (status === "running") return { bucket: "doing", status, blockedReason: null };
  if (task.column === "done") return { bucket: "done", status, blockedReason: null };
  if (task.column === "doing") return { bucket: "doing", status, blockedReason: null };
  if (task.column === "review") return { bucket: "review", status, blockedReason: null };
  return { bucket: "todo", status, blockedReason: null };
}

export function countBuckets(items: readonly LeadChildItem[]): LeadBucketCounts {
  const counts: LeadBucketCounts = { total: items.length, blocked: 0, doing: 0, review: 0, todo: 0, done: 0, activeRunning: 0 };
  for (const item of items) {
    counts[item.bucket] += 1;
    if (item.status === "running") counts.activeRunning += 1;
  }
  return counts;
}

export function topBucketOf(counts: LeadBucketCounts): LeadBucket {
  if (counts.blocked > 0) return "blocked";
  if (counts.doing > 0) return "doing";
  if (counts.review > 0) return "review";
  if (counts.todo > 0) return "todo";
  return "done";
}

/** Synthesize the root lead's headline status from itself + its whole execution tree (2026-12-14). */
export function leadHeadline(root: Task, rootSessions: readonly Session[], counts: LeadBucketCounts, rootDecisions = 0): LeadHeadline {
  const rootStatus = taskStatus(rootSessions);
  const rootBlocked = rootDecisions > 0 || isBlockedStatus(rootStatus);
  if (rootBlocked && counts.blocked > 0) return { tone: "blocked", text: `需要你处理 · 主控及 ${counts.blocked} 张子卡阻塞`, pulse: false };
  if (rootBlocked) return { tone: "blocked", text: blockedReasonFor(rootStatus, rootDecisions) ?? "主控需要你处理", pulse: false };
  if (counts.blocked > 0) return { tone: "blocked", text: `需要你处理 · ${counts.blocked} 张子卡阻塞`, pulse: false };
  if (root.finalDelivery?.delivered) return { tone: "done", text: root.finalDelivery.recognizedAt ? "已认可" : "已交付", pulse: false };
  if (root.finalDelivery?.checking) return { tone: "doing", text: "核对交付中", pulse: true };
  if (root.finalDelivery?.manual && (root.column === "done" || root.column === "review")) return { tone: "done", text: "用户手动完成", pulse: false };
  if (root.column === "review" && root.finalDelivery?.reopenedId) return { tone: "review", text: "任务已重开 · 暂无新交付", pulse: false };
  if (root.column === "review") return { tone: "review", text: "总交付已提交 · 待你验收", pulse: false };
  if (root.column === "done") return { tone: "done", text: counts.total ? `已验收完成 · ${counts.done}/${counts.total}` : "已验收完成", pulse: false };
  if (rootStatus === "running" && counts.activeRunning > 0) return { tone: "doing", text: `主控调度中 · ${counts.activeRunning} 张子卡运行中`, pulse: true };
  if (rootStatus === "running") return { tone: "doing", text: "主控调度中", pulse: true };
  if (counts.activeRunning > 0) return { tone: "doing", text: `子卡执行中 · ${counts.activeRunning} 运行中`, pulse: true };
  if (counts.doing > 0) return { tone: "doing", text: `推进中 · ${counts.doing} 张进行中`, pulse: false };
  if (counts.review > 0) return { tone: "review", text: `${counts.review} 张待主控验收`, pulse: false };
  if (counts.total > 0 && counts.done === counts.total) return { tone: "review", text: `全部子卡已完成 · 待总主控收口`, pulse: false };
  return { tone: "idle", text: counts.total ? `已拆解 ${counts.total} 张执行卡 · 待启动` : "未开始", pulse: false };
}

/**
 * Build management-tree summaries for every visible root lead (`task.lead && !task.managerTaskId`) that manages
 * at least one descendant. Archived `completionArchived` execution cards are included in counts as done so
 * archiving finished workers never shrinks the root's progress denominator.
 */
export function buildRootLeadSummaries(
  visibleTasks: readonly Task[],
  allTasks: readonly Task[],
  sessions: readonly Session[],
  decisions?: ReadonlyMap<string, number>,
  mail?: ReadonlyMap<string, number>,
): { summaries: Map<string, RootLeadSummary>; foldedIds: Set<string> } {
  const byId = new Map<string, Task>();
  for (const t of allTasks) byId.set(t.id, t);
  for (const t of visibleTasks) byId.set(t.id, t);

  const visibleById = new Map<string, Task>(visibleTasks.map((t) => [t.id, t]));
  const roots = visibleTasks.filter((t) => t.lead && !t.managerTaskId);
  const rootIds = new Set(roots.map((r) => r.id));

  // Walk upward from any task to find its visible root lead and direct top-level sub-lead (if any).
  const trace = (task: Task): { rootId: string; topSubLeadId: string | null } | null => {
    let cursor = task.managerTaskId ?? null;
    if (!cursor) return null;
    const seen = new Set<string>([task.id]);
    const chain: Task[] = [];
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      if (rootIds.has(cursor)) {
        // The last node in chain before reaching root is the direct child of root.
        const direct = chain.length ? chain[chain.length - 1]! : null;
        const topSubLeadId = direct && direct.lead ? direct.id : null;
        return { rootId: cursor, topSubLeadId };
      }
      const parent = byId.get(cursor);
      if (!parent) return null;
      chain.push(parent);
      cursor = parent.managerTaskId ?? null;
    }
    return null;
  };

  // Collect all candidate descendants: visible tasks + archived done/completionArchived workers under a live root.
  const candidates: Task[] = [...visibleTasks];
  for (const t of allTasks) {
    if (t.archivedAt && (t.completionArchived || t.column === "done") && !visibleById.has(t.id)) candidates.push(t);
  }

  const perRoot = new Map<string, { hiddenIds: Set<string>; directSubLeads: Map<string, Task>; items: LeadChildItem[] }>();
  for (const root of roots) perRoot.set(root.id, { hiddenIds: new Set(), directSubLeads: new Map(), items: [] });

  for (const task of candidates) {
    if (rootIds.has(task.id)) continue;
    const path = trace(task);
    if (!path) continue;
    const bucket = perRoot.get(path.rootId)!;
    if (visibleById.has(task.id)) bucket.hiddenIds.add(task.id);

    // Register direct sub-leads under the root (even if they currently have 0 workers).
    if (task.lead && task.managerTaskId === path.rootId && !task.archivedAt) {
      bucket.directSubLeads.set(task.id, task);
      continue;
    }
    // Nested sub-leads (level 3+) also act as coordinators, not leaf execution cards.
    if (task.lead) continue;

    const itemSessions = taskSessions(task, sessions);
    const itemDecisions = decisions?.get(task.id) ?? 0;
    const itemMail = mail?.get(task.id) ?? 0;
    const classified = leadBucketOf(task, itemSessions, itemDecisions);
    const subLead = path.topSubLeadId ? byId.get(path.topSubLeadId) ?? null : null;
    if (subLead && !subLead.archivedAt) bucket.directSubLeads.set(subLead.id, subLead);

    bucket.items.push({
      task,
      sessions: itemSessions,
      status: classified.status,
      bucket: classified.bucket,
      subLeadId: subLead ? subLead.id : null,
      subLeadTitle: subLead ? (subLead.title || "未命名主控") : null,
      decisions: itemDecisions,
      mail: itemMail,
      blockedReason: classified.blockedReason,
    });
  }

  const summaries = new Map<string, RootLeadSummary>();
  const foldedIds = new Set<string>();

  for (const root of roots) {
    const entry = perRoot.get(root.id)!;
    // Empty root leads (no managed descendants yet) stay ordinary cards.
    if (entry.hiddenIds.size === 0 && entry.items.length === 0) continue;

    for (const id of entry.hiddenIds) foldedIds.add(id);

    const groups: LeadSubGroup[] = [];
    for (const subLead of entry.directSubLeads.values()) {
      const groupItems = entry.items.filter((i) => i.subLeadId === subLead.id);
      const groupCounts = countBuckets(groupItems);
      groups.push({
        subLead,
        id: subLead.id,
        title: subLead.title || "未命名主控",
        items: groupItems,
        counts: groupCounts,
        topBucket: topBucketOf(groupCounts),
      });
    }
    const directItems = entry.items.filter((i) => !i.subLeadId);
    if (directItems.length > 0) {
      const directCounts = countBuckets(directItems);
      groups.push({
        subLead: null,
        id: "__direct__",
        title: "总主控直辖",
        items: directItems,
        counts: directCounts,
        topBucket: topBucketOf(directCounts),
      });
    }

    // Sort groups: blocked first, then active doing, then review, then title.
    groups.sort((a, b) => LEAD_BUCKET_META[a.topBucket].rank - LEAD_BUCKET_META[b.topBucket].rank || a.title.localeCompare(b.title));

    const counts = countBuckets(entry.items);
    const rootSessions = taskSessions(root, sessions);
    const headline = leadHeadline(root, rootSessions, counts, decisions?.get(root.id) ?? 0);

    summaries.set(root.id, {
      root,
      hiddenIds: entry.hiddenIds,
      items: entry.items,
      groups,
      counts,
      headline,
    });
  }

  return { summaries, foldedIds };
}
