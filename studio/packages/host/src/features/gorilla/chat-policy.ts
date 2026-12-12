import { createHash } from "node:crypto";
import { GORILLA_CHAT_READS, GORILLA_CHAT_WRITES, type GorillaChatPolicy, type GorillaProjectPermissions } from "@amo-studio/protocol";
import { z } from "zod";
import { validDocPath } from "./chat-markdown.js";

const identity = z.object({
  botId: z.string().min(1), description: z.string().trim().min(1).max(300), capabilities: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
  audience: z.enum(["owner", "everyone"]),
});

const projectSchema = z.object({
  workspaceId: z.string().min(1),
  read: z.array(z.enum(Object.keys(GORILLA_CHAT_READS) as Array<keyof typeof GORILLA_CHAT_READS>)).refine((operations) => new Set(operations).size === operations.length),
  write: z.partialRecord(z.enum(Object.keys(GORILLA_CHAT_WRITES) as Array<keyof typeof GORILLA_CHAT_WRITES>), z.enum(["confirm", "allow"]))
    .refine((operations) => operations["task-delete"] !== "allow" && operations["task-run"] !== "allow"),
  fileRoots: z.array(z.string().trim().min(1).max(400).transform((path) => path.replaceAll("\\", "/").replace(/\/+$/u, "")).refine(validRepoPath)).max(30).optional(),
  privateOnly: z.boolean().optional(),
  docRoots: z.array(z.string().trim().max(400).transform((path) => path.replaceAll("\\", "/").replace(/\/+$/u, "")).refine(validDocPath)).max(30).optional(),
  consultBotIds: z.array(z.string().min(1)).max(3).refine((ids) => new Set(ids).size === ids.length).optional(),
}).refine((project) => (!project.write["markdown-write"] || project.read.includes("markdown-read")) &&
  (!project.read.includes("markdown-read") || !!project.docRoots?.length) && (!project.write["bot-consult"] || !!project.consultBotIds?.length));

export const policySchema = identity.extend({
  projects: z.array(projectSchema).max(100).refine((projects) => new Set(projects.map((project) => project.workspaceId)).size === projects.length),
  groupAccess: z.enum(["off", "selected"]).optional(),
  groupIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  sendGroupMessage: z.enum(["confirm", "allow"]).optional(),
  readChatAttachments: z.boolean().optional(),
  rules: z.string().trim().max(4000),
});

const legacySchema = identity.extend({
  level: z.enum(["answer", "query", "change"]), queryWorkspaceId: z.string().min(1).optional(),
  rules: z.string().trim().max(4000), confirmChanges: z.boolean().optional(),
}).refine((policy) => (policy.level === "answer" || policy.queryWorkspaceId !== undefined) && (policy.level !== "change" || policy.confirmChanges !== undefined));

export const hash = (input: string) => createHash("sha256").update(input).digest("hex");
export function validRepoPath(path: string): boolean {
  return !/[:\\\x00-\x1f]/u.test(path) && path.split("/").every((part) => !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}
export function policyKey(policy: GorillaChatPolicy): string {
  const projects = [...policy.projects].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)).map((project) => [
    project.workspaceId, [...project.read].sort(), Object.entries(project.write).sort(([left], [right]) => left.localeCompare(right)),
    ...(project.fileRoots?.length || project.privateOnly ? [[...new Set(project.fileRoots)].sort(), !!project.privateOnly] : []),
    ...(project.docRoots?.length || project.consultBotIds?.length ? [{ docs: [...new Set(project.docRoots)].sort(), bots: [...new Set(project.consultBotIds)].sort() }] : []),
  ]);
  const groupScope = policy.groupAccess || policy.sendGroupMessage ? [policy.groupAccess, policy.groupAccess === "selected" ? [...new Set(policy.groupIds)].sort() : [], policy.sendGroupMessage] : undefined;
  return hash(JSON.stringify([policy.botId, policy.description, policy.capabilities, policy.audience, policy.rules, projects, ...(groupScope || policy.readChatAttachments ? [groupScope ?? null, !!policy.readChatAttachments] : [])]));
}

export function readChatPolicy(raw: unknown): { policy: GorillaChatPolicy; legacyPolicyKey?: string; legacyWorkspaceId?: string } | undefined {
  if (raw && typeof raw === "object" && "projects" in raw) {
    const next = policySchema.safeParse(raw);
    if (next.success) return { policy: next.data };
    return undefined;
  }
  const old = legacySchema.safeParse(raw);
  if (!old.success) return undefined;
  const { level, queryWorkspaceId, confirmChanges, ...rest } = old.data;
  const projects: GorillaProjectPermissions[] = level === "answer" || !queryWorkspaceId ? [] : [{
    workspaceId: queryWorkspaceId, read: ["task-read"], write: level === "change" ? { "note-add": confirmChanges ? "confirm" : "allow" } : {},
  }];
  return { policy: { ...rest, projects }, legacyPolicyKey: hash(JSON.stringify(old.data)), ...(queryWorkspaceId ? { legacyWorkspaceId: queryWorkspaceId } : {}) };
}

export function hubPolicy(policy: GorillaChatPolicy) {
  const writes = [...policy.projects.flatMap((project) => Object.values(project.write)), ...(policy.sendGroupMessage ? [policy.sendGroupMessage] : [])];
  return {
    level: writes.length ? "change" : policy.projects.some((project) => project.read.length) ? "query" : "answer",
    audience: policy.audience, confirm: !writes.length || writes.includes("confirm"), rules: policy.rules,
  };
}
