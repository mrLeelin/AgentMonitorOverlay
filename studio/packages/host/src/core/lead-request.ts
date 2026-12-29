import type { Store } from "../store/store.js";
import { HostError } from "./shared.js";

export const LEAD_REQUEST_GUIDANCE = "由你根据上下文判断本人最新消息是否要求当前任务转为主控。「你开一个主控吧」可以带背景和后续工作，无需单独发送。明确要求时由根主会话调用 task_set_lead，evidence 逐字摘录本人原句。仅升级对象或意图有歧义时加 confirm: true，等待本人点选。提问、举例、引用、否定、另建主控或只要求分工时不要调用。";
export const LEAD_REQUEST_INSTRUCTIONS = "Judge intent in context. Use task_set_lead for the person's latest direct request to turn THIS task into a lead, even with other instructions. Quote the exact authorizing clause in evidence. Set confirm: true if the target or intent is ambiguous. Do not call for questions, negation, examples, quotes, a separate lead or delegation alone. A confirming result requires the person's click. End the turn without retrying.";

export function latestPersonMessage(store: Store, sessionId: string): { id: string; text: string } | undefined {
  const item = store.findItems(sessionId, "user", {}, { newest: true, limit: 1 })[0];
  if (item?.type !== "user" || !item.fromPerson || item.delivery || item.queueCancelled || item.relayFromSessionId || item.delegationReport || item.botLetter || item.answersDecisionId || item.messagePurpose === "inquiry" || item.messagePurpose === "notification") {
    return;
  }
  return item;
}

export function leadRequestMessage(store: Store, sessionId: string): { id: string; text: string } {
  const item = latestPersonMessage(store, sessionId);
  if (!item) throw new HostError("bad_request", "只能根据本人最新送达的消息申请主控升级。");
  return item;
}

// 模型判断语义。Host 核验原文，风险信号只触发本人确认，不能单独授权或拒绝升级。
export function leadEvidence(store: Store, sessionId: string, raw: unknown, confirm: boolean) {
  const item = leadRequestMessage(store, sessionId);
  const evidence = typeof raw === "string" ? raw.trim() : "";
  if (!evidence || evidence.length > 2000 || !item.text.includes(evidence)) {
    throw new HostError("bad_request", "请在 evidence 中逐字摘录本人最新消息中的授权原句，不能改写或使用交接摘要。");
  }
  const text = item.text;
  const start = text.indexOf(evidence);
  const before = text.slice(0, start);
  const after = text.slice(start + evidence.length);
  // 不让后续工作中的条件、检查项或引号影响前面的直接请求。
  const context = (before + evidence).replaceAll(" ", "");
  const quoted = ["「", "『", "“", "‘", '"', "'", "`", ">"].some(mark => context.includes(mark));
  const uncertain = ["？", "?", "吗", "为什么", "能否", "能不能", "要不要", "是否", "不要", "不用", "别", "不必", "不需要", "没让", "取消", "比如", "例如", "举例", "如果", "另开", "新建", "另一个", "其他任务", "上次", "发消息", "解释"].some(word => context.includes(word));
  const otherTarget = (context.includes("让") && !context.includes("让你")) || text.includes("主控面板") || text.includes("主控设置");
  const qualifier = ["？", "?", "吗", "算了", "先别", "取消", "不要"].some(word => after.slice(0, 12).includes(word));
  const needsClick = confirm || !evidence.includes("主控") || evidence === "主控" || quoted || uncertain || otherTarget || qualifier || start !== text.lastIndexOf(evidence);
  // 确认卡保留前后的否定词、引用和问号，不单独展示模型截取的片段。
  const excerpt = needsClick ? text.slice(Math.max(0, start - 100), start + evidence.length + 100) : undefined;
  return { itemId: item.id, evidence, confirm: needsClick, excerpt };
}
