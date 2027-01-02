import type { TeamBoard, TeamTrace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { workOrder } from "../../store/work-order.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";

const fail = (message: string) => new HostError("conflict", message);

export async function team(host: FeatureHost<"bots" | "orchestration">, taskId: string, raw: Record<string, unknown>): Promise<TeamBoard> {
  const { store, orchestration: flow } = host;
  const root = store.getTask(taskId), w = root && store.getWorkspace(root.workspaceId);
  if (!root?.lead || root.managerTaskId || root.remote || root.botId || root.archivedAt || !w || w.archivedAt || w.builtin === "common" ||
      root.topicId && store.getTopic(root.topicId)?.archivedAt || workOrder(store, taskId) || isolatedOrderOwner(store, taskId)) throw fail("仅支持有效的本地总主控任务，请核对项目及工单范围。");
  if (raw.action !== "board" && raw.action !== "return" && raw.action !== "stop-recheck") throw fail("此处仅支持查看验收记录和处理复验。");
  const people = host.bots.list().map(b => ({ id: b.id, name: b.name, avatar: b.avatar }));
  const children = store.listTasks().filter(t => t.managerTaskId === taskId && !t.archivedAt && !t.remote && !t.lead && t.workspaceId === w.id);
  const edges = root.topicId ? store.getCanvas(root.topicId)?.edges.filter(e => e.kind === "depends") ?? [] : [];
  const plans = store.listTaskPlans().filter(p => p.fromTaskId === taskId && p.state === "accepted" && p.team);
  const name = (id?: string) => people.find(b => b.id === id)?.name ?? id ?? "本地会话";
  const history: TeamTrace[] = [];
  for (const t of [...children,root]) {
    const versions = flow.results(t.id);
    const latest = versions.at(-1);
    const upstream = children.filter(u => edges.some(e => e.from === u.id && e.to === t.id));
    const plan = plans.find(p => p.created?.some(c => c.taskId === t.id));
    const role = plan?.team?.roles.find(r => plan.created?.some(c => c.key === r.key && c.taskId === t.id));
    const original = plan?.created?.find(c => c.key === role?.returnTo)?.taskId;
    const basis = original && upstream.find(u => u.id === original) && flow.results(original).at(-1);
    const changed = !!latest && upstream.some(u => {
      const now = flow.results(u.id).at(-1);
      return !now || now.state !== "accepted" || !latest.prerequisiteResultIds?.includes(now.id);
    });
    const correction = role?.kind === "check" && latest?.state === "submitted" && latest.acceptanceChecks?.some(c => c.status === "failed") && basis && basis.state === "accepted" &&
      latest.prerequisiteResultIds?.includes(basis.id) ? { source: basis.id, check: latest.id } : undefined;
    history.push({ taskId: t.id, title: t.title, owner: t.holderBot?.name ?? "本地主控或会话", needs: upstream.map(u => u.title), changed, correction,
      recheck: latest && flow.teamRecheck(latest),
      versions: versions.map(r => ({ id:r.id, owner:name(r.submittedByBotId ?? r.submittedByLead?.botId), basis:r.prerequisiteResultIds ?? [],
        state: r.recheck?.targetResultId ? "依据已更新" : ({ accepted:"已验收", returned:r.chatRevision?"已提出修改":"已退回", submitted:"待验收", manual:"用户手动完成", delivered:r.recognizedAt?"已认可":"已交付" })[r.state], summary:r.summary, verification:r.verification,
        review: [r.correction?.previousReview, r.reviewedBy === "manager" ? "直属主控" : r.reviewedBy === "user" ? "人工验收" : "", r.review, r.userReview?.review !== r.review && r.userReview?.review].filter(Boolean).join(" · ") })) });
  }
  const board: TeamBoard = { project: w.name, manager: root.holderBot?.name ?? root.title, people, history };
  if (raw.action === "board") return board;
  const c = obj(raw.correction);
  if (raw.action === "stop-recheck") {
    const row = history.find(t => t.recheck && t.recheck.check === c.check && t.recheck.source === c.source);
    if (!row?.recheck) throw fail("复验已变化，请刷新。");
    flow.stopTeamRecheck(taskId, row.taskId, row.recheck.check);
    return team(host, taskId, { action: "board" });
  }
  const match = history.find(t => t.correction && t.correction.source === c.source && t.correction.check === c.check)?.correction;
  if (!match) throw fail("检查依据或退回位置已变化，请刷新。");
  const check = history.find(t => t.correction === match)!;
  const plan = plans.find(p => p.created?.some(row => row.taskId === check.taskId));
  if (c.repeat === true && !plan) throw fail("原检查计划已失效。");
  flow.returnTeamBasis(root.id, match.source, match.check, c.repeat === true ? plan?.id : undefined);
  return team(host, taskId, { action: "board" });
}
