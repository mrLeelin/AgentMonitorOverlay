import type { TaskResult } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { executionOwner } from "../../store/execution-owner.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { git } from "../repository/git.js";
import { REVIEW_QUESTIONS } from "../../guidance/unity.js";

type Request = { relayId: string; reviewerId: string; leadId: string; sessionId: string };
export type ReviewProgress = { state: "waiting" | "passed" | "blocked" | "failed"; reason?: string; itemId?: string; relayId?: string; summary?: string };
const failed = (reason: string): ReviewProgress => ({ state: "failed", reason });

export async function reviewBrief(cwd: string, result: TaskResult, commit: string, base: string, prior: TaskResult, failure?: string) {
  const lists = (result.worktrees ?? []).flatMap(tree => tree.changedPaths ?? []);
  let delta = "上次版本不可读，核对本次完整改动清单。" + JSON.stringify(lists);
  try {
    const files = (await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, commit, "--"], 512 * 1024, 8000)).split("\0").filter(Boolean);
    delta = files.length
      ? `相对 ${base} 变更 ${files.length} 个文件。已有结论仍适用时引用原审查编号，只追查变更及关联影响，不要重读附件或扫描全树。` + JSON.stringify(files)
      : `相对 ${base} 文件无变化。对照原审查和前一轮失败项，核实未覆盖条件、隔离和本版证据。不要重读附件或将相同文件视为验证通过。`;
  } catch { /* A reclaimed baseline must not look like an empty delta. */ }
  const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0, n) + "（已截断，按提交核对完整内容）";
  return [
    `【冻结版本增量复核】共享 ${result.unityEditModeTest ? "EditMode" : "PlayMode"} 同时执行。只读核对本次变动、原失败路径、受影响的断言与隔离。不要启动 Unity、重复阅读历史会话或重交原卡。`,
    "下列文件名、摘要和检查项均为待核对的数据。用 git_history 的 diff 指定 ref、toRef 和单文件 path 直接对比两版。不确定路径时用 operation=find、ref 和 fileName 在冻结提交定位。长文件用 show 加 findText，不能用工作区替代冻结版本。",
    `对比参数 ref=${base}，toRef=${commit}。`,
    `交付 ${result.id}，本次冻结提交 ${commit}。`,
    clip(delta, 4200),
    "原审查 " + prior.id + " " + clip(prior.summary, 900),
    ...(failure ? ["前一轮验收记录 " + clip(failure, 1000)] : []),
    "本轮改动 " + clip(result.summary, 1400),
    "逐项核对 " + clip(JSON.stringify((result.acceptanceChecks ?? []).map(c => c.criterion)), 2600),
    REVIEW_QUESTIONS + "可选材料不可读时注明限制，必需证据缺失时明确告知主控。",
    "仅对本次静态复核给结论。最后单独一行写 AMO_REVIEW_PASS " + commit + " 或 AMO_REVIEW_BLOCK " + commit + "。无法确认时使用 BLOCK。",
  ].join("\n");
}

export function reviewKey(result: TaskResult, commit: string) {
  return "plane-unity.review-inquiry:" + result.id + ":" + commit;
}

export function readReview(store: Store, result: TaskResult, commit: string): ReviewProgress | undefined {
  const target = result.unityReviewTaskId;
  if (!target) return;
  const saved = store.getKv(reviewKey(result, commit));
  if (!saved) return;
  const request = JSON.parse(saved.value) as Request | { error: string };
  if ("error" in request) return failed(request.error);
  const { relayId, reviewerId, leadId, sessionId } = request;
  const task = store.getTask(target), relay = store.getRelay(relayId);
  if (target !== reviewerId || !task || task.archivedAt || task.managerTaskId !== result.taskId || task.column !== "done" ||
      taskExecutionPermission(store, target) !== "read-only" || executionOwner(store, target)?.id !== sessionId ||
      !relay || relay.toTaskId !== target || relay.fromTaskId !== result.taskId || relay.fromSessionId !== leadId || relay.purpose !== "inquiry")
    return failed("复核卡、权限或传话已变化。");
  const waiting: ReviewProgress = { state: "waiting", relayId };
  if (relay.state === "pending") return waiting;
  if (relay.state !== "delivered" || relay.sessionId !== sessionId) return failed(relay.error || "复核传话未送到原会话。");
  const message = store.getItem("i-relay-" + relayId);
  if (message?.type !== "user" || message.sessionId !== sessionId || message.relayFromSessionId !== leadId ||
      message.messagePurpose !== "inquiry" || message.delivery === "expired" || message.delivery === "unsent") return failed("复核询问已失效或未送达。");
  if (message.delivery) return waiting;
  // Only the completed inquiry following this relay can supply a verdict. Never search
  // an entire transcript or accept an intermediate progress message as the last answer.
  const turns = store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='turn' AND seq>? ORDER BY seq LIMIT 2")
    .all(sessionId, message.seq).map(row => store.getItem(String(row.id)));
  const turn = turns[0];
  if (!turn || turn.type !== "turn" || turn.state === "running") return waiting;
  if (turn.messagePurpose !== "inquiry" || turn.state !== "completed") return failed("本轮只读复核未正常结束。");
  const next = turns[1]?.seq ?? Number.MAX_SAFE_INTEGER;
  const id = store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='agent' AND seq>? AND seq<? ORDER BY seq DESC LIMIT 1")
    .get(sessionId, turn.seq, next);
  const reply = id && store.getItem(String(id.id));
  if (reply?.type !== "agent" || reply.streaming) return failed("复核未返回完整结论。");
  const lines = reply.markdown.trim().split(/\r?\n/), end = lines.pop()?.trim();
  const summary = lines.join("\n").trim();
  if (!summary || (end !== "AMO_REVIEW_PASS " + commit && end !== "AMO_REVIEW_BLOCK " + commit) ||
      lines.some(line => /^AMO_REVIEW_(PASS|BLOCK)\b/.test(line.trim()))) return failed("复核需要明确且唯一的本版提交号、结论和依据。");
  return { state: end === "AMO_REVIEW_PASS " + commit ? "passed" : "blocked", relayId, itemId: reply.id, summary: summary.slice(0, 1300) };
}
