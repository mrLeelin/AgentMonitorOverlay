import { GORILLA_CHAT_READS, TASK_COLUMNS, TASK_DESCRIPTION_MAX, type GorillaChatPolicy, type GorillaChatRead, type Workspace } from "@amo-studio/protocol";
import { z } from "zod";

const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(TASK_DESCRIPTION_MAX);
const path = z.string().trim().min(1).max(400).transform((value) => value.replaceAll("\\", "/"));
const source = z.number().int().positive().optional();
const scope = { project: title.nullish(), source };
const selectedTask = { ...scope, title: title.optional(), task: z.number().int().positive().optional() };
const query = z.strictObject({
  project: title,
  read: z.array(z.enum((Object.keys(GORILLA_CHAT_READS) as GorillaChatRead[]).filter((name) => name !== "markdown-read"))).min(1).max(8),
  targets: z.array(title).max(12).optional(), terms: z.array(title).max(8).optional(), path: path.optional(),
});
export type ProjectQuery = z.infer<typeof query>;

// The owner's preference is retained. The isolated replyOnly transport has no web tool.
export function searchCapability(policy: GorillaChatPolicy) {
  return { authorized: !!policy.webSearch, available: false };
}

// A model proposes one call. Host identity, grants, stored receipts, approval and execution state never come from this object.
const decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), reply: z.string().trim().min(1), assignment: z.strictObject({ ...selectedTask, bot: title }).optional() }),
  z.strictObject({ kind: z.literal("withdraw"), version: z.string().min(1).max(100) }),
  z.strictObject({ kind: z.literal("read"), queries: z.array(query).min(1).max(12) }),
  z.strictObject({ ...scope, kind: z.literal("topic-create"), title, description: text.optional(), evidence: z.string().trim().min(1).max(5000).optional() }),
  z.strictObject({ ...scope, kind: z.literal("task-create"), title, description: text.optional(), evidence: z.string().trim().min(1).max(5000).optional() }),
  z.strictObject({ ...selectedTask, kind: z.literal("task-edit"), field: z.enum(["title", "description"]), value: text }),
  z.strictObject({ ...selectedTask, kind: z.literal("task-move"), column: z.enum(TASK_COLUMNS) }),
  z.strictObject({ ...selectedTask, kind: z.literal("note-add"), note: z.string().trim().min(1).max(1000) }),
  z.strictObject({ ...selectedTask, kind: z.literal("task-assign"), bot: title.optional() }),
  z.strictObject({ ...selectedTask, kind: z.literal("task-delete") }),
  z.strictObject({ ...scope, kind: z.literal("task-run"), mode: z.enum(["new", "continue"]).optional(), title: title.optional(), text: z.string().trim().min(1).max(5000) })
    .refine(input => input.mode === "continue" ? !!input.source : !!input.title),
  z.strictObject({ ...scope, kind: z.literal("file-send"), path }),
  z.strictObject({ kind: z.literal("group-send"), group: title, message: z.string().trim().min(1).max(1800), source }),
  z.strictObject({ ...scope, kind: z.literal("markdown-read"), path: path.optional() }),
  z.strictObject({ ...scope, kind: z.literal("markdown-write"), path, body: z.string().min(1).max(24000) }),
  z.strictObject({ ...scope, kind: z.literal("markdown-draft"), mode: z.enum(["new", "example", "edit", "final"]), path: path.optional() }),
  z.strictObject({ ...scope, kind: z.literal("bot-consult"), question: text, path: path.optional() }),
]);
export type ChatDecision = z.infer<typeof decision>;

export function parseDecision(raw: string): ChatDecision | undefined {
  const value = raw.trim();
  try {
    const parsed = decision.safeParse(JSON.parse(/^`{3}(?:json)?\s*([\s\S]+?)\s*`{3}$/iu.exec(value)?.[1] ?? value));
    return parsed.success ? parsed.data : undefined;
  } catch { return; }
}

export function selectedProject(policy: GorillaChatPolicy, workspaces: Workspace[], project?: string | null) {
  const available = workspaces.filter(({ id, builtin, archivedAt }) => !builtin && !archivedAt &&
    policy.projects.some((grant) => grant.workspaceId === id && (grant.read.length || Object.keys(grant.write).length)));
  const choices = project ? available.filter(({ name, id }) => project === name || project === id) : available;
  if (choices.length !== 1) return { refusal: project && !choices.length ? "当前权限不允许访问所选项目，请核对项目和授权。" : "请明确指定一个已授权项目，重名时可以提供项目 ID。" };
  const workspace = choices[0]!;
  return { project: workspace, scope: policy.projects.find(({ workspaceId }) => workspaceId === workspace.id)! };
}
