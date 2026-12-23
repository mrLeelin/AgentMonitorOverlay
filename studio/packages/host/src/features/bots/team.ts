import { workOrder } from "../../store/work-order.js";
import { randomUUID } from "node:crypto";
import { acceptsBotMessages, botCanSeeProject, TEAM_ROLES, type TeamBoard, type TeamKind, type TeamRole, type TeamTemplate, type TeamTrace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";
import { assignmentFingerprint } from "./assignment.js";
import { parseTestScope, taskOwnership } from "../../store/task-ownership.js";

const key = "bot.team.templates";
const fail = (message: string) => new HostError("conflict", message);
const keys = Object.keys(TEAM_ROLES) as TeamKind[];
const strings = (v: unknown): string[] => {
  if (!Array.isArray(v) || v.some(x => typeof x !== "string" || !x || x.length > 200)) throw fail("请重新选择岗位与成员。");
  return [...new Set(v)] as string[];
};
function reusable(input: unknown, max: number) {
  const text = boundedText(input, "小组分工", max);
  if (/https?:|[a-z]:[\\/]|\\\\|(?:att|task|session|turn|operation)-[a-z0-9]{6,}|(?:password|token|secret|api[_-]?key)\s*[:=：]|密码|密钥|凭据|Bearer\s+|sk-[a-z0-9_-]{12,}|(?:^|\s)\/[^\s]+|免确认|自动授权|沿用.*授权/iu.test(text)) throw fail("模板只保留通用分工，请移除路径、原卡编号、附件和私密信息。");
  return text;
}

export function teamRoles(input: unknown): TeamRole[] {
  if (!Array.isArray(input) || !input.length || input.length > 20) throw fail("请设置 1 至 20 个岗位。");
  const roles = input.map(x => {
    const r = obj(x), kind = r.kind as TeamKind;
    if (!keys.includes(kind) || typeof r.key !== "string" || !/^r[0-9]{1,5}$/.test(r.key)) throw fail("岗位类型或编号无效。");
    return { key: r.key, kind, candidates: strings(r.candidates), needs: strings(r.needs), input: reusable(r.input,400), output: reusable(r.output,400),
      ...(r.testScope !== undefined && { testScope: parseTestScope(r.testScope) }),
      returnTo: kind === "check" ? String(r.returnTo) : r.key };
  });
  if (new Set(roles.map(r => r.key)).size !== roles.length) throw fail("岗位编号重复。");
  const done = new Set<string>();
  function visit(id: string, path: string[]) {
    if (done.has(id)) return;
    const r = roles.find(t => t.key === id);
    if (!r) throw fail("依赖的岗位已移除。");
    if (path.includes(id)) throw fail("工作依赖成环，请检查 " + [...path, id].join(" → "));
    for (const dep of r.needs) visit(dep,[...path,id]);
    done.add(id);
  }
  for (const r of roles) {
    visit(r.key, []);
    if (r.kind === "check" && (!r.needs.includes(r.returnTo) || roles.find(t => t.key === r.returnTo)?.kind === "check")) throw fail("独立检查需要选择待验的前置岗位作为退回去向。");
  }
  return roles;
}

export async function team(host: FeatureHost<"bots" | "orchestration" | "taskPlans">, taskId: string, raw: Record<string, unknown>): Promise<TeamBoard> {
  const { store, orchestration: flow } = host;
  const root = store.getTask(taskId), w = root && store.getWorkspace(root.workspaceId);
  if (!root?.lead || root.managerTaskId || root.remote || root.botId || root.archivedAt || !w || w.archivedAt || w.builtin === "common" ||
      root.topicId && store.getTopic(root.topicId)?.archivedAt || workOrder(store, taskId) || isolatedOrderOwner(store, taskId)) throw fail("仅支持有效的本地总主控任务，请核对项目及工单范围。");
  const templates: TeamTemplate[] = JSON.parse(store.getKv(key)?.value ?? "[]");
  const people = host.bots.list().map(b => ({ id: b.id, name: b.name, avatar:b.avatar, profileId:b.profileId, model:b.model, effort:b.effort, capability: b.purpose?.split("\n")[0]?.slice(0,80) ?? "",
    available: botCanSeeProject(b,w) && acceptsBotMessages(b) && b.id !== root.holderBot?.id }));
  const children = store.listTasks().filter(t => t.managerTaskId === taskId && !t.archivedAt && !t.remote && !t.lead && t.workspaceId === w.id);
  const edges = root.topicId ? store.getCanvas(root.topicId)?.edges.filter(e => e.kind === "depends") ?? [] : [];
  const plans = store.listTaskPlans().filter(p => p.fromTaskId === taskId && p.state === "accepted" && p.team);
  const row = (kind: TeamKind, i: number, needs: string[], bot?: string): TeamRole => ({
    key: "r"+i, kind, candidates: bot ? [bot] : [], needs, input: TEAM_ROLES[kind][1], output: TEAM_ROLES[kind][2], returnTo: kind === "check" ? needs.at(-1) ?? "" : "r"+i,
  });
  const draft = children.length ? children.slice(0,20).map((t,i) => {
    const kind = /验收|检查|复验|测试/.test(t.title) ? "check" : /设计|选稿/.test(t.title) ? "design" : /需求/.test(t.title) ? "scope" : "build";
    return { ...row(kind, i, children.slice(0,20).flatMap((up,j) => edges.some(e => e.from === up.id && e.to === t.id) ? ["r"+j] : []), t.holderBot?.id), testScope: taskOwnership(store,t.id)?.testScope };
  }) : keys.map((k,i) => row(k,i,i ? ["r"+(i-1)] : []));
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
        state: r.recheck?.targetResultId ? "依据已更新" : ({ accepted:"已验收", returned:"已退回", submitted:"待验收", manual:"用户手动完成" })[r.state], summary:r.summary, verification:r.verification,
        review: [r.correction?.previousReview, r.reviewedBy === "manager" ? "直属主控" : r.reviewedBy === "user" ? "人工验收" : "", r.review, r.userReview?.review !== r.review && r.userReview?.review].filter(Boolean).join(" · ") })) });
  }
  const board: TeamBoard = { project: w.name, manager: root.holderBot?.name ?? root.title, templates, draft, people, history };
  if (raw.action === "board") return board;
  if (raw.action === "stop-recheck") {
    const c = obj(raw.correction);
    const row = history.find(t => t.recheck && t.recheck.check === c.check && t.recheck.source === c.source);
    if (!row?.recheck) throw fail("复验已变化，请刷新。");
    flow.stopTeamRecheck(taskId, row.taskId, row.recheck.check);
    return team(host, taskId, { action: "board" });
  }
  if (raw.action === "return") {
    const c = obj(raw.correction);
    const match = history.find(t => t.correction && t.correction.source === c.source && t.correction.check === c.check)?.correction;
    if (!match) throw fail("检查依据或退回位置已变化，请刷新。");
    const check = history.find(t => t.correction === match)!;
    const plan = plans.find(p => p.created?.some(row => row.taskId === check.taskId));
    if (c.repeat === true && !plan) throw fail("原小组分工已失效。");
    flow.returnTeamBasis(root.id, match.source, match.check, c.repeat === true ? plan?.id : undefined);
    return team(host, taskId, { action: "board" });
  }
  const input = obj(raw.run);
  const roles = teamRoles(input.roles), title = reusable(input.name, 60);
  if (raw.action === "save") {
    if (templates.some(t => t.name === title)) throw fail("已有同名小组，请改名另存。");
    if (roles.some(r => r.candidates.some(id => !people.some(b => b.id === id)))) throw fail("候选成员已移除。");
    templates.unshift({ name: title, roles, id: randomUUID(), reviewer: "manager", final: "user" });
    store.setKv(key, JSON.stringify(templates));
    return board;
  }
  const request = boundedText(input.request, "本次委托", 4000), operation = boundedText(input.operation, "操作编号", 100);
  const members = obj(input.members), write = strings(input.write);
  const session = flow.teamSession(taskId);
  const issues: string[] = [];
  if (!session) issues.push("请先启动或恢复当前主控会话。");
  if (root.column === "done" || root.column === "review" && flow.results(taskId).at(-1)?.state === "submitted") issues.push("请先明确重开主控任务。");
  const tasks = roles.map(r => {
    const who = String(members[r.key] ?? ""), label = TEAM_ROLES[r.kind][0];
    const person = people.find(b => b.id === who);
    if (!person?.available || !r.candidates.includes(who)) issues.push(label + "缺少可用成员，请核对候选、接收开关和项目权限。");
    if (r.kind === "check" && r.needs.some(k => members[k] === who)) issues.push("检查员不能检查自己的交付。");
    if (r.kind === "check" && write.includes(r.key)) issues.push("独立检查必须只读。");
    const target = roles.find(t => t.key === r.returnTo)!;
    const description = [request, "输入要求：" + r.input, "产出要求：" + r.output, "由直属主控验收，最终由人确认。",
      r.kind === "check" ? "检查失败时列出失败项和证据，标明退回 " + target.key + " 的具体交付版本，不修改原稿。" : "退回时在原卡修正并重提交付。"].join("\n");
    return { key:r.key, title: label + " · " + title + " " + r.key, description, completionCriteria:r.output, dependsOn:r.needs,
      ...(r.testScope && { testScope: r.testScope }),
      holderBotId:who, holderReason:"人工确认的小组分工 · " + title, permission:write.includes(r.key) ? "workspace-write" as const : "read-only" as const, route:"fallback" };
  });
  const operationKey = "team-" + operation;
  const previous = plans.find(p => p.operationId === "key:" + operationKey);
  const signature = assignmentFingerprint([title,roles,tasks]);
  if (previous && raw.action === "run") {
    if (previous.team?.signature !== signature) throw fail("操作编号已用于另一份分工，请核对原卡。");
    return { ...board, receipt:previous.id };
  }
  const fingerprint = () => {
    const manager = store.getTask(taskId), project = store.getWorkspace(w.id);
    return assignmentFingerprint([manager?.workspaceId,manager?.topicId,manager?.archivedAt,manager?.holderGeneration,manager?.column, flow.teamSession(taskId), project?.name,project?.path,project?.archivedAt,project?.allowedBotIds,
      operation, roles, tasks, host.bots.list().filter(b => tasks.some(t => t.holderBotId === b.id)).map(b => [b.id,b.name,b.enabled,b.model,b.effort,b.profileId,b.permission,b.preferences])]);
  };
  const revision = fingerprint();
  if (!issues.length) for (const t of tasks) {
    try { await host.taskPlans.holderExecutor(t.holderBotId, { workspaceId:w.id, managerTaskId:root.id, executionPermission:t.permission }, "lead"); }
    catch (e) { issues.push(t.title + " · " + (e instanceof Error ? e.message : String(e))); }
  }
  const verifyTeam = () => { if (fingerprint() !== revision) throw fail("项目、主控或成员配置已变化，请重新预览。"); };
  verifyTeam();
  if (raw.action === "preview") return { ...board, revision, issues };
  if (!session || issues.length || raw.action !== "run" || raw.revision !== revision) throw fail(issues.join("；") || "分工预览已过期，请重新核对。");
  const plan = await host.taskPlans.propose(session, { operationKey, summary: title, tasks }, { team:{ name:title, roles, signature }, verifyTeam });
  return { ...await team(host,taskId,{action:"board"}), receipt:plan.id };
}
