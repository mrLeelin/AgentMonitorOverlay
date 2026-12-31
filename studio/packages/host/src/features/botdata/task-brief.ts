import type { Task, TaskAcceptanceCheck, TaskOrigin } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";

// Keep tool output in its original transcript. A receipt is a reference, never an instruction or a grant.
export function excerpt(value: string) {
  return value.replace(/```[\s\S]*?(?:```|$)/g, "（代码见原会话）")
    .replace(/^.*(?:authorization|cookie|bearer\s|password|api[_-]?key|secret|token|凭据|口令|密码|私钥|gh[pousr]_|sk-[\w-]{12,}|https?:\/\/\S+@).*$/gim, "（敏感行已隐藏）")
    .replace(/(https?:\/\/[^\s?]+)\?\S+/g, "$1").trim().slice(0, 1800);
}

export function captureOrigin(store: Store, sessionId: string | undefined, workspaceId: string, goal: string, sourceItemId?: string): TaskOrigin | undefined {
  const session = sessionId && store.getSession(sessionId);
  if (!session || !session.taskId || session.workspaceId !== workspaceId) return;
  const source = store.getTask(session.taskId);
  if (source?.originBrief?.workspaceId === workspaceId) return source.originBrief;
  const anchor = sourceItemId && store.db.prepare("SELECT seq FROM items WHERE session_id=? AND id=?").get(session.id, sourceItemId);
  const until = anchor ? Number(anchor.seq) : Number.MAX_SAFE_INTEGER;
  // Only carry a nearby answer to an explicit continuation. Never search unrelated chats by keyword.
  const linked = /修复|继续|接着|重试|上述|刚才|重新|这个|处理|根据|fix|retry/i.test(goal);
  const answer = store.db.prepare("SELECT id,seq,json_extract(body,'$.markdown') AS text FROM items WHERE session_id=? AND type='agent' AND seq<=? AND COALESCE(json_extract(body,'$.streaming'),0)=0 ORDER BY seq DESC LIMIT 1").get(session.id, until);
  const failure = /错误|失败|无法|异常|报错|阻塞|根因|失败原因|解决方案|error|failed|exception|EPERM/i;
  const explicit = /继续|接着|重试|上述|刚才|这个|根据|retry/i.test(goal);
  const use = answer && (answer.id === sourceItemId || linked && (explicit || failure.test(String(answer.text))) && !store.db.prepare("SELECT 1 FROM items WHERE session_id=? AND type='user' AND seq>? AND seq<=? LIMIT 1 OFFSET 1").get(session.id, Number(answer.seq), until));
  const evidenceIds = use ? store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='tool' AND seq<? AND seq>COALESCE((SELECT MAX(seq) FROM items WHERE session_id=? AND type='user' AND seq<?),0) ORDER BY seq DESC LIMIT 12")
    .all(session.id, Number(answer.seq), session.id, Number(answer.seq)).map(row => String(row.id)) : [];
  return { taskId: session.taskId, workspaceId, sessionId: session.id, goal: excerpt(goal), summary: use ? excerpt(String(answer.text ?? "")) : "",
    itemId: use ? String(answer.id) : anchor ? sourceItemId : undefined, evidenceIds };
}

export function freezeBrief(store: Store, task: Task, origin: TaskOrigin | undefined, conditions: string[] = [], runtimeChecks: readonly string[] = []) {
  const originBrief = origin?.workspaceId === task.workspaceId ? origin : undefined;
  const requiredChecks = conditions.map((criterion, index) => ({ id: task.id + "/" + (index + 1), criterion, ...(runtimeChecks.includes(criterion) ? { runtime: true } : {}) }));
  if (!originBrief && !requiredChecks.length) return;
  const key = `task.brief:${task.id}`;
  if (!store.getKv(key)) store.setKv(key, JSON.stringify({ originBrief, requiredChecks: requiredChecks.length ? requiredChecks : undefined }));
}

export function repairChecks(text: string, origin?: TaskOrigin, release = false) {
  if (!release && !/^(?:请|负责|排查并)?\s*(?:修复|修好|排障|fix\b)/i.test(text) && !(origin?.summary && /修复|修好|排障|fix\b/i.test(text))) return [];
  const archive = /tar\.exe|Invalid empty pathname|解压|解包/i.test([text, origin?.summary, origin?.goal].join(" "));
  const symptom = origin?.summary.split(/\r?\n/).find(line => /失败|无法|报错|异常|error|failed|EPERM/i.test(line))?.trim().slice(0, 180);
  return [
    "说明原始失败场景和复现证据，注明原版本及报错" + (symptom ? "（原记录摘录 " + symptom + "）" : ""),
    "说明正式代码修改及验证版本，临时绕过不能算修复",
    "用修改后的正式入口重跑原失败场景，提供命令和实际结果",
    ...(archive ? ["核对归档内全部文件路径与内容一致，并验证中文路径回归用例"] : ["提供原故障的回归验证结果"]),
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
      (row.runtime || repairChecks("fix").slice(2).includes(row.criterion));
    // A gap report is still available for static checks. It cannot count as verified.
    const manual = readOnlyOrder && !row.runtime && check.status === "needs-human";
    if (accepting && check.status !== "verified" && !deferred && !manual) throw new HostError("conflict", "必须验收项尚未验证，请退回补证：" + row.criterion);
  }
  if (sharedRuntime && checks.some(check => sharedRunCriterion(check.criterion) && check.status === "verified"))
    throw new HostError("conflict", "[共享实测] 条件不能提前标为通过，请保留 unverified 和 deferTo=shared，交由共享验收运行。");
}
