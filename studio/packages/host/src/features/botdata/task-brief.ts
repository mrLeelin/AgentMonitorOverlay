import type { SessionItem, Task, TaskAcceptanceCheck, TaskOrigin } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { personalChatContact } from "../../store/responsibility.js";

// Keep tool output in its original transcript. A receipt is a reference, never an instruction or a grant.
export function redactedTaskText(value: string) {
  return value.replace(/```[\s\S]*?(?:```|$)/g, "（代码见原会话）")
    .replace(/^.*(?:authorization|cookie|bearer\s|password|api[_-]?key|session[_-]?id["']?[ \t]*[:：=]|secret|token|凭据|口令|密码|私钥|gh[pousr]_|sk-[\w-]{12,}|https?:\/\/\S+@).*$/gim, "（敏感行已隐藏）")
    .replace(/(https?:\/\/[^\s?]+)\?\S+/g, "$1").trim();
}

export function excerpt(value: string) {
  return redactedTaskText(value).slice(0, 1800);
}

export function captureOrigin(store: Store, sessionId: string | undefined, workspaceId: string, goal: string, sourceItemId?: string,
  { includePreviousAnswer = false }: { includePreviousAnswer?: boolean } = {}): TaskOrigin | undefined {
  const session = sessionId && store.getSession(sessionId);
  if (!session || !session.taskId) return;
  const source = store.getTask(session.taskId);
  const selected = sourceItemId ? store.getItem(sourceItemId) : undefined;
  const anchor = selected?.sessionId === session.id ? selected : undefined;
  // An isolated answer has no native agent turn. Its own bound project can differ from the chat's default project.
  const noticeAnswer = (row?: SessionItem) => row?.type === "notice" && row.id.startsWith("bot-dialogue:") &&
    row.sessionId === session.id && !session.archivedAt && session.writer === "workbench" && row.botConversation?.kind === "answer" &&
    row.botConversation.workspaceId === workspaceId && row.botConversation.botId === source?.botId &&
    personalChatContact(store, session.id)?.id === source.botId ? row.botConversation.reply : undefined;
  const explicit = noticeAnswer(anchor);
  if (anchor?.type === "notice" && anchor.botConversation && !explicit) return;
  if (!explicit && session.workspaceId !== workspaceId) return;
  if (!explicit && source?.originBrief?.workspaceId === workspaceId) return source.originBrief;
  // Only the selected answer or an explicitly requested adjacent answer belongs to this handoff.
  // A missing/foreign anchor must not silently fall through to the newest response in the session.
  const previous = includePreviousAnswer && (!sourceItemId || anchor?.type === "user") && store.db.prepare(
    "SELECT id FROM items WHERE session_id=? AND seq<? AND (type IN ('agent','user','handoff','compaction','error','tool') OR " +
    "type='notice' AND (id LIKE 'bot-assignment:%' OR id LIKE 'bot-dialogue:%')) ORDER BY seq DESC LIMIT 1"
  ).get(session.id, anchor?.seq ?? Number.MAX_SAFE_INTEGER);
  const item = previous ? store.getItem(String(previous.id)) : anchor;
  const isolated = explicit ?? noticeAnswer(item);
  if (isolated && item) return { taskId: session.taskId, workspaceId, sessionId: session.id, goal: excerpt(goal),
    summary: excerpt(isolated), itemId: item.id, evidenceIds: [] };
  const answer = item?.type === "agent" && !item.streaming && item.phase !== "commentary" && item.markdown.trim() ? item : undefined;
  const evidenceIds = answer ? store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='tool' AND seq<? AND seq>COALESCE(" +
    "(SELECT MAX(seq) FROM items WHERE session_id=? AND type IN ('user','turn','handoff','compaction') AND seq<?),0) ORDER BY seq DESC LIMIT 12")
    .all(session.id, answer.seq, session.id, answer.seq).map(row => String(row.id)) : [];
  return { taskId: session.taskId, workspaceId, sessionId: session.id, goal: excerpt(goal), summary: answer ? excerpt(answer.markdown) : "",
    itemId: answer?.id ?? anchor?.id, evidenceIds };
}

export function freezeBrief(store: Store, task: Task, origin: TaskOrigin | undefined, conditions: string[] = [], runtimeChecks: readonly string[] = []) {
  const originBrief = origin?.workspaceId === task.workspaceId ? origin : undefined;
  const requiredChecks = conditions.map((criterion, index) => ({ id: task.id + "/" + (index + 1), criterion, ...(runtimeChecks.includes(criterion) ? { runtime: true } : {}) }));
  if (!originBrief && !requiredChecks.length) return;
  const key = `task.brief:${task.id}`;
  if (!store.getKv(key)) store.setKv(key, JSON.stringify({ originBrief, requiredChecks: requiredChecks.length ? requiredChecks : undefined }));
}

export type RepairContract = "repair" | "archive-repair";
const rerun = "用修改后的正式入口重跑原失败场景，提供命令和实际结果";
const regression = "提供原故障的回归验证结果";
const archiveRegression = "核对归档内全部文件路径与内容一致，并验证中文路径回归用例";
const legacyRuntime = new Set([rerun, regression, archiveRegression]);

export function repairChecks(contract: RepairContract | undefined, origin?: TaskOrigin): string[] {
  if (contract === undefined) return [];
  if (contract !== "repair" && contract !== "archive-repair") throw new HostError("bad_request", "不支持的修复验收类型。");
  const context = origin?.summary && excerpt(origin.summary).replace(/\s+/g, " ").slice(0, 180);
  return [
    "说明原始失败场景和复现证据，注明原版本及报错" + (context ? "（原记录摘录 " + context + "）" : ""),
    "说明正式代码修改及验证版本，临时绕过不能算修复",
    rerun,
    contract === "archive-repair" ? archiveRegression : regression,
  ];
}

export function orderCriteria(text: string): string[] {
  const rows = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (rows.length > 100 || rows.some(line => line.length > 1000))
    throw new HostError("bad_request", "请将只读工单的完成标准分行填写，最多 100 条，每条不超过 1000 字。");
  return rows;
}

// Numbering, checklist bullets and full-width brackets must not hide an explicit runtime requirement.
export const sharedRunCriterion = (criterion: string) => /(?:\[\s*共享实测\s*\]|【\s*共享实测\s*】)/u.test(criterion.normalize("NFKC"));

export function enforceRequired(task: Task, checks: TaskAcceptanceCheck[], accepting: boolean, sharedRuntime = false, readOnlyOrder = false) {
  const required = task.requiredChecks ?? [];
  if (checks.some(check => check.requiredId && !required.some(row => row.id === check.requiredId)))
    throw new HostError("bad_request", "必须验收项不属于当前任务，请读取 task_get。");
  for (const row of required) {
    const matches = checks.filter(check => check.requiredId === row.id);
    const check = matches[0];
    if (matches.length !== 1 || !check || check.criterion !== row.criterion)
      throw new HostError("bad_request", "请原样逐项提交 requiredId 和 criterion，不能漏项、重复或替换：" + row.criterion);
    if (readOnlyOrder && row.runtime && check.status === "verified")
      throw new HostError("conflict", "只读核对不能替代共享实测：" + row.criterion);
    // Old repair cards predate the runtime flag. Only allow exact known runtime conditions there.
    const deferred = sharedRuntime && !!check.deferTo && check.status === "unverified" &&
      (row.runtime || row.runtime === undefined && legacyRuntime.has(row.criterion));
    // A gap report is still available for static checks. It cannot count as verified.
    const manual = readOnlyOrder && !row.runtime && check.status === "needs-human";
    if (accepting && check.status !== "verified" && !deferred && !manual) throw new HostError("conflict", "必须验收项尚未验证，请退回补证：" + row.criterion);
  }
  if (sharedRuntime && checks.some(check => sharedRunCriterion(check.criterion) && check.status === "verified"))
    throw new HostError("conflict", "[共享实测] 条件不能提前标为通过，请保留 unverified 和 deferTo=shared，交由共享验收运行。");
}
