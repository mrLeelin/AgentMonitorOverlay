import { readFileSync } from "node:fs";
import { z } from "zod";
import type { LeadPatch, SessionItem } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { write, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import { newId } from "../../store/store.js";
import { relayExecutionStamp } from "../../store/execution-policy.js";
import { expireLeadPatch } from "../../store/lead-patches.js";
import { applyDocument, patchHash, previewDocument } from "./lead-patch-file.js";
import { leadPatchScope, type LeadPatchHost } from "./lead-patch-scope.js";

const proposal = z.object({
  path: z.string().min(1).max(512).describe("One existing documentation file relative to the current project, with / separators."),
  before: z.string().min(1).max(1000).describe("One unique complete original line, no newline."),
  after: z.string().min(1).max(1000).describe("One replacement line of plain text, no newline."),
  reason: z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]+$/u).describe("Explain this correction briefly in Chinese."),
}).strict();
const decision = z.object({ decision: z.enum(["apply", "reject"]), baseHash: z.string(), resultHash: z.string() }).strict();
const conflict = (message: string) => new HostError("conflict", message);

// A previous preview must not become valid again when a task regains the same permissions.
// Keep the grant version separate so that a stale proposal cannot block a fresh one.
function proposalScope(service: LeadPatchHost, sessionId: string) {
  const context = leadPatchScope(service, sessionId);
  const stamp = relayExecutionStamp(service.store, context.taskId);
  if (!stamp) throw conflict("主控的授权范围已变化，请重新核对任务。");
  return { ...context, scope: stamp + ":" + context.scope };
}

export function leadPatchTools(service: LeadPatchHost, caller: McpCaller | null): AmoTool[] {
  const session = caller && service.store.getSession(caller.sessionId);
  if (!session?.taskId || !service.store.getTask(session.taskId)?.lead) return [];
  return [{
    name: "task_patch_propose", title: "提议单次修改说明文档",
    description: "Current read-only lead, work/reopen turns only. Propose one plain-text correction to an existing README, CHANGELOG, RELEASE_NOTES or docs/doc/plans/help .md/.txt file in a quiet project. No code, instructions, links, config, builds or tests. This never edits a file or grants permission. Only the person can apply the stored diff once in Studio. After proposing, end the turn. Do not claim completion, resubmit or poll. Use an execution task for implementation.",
    inputSchema: proposal.shape, readOnly: false, autoApprove: true,
    run: args => write(caller, c => {
      const parsed = proposal.safeParse(args);
      if (!parsed.success) throw new HostError("bad_request", "请填写文件路径、完整原行、替换行和简短的修改原因。");
      const draft = parsed.data;
      const { store } = service;
      try {
        const context = proposalScope(service, c.sessionId);
        const preview = previewDocument(context.cwd, draft);
        const { line, baseHash, resultHash } = preview;
        const leadPatch: LeadPatch = { ...context, ...draft, line, baseHash, resultHash, state: "pending" };
        const pending = store.findItems(c.sessionId, "notice", { "leadPatch.state": "pending" }, { newest: true, limit: 1 })[0];
        const receipt = (itemId: string) => ({ itemId, path: draft.path, line, state: "pending", note: "差异待用户确认，尚未修改文件。请结束本轮，勿轮询或自行应用。后续核对时可看 task_get 的 latestLeadPatch。" });
        if (pending?.type === "notice" && pending.leadPatch) {
          const old = pending.leadPatch;
          if (old.scope === context.scope && old.path === draft.path && old.baseHash === baseHash && old.resultHash === resultHash) return receipt(pending.id);
          if (old.scope === context.scope) throw conflict("本会话已有待确认的单次修改。请先由用户处理原提案。");
          const expired = expireLeadPatch(store, { ...pending, leadPatch: old });
          service.publish({ type: "item.updated", item: expired });
        }
        const item = store.appendItem({ id: newId("i"), type: "notice", sessionId: c.sessionId, level: "info", createdAt: new Date().toISOString(),
          message: "单次修改待确认 · " + draft.path, leadPatch });
        service.publish({ type: "item.appended", item });
        return receipt(item.id);
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw conflict("无法读取单次修改的目标，请核对工作树和文件。");
      }
    }),
  }];
}

// This handler is reachable from Studio only. MCP approvals, permission presets and
// unattended agent turns cannot supply a decision, change either line or pick a new target.
export function decideLeadPatch(service: LeadPatchHost, sessionId: string, itemId: string, body: unknown): SessionItem {
  const input = decision.safeParse(body);
  if (!input.success) throw new HostError("bad_request", "请在单次修改预览中选择应用或拒绝。");
  const { store } = service;
  const row = store.getItem(itemId);
  if (!row || row.type !== "notice" || row.sessionId !== sessionId || !row.leadPatch) throw new HostError("not_found", "找不到本会话的单次修改。");
  const edit = row.leadPatch;
  if (edit.baseHash !== input.data.baseHash || edit.resultHash !== input.data.resultHash) throw conflict("预览版本不一致，请重新打开会话。");
  // A stale Studio window can submit after withdrawal has already expired this item.
  if (edit.state === "expired" && !edit.scope.startsWith(relayExecutionStamp(store, edit.taskId) + ":")) return row;
  if (edit.state !== "pending") throw conflict("这次提案已经处理，不能再次应用。");
  const decidedAt = new Date().toISOString();
  const save = (state: LeadPatch["state"], status: string, detail?: string, publish = true) => {
    const item = store.replaceItem({ ...row, level: state === "expired" || state === "unconfirmed" ? "warning" : "info",
      message: "单次修改" + status + " · " + edit.path, leadPatch: { ...edit, state, decidedAt, ...(detail ? { detail } : {}) } });
    if (publish) service.publish({ type: "item.updated", item });
    return item;
  };
  if (input.data.decision === "reject") return save("rejected", "已拒绝");
  // Consume before touching the filesystem. Even a process failure between rename and
  // receipt cannot turn a previously confirmed preview into another write capability.
  save("unconfirmed", "结果待核对", "已收到确认。若操作中断，请核对实际文件和摘要，原确认不可重用。", false);
  let replaced = false;
  try {
    const context = proposalScope(service, sessionId);
    if (context.taskId !== edit.taskId || context.cwd !== edit.cwd || context.scope !== edit.scope) throw conflict("执行权限、主控线程、工作树或交付版本已变化。请重新提出修改。");
    const preview = previewDocument(context.cwd, edit);
    if (preview.baseHash !== edit.baseHash || preview.resultHash !== edit.resultHash || preview.line !== edit.line) throw conflict("文件在预览后已变化，未覆盖新的内容。请重新提出修改。");
    applyDocument(context.cwd, edit, preview);
    replaced = true;
    if (patchHash(readFileSync(preview.file)) !== edit.resultHash) throw conflict("实际文件与预览结果不一致，请核对文件。");
  } catch (error) {
    if (replaced) return save("unconfirmed", "结果待核对", "已写入，但无法核实最终文件内容，请检查工作树。");
    return save("expired", "已失效", error instanceof HostError ? error.message : "无法安全写入，原文件未替换。请核对目录和文件访问权限。");
  }
  return save("applied", "已应用");
}
