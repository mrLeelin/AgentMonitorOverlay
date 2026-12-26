import { z } from "zod";
import type { ContextApplyInput, ContextSaveInput, SharedContext } from "@amo-studio/protocol";
import { answer, fail, write, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";

function contextReceipt({ id, rootTaskId, revision, currentVersion }: SharedContext) {
  return { id, rootTaskId, revision, currentVersion };
}

export function sharedContextTools({ service, caller }: ToolContext): AmoTool[] {
  const basis = { contextId: z.string(), version: z.number().int().positive() };
  return [
    { name: "context_get", title: "读取共同需求", description: "Default: frozen required version or the unbound root's draft. For a targeted check get outline, then chapter with bindingId and chapter number. Follow nextOffset. Partial reads cannot authorize context_adopt. Use draft to edit, history for all releases.",
      inputSchema: { taskId: z.string().optional(), section: z.enum(["required", "draft", "history", "outline", "chapter"]).optional(),
        bindingId: z.string().optional(), chapter: z.number().int().positive().optional(), offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(6000).optional() },
      readOnly: true, autoApprove: true, run: args => caller ? answer(() => args.section === "outline" || args.section === "chapter"
        ? service.sharedContext.readSection(caller.sessionId, { ...args, section: args.section })
        : service.sharedContext.getForSession(caller.sessionId, args.taskId as string | undefined, args.section as "required" | "draft" | "history" | undefined), true)
        : fail("需要 AMO 会话身份读取本任务共同需求。") },
    { name: "context_save", title: "保存共同需求草稿", description: "Management root lead only: create or edit its shared requirement draft. baseRevision=0 creates; otherwise read context_get and use its revision. Include complete body, changeNote and sources with nature user_requirement / lead_agreement / suggestion. Saves do not publish or upgrade tasks. No separate human approval within the authorized tree.", inputSchema: { rootTaskId: z.string(), baseRevision: z.number().int().nonnegative(), title: z.string(), body: z.string(), changeNote: z.string(), sources: z.array(z.object({ kind: z.enum(["user_requirement", "lead_agreement", "suggestion"]), source: z.string() })).min(1) }, readOnly: false, autoApprove: true, run: (args) => write(caller, (c) => contextReceipt(service.sharedContext.save(c.sessionId, args as unknown as ContextSaveInput))) },
    { name: "context_publish", title: "发布共同需求版本", description: "Root lead publishes its complete draft as a new immutable version using baseRevision for conflict detection. Publishing does not upgrade any task. Rollback is a new draft and publication, never rewriting a historical version.", inputSchema: { contextId: z.string(), baseRevision: z.number().int().nonnegative() }, readOnly: false, autoApprove: true, run: (args) => write(caller, (c) => contextReceipt(service.sharedContext.publishVersion(c.sessionId, String(args.contextId), args.baseRevision as number))) },
    { name: "context_apply", title: "指定受影响任务版本", description: "Lead explicitly binds selected managed taskIds to a published version of its management root. No topic/group/reference broadcasting. Queued tasks keep this version at startup. Completed historical tasks keep their original basis: explicitly reopen before upgrading them. A stable inbox notice is queued without waking a user-stopped session; queuing is not adoption.", inputSchema: { ...basis, taskIds: z.array(z.string()).min(1).max(200) }, readOnly: false, autoApprove: true, run: (args) => write(caller, (c) => service.sharedContext.apply(c.sessionId, args as unknown as ContextApplyInput)) },
    { name: "context_adopt", title: "声明采用共同需求", description: "Declare that this own main session adopts its task's exact required published version, after reading the required body with context_get. Delivered/queued notices alone never imply adoption. Obsolete bindings and ownership changes are refused.", inputSchema: basis, readOnly: false, autoApprove: true, run: (args) => write(caller, (c) => service.sharedContext.adopt(c.sessionId, { contextId: String(args.contextId), version: args.version as number })) },
  ];
}
