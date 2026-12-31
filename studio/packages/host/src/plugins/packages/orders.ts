import type { InternalPlugin } from "../sdk.js";
import type { IntakeFacts, IntakeRules } from "../orders.js";

const fold = (text: string) => text.trim().toLowerCase();

export function intakeBranch(rules: IntakeRules, description?: string | null): string | undefined {
  if (!rules.allowCardBranch) return rules.startBranch;
  const lines = (description ?? "").split(/\r?\n/u).map(line => line.trim()).filter(line => /^起始分支\s*[:：]/u.test(line));
  if (!lines.length) return rules.startBranch;
  const branch = lines[0]!.replace(/^起始分支\s*[:：]/u, "").trim();
  if (lines.length !== 1 || !branch || /\s/u.test(branch) || branch.startsWith("amo/review/")) throw new Error("请在工单说明中只写一行「起始分支：本地分支名」，不能使用验收分支。");
  return branch;
}

export function autoIntakeMatches(rules: IntakeRules, card: IntakeFacts): boolean {
  if (rules.projectIds.length && !rules.projectIds.includes(card.projectId)) return false;
  const title = fold(card.title);
  if (rules.keywords.length && !rules.keywords.some(word => title.includes(fold(word)))) return false;
  const requester = card.requester && fold(card.requester);
  return !rules.requesters.length || (!!requester && rules.requesters.some(name => fold(name) === requester));
}

function deliveryText(parts: string[], limit: number): string {
  const sections = parts.filter(Boolean);
  let available = limit - (sections.length - 1) * 2;
  const shortestFirst = sections.map((section, index) => ({ length: section.length, index })).sort((a, b) => a.length - b.length);
  for (const [i, { index }] of shortestFirst.entries()) {
    const budget = Math.floor(available / (sections.length - i));
    const section = sections[index]!;
    const omitted = "\n（内容已截断）";
    sections[index] = section.length > budget ? section.slice(0, budget - omitted.length) + omitted : section;
    available -= sections[index]!.length;
  }
  return sections.join("\n\n");
}

const plugin: InternalPlugin<"orders.intake" | "orders.dispatch" | "orders.delivery"> = {
  id: "orders", apiVersion: 1, version: "1.0.0",
  handlers: {
    "orders.intake"({ scopes, assignments, bots, card }) {
      const scope = scopes.find(entry => autoIntakeMatches(entry.conditions, card));
      if (!scope) return { kind: "skip" };
      let startBranch: string | undefined;
      try { startBranch = intakeBranch(scope.conditions, card.description); }
      catch (error) { return { kind: "bad-branch", scopeId: scope.id, message: String(error) }; }
      const match = { kind: "match" as const, scopeId: scope.id, startBranch };
      const assignment = assignments.find(entry => entry.scopeId === scope.id);
      const title = fold(card.title);
      const route = assignment?.routes.find(entry => entry.keywords.some(word => title.includes(fold(word))));
      const lead = route?.botId ?? (assignment?.fallback === "fixed" ? assignment.botId : undefined);
      if (lead) {
        return { ...match, route: bots.some(bot => bot.id === lead && !bot.blocked)
          ? { kind: "assigned", botId: lead, method: route ? "关键词分配" : "固定主控" }
          : { kind: "wait", reason: "指定主控不可用" } };
      }
      if (assignment?.fallback === "smart") {
        const candidateBotIds = bots.filter(bot => assignment.candidateBotIds.includes(bot.id) && !bot.blocked).map(bot => bot.id);
        return { ...match, route: candidateBotIds.length && bots.some(bot => bot.id === assignment.dispatcherBotId && bot.canDispatch)
          ? { kind: "recommend", dispatcherBotId: assignment.dispatcherBotId, candidateBotIds }
          : { kind: "wait", reason: "调度机器人或候选主控不可用" } };
      }
      return { ...match, route: { kind: "wait", reason: "等待人工选择主控" } };
    },
    "orders.dispatch"({ capacity, rows }) {
      const fifo: string[] = [];
      let running = 0;
      for (const row of rows) {
        if (row.queued) {
          if (row.sameAccount) fifo.push(row.id);
        } else if (row.approved && !row.failedLead) running++;
      }
      return { ready: fifo.slice(0, Math.max(0, capacity - running)) };
    },
    "orders.delivery"({ summary, verification, acceptanceChecks, limit, pushed, integrated, bound, incompleteReport }) {
      const labels = { verified: "已验证", failed: "未通过", unverified: "未验证", "needs-human": "需人工验证" };
      if (bound || incompleteReport) {
        const clean = (value: string) => value.replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^\s，。；]+/gu, "（本地路径）")
          .replace(/(?:https?:\/\/)[^\s/@]+@/gi, "https://").replace(/\b(?:Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)\S+/gi, "（已隐藏）");
        if (incompleteReport) {
          const rows = acceptanceChecks ?? [];
          const remaining = rows.filter(row => row.status !== "verified");
          return { text: deliveryText([
            `AMO Studio · 存在未完成事项，提交发起人审核\n已验证 ${rows.length - remaining.length}/${rows.length} 项。未通过整体验收，未推送代码。`,
            ...[...remaining, ...rows.filter(row => row.status === "verified")].map(row => `【${labels[row.status]}】${clean(row.criterion)}`),
            `核对摘要\n${clean(summary)}`,
          ], limit) };
        }
        if (!bound) throw new Error("缺少项目绑定。");
        return { text: deliveryText([
          bound.automatic ? "AMO Studio · 自动核验通过，待发起人验收" : "AMO Studio · 人工验收通过",
          pushed ? `验收分支：origin/${pushed.branch}\n验收版本：${pushed.commit}\n请更新该分支至上述版本后验证。` : `验收分支：${bound.branch}\n本次仅交付结果，无代码推送。`,
          `交付摘要\n${clean(summary)}`, ...(acceptanceChecks ?? []).map(row => `【${labels[row.status]}】${clean(row.criterion)}`),
        ], limit) };
      }
      const checks = acceptanceChecks?.length ? ["逐项验证（提交时）", ...acceptanceChecks.map(({ criterion, status, detail }) =>
        `【${labels[status]}】${criterion}\n${detail}`)].join("\n") : "";
      const evidence = integrated?.evidence;
      const integration = evidence ? `已接入本地提交 ${integrated.commit}\n环境：${evidence.environment}\n已测：${evidence.tested}\n未测：${evidence.untested || "无记录"}${evidence.artifacts ? `\n证据：${evidence.artifacts}` : ""}` : "";
      return { text: deliveryText([
        "AMO Studio · 人工验收通过", pushed ? `已推送 origin/${pushed.branch}，提交 ${pushed.commit}` : "",
        `交付摘要\n${summary}`, `验证记录\n${verification}`, checks, integration,
      ], limit) };
    },
  },
};
export default plugin;
