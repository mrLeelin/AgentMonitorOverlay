import type { ResponsibilityBot, ResponsibilityChain, ResponsibilityInteraction } from "@amo-studio/protocol";

export type Branch = { id: string; parent?: string; type: "group" | "bot" | "request" | "work"; title: string;
  bot?: ResponsibilityBot; work?: ResponsibilityChain; request?: ResponsibilityInteraction; status?: string; tone?: "done" | "warn" | "normal" };

function workState(chain: ResponsibilityChain): Required<Pick<Branch, "status" | "tone">> {
  const root = chain.nodes[0]!;
  if (chain.actions.length) return { status: "等你处理 " + chain.actions.length, tone: "warn" };
  if (chain.outcome?.supplement) return { status: "等待补验", tone: "warn" };
  if (chain.outcome?.pendingReview) return { status: "待你验收", tone: "warn" };
  if (root.column === "done") return { status: root.status, tone: "done" };
  if (chain.nodes.some(n => n.issue || n.activity === "issue")) return { status: "需关注", tone: "warn" };
  if (chain.nodes.some(n => n.activity === "awaiting-manager")) return { status: "等主控处理", tone: "normal" };
  if (chain.nodes.some(n => n.activity === "running")) return { status: "进行中", tone: "normal" };
  return { status: root.status, tone: root.pending || root.activity === "awaiting-person" ? "warn" : "normal" };
}

export const workStatus = (chain: ResponsibilityChain) => workState(chain).status;

/** One row per real root. A request and its assignment can share the same work, not a new manager edge. */
export function responsibilityBranches(chains: readonly ResponsibilityChain[], requests: readonly ResponsibilityInteraction[]) {
  const rows = new Map<string, Branch>();
  const owner = (bot: ResponsibilityBot | undefined, group?: string) => {
    if (!bot) return group;
    const id = "bot:" + (group ?? "") + ":" + bot.id;
    if (!rows.has(id)) rows.set(id, { id, type: "bot", bot, title: bot.name, parent: group });
    return id;
  };
  const origins = new Map<string, string>();
  for (const { origin } of chains) if (origin.kind === "group") {
    const id = "group:" + origin.id;
    rows.set(id, { id, type: "group", title: origin.label });
    origins.set(origin.id, id);
  }
  const linked = new Map<string, string>();
  for (const request of requests) {
    const id = "request:" + request.id;
    if (rows.has(id)) continue;
    const parent = request.parentId && requests.some(r => r.id === request.parentId) ? "request:" + request.parentId :
      owner(request.sender, request.groupId ? origins.get(request.groupId) : undefined);
    const tone = request.workId ? "normal" : request.requestState === "failed" ? "warn" :
      request.requestState === "completed" && request.result ? "done" : "normal";
    rows.set(id, { id, type: "request", parent, request, title: request.recipient.name, bot: request.recipient, status: request.workId ? "已关联" : request.status, tone });
    if (request.workId && !linked.has(request.workId)) linked.set(request.workId, id);
  }
  for (const work of chains) {
    const root = work.nodes[0];
    if (!root) continue;
    const parent = linked.get(work.rootId) ?? owner(root.bot ?? work.origin.bot, work.origin.kind === "group" ? origins.get(work.origin.id) : undefined);
    rows.set(work.rootId, { id: work.rootId, type: "work", work, parent, title: root.title, ...workState(work) });
  }
  // Old imports may contain cycles. Cut just the broken edge instead of recursing by actor identity.
  for (const row of rows.values()) {
    let next = row.parent;
    const seen = new Set([row.id]);
    while (next) {
      if (seen.has(next) || !rows.has(next)) { row.parent = undefined; break; }
      seen.add(next);
      next = rows.get(next)?.parent;
    }
  }
  const children = new Map<string | undefined, Branch[]>();
  for (const row of rows.values()) {
    const items = children.get(row.parent) ?? [];
    items.push(row);
    children.set(row.parent, items);
  }
  return { rows, children };
}
