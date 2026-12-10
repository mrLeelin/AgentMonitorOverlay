import { createHash } from "node:crypto";
import type { GorillaChatPolicy, GorillaProjectPermissions } from "@amo-studio/protocol";
import { z } from "zod";

const identity = z.object({
  botId: z.string().min(1), description: z.string().trim().min(1).max(300), capabilities: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
  audience: z.enum(["owner", "everyone"]),
});

const projectSchema = z.object({
  workspaceId: z.string().min(1),
  read: z.array(z.enum(["task-read", "topic-read"])).max(2).refine((operations) => new Set(operations).size === operations.length),
  write: z.partialRecord(z.enum(["topic-create", "task-create", "task-edit", "task-move", "note-add"]), z.enum(["confirm", "allow"])),
});

export const policySchema = identity.extend({
  projects: z.array(projectSchema).max(100).refine((projects) => new Set(projects.map((project) => project.workspaceId)).size === projects.length),
  rules: z.string().trim().max(4000),
});

const legacySchema = identity.extend({
  level: z.enum(["answer", "query", "change"]), queryWorkspaceId: z.string().min(1).optional(),
  rules: z.string().trim().max(4000), confirmChanges: z.boolean().optional(),
}).refine((policy) => (policy.level === "answer" || policy.queryWorkspaceId !== undefined) && (policy.level !== "change" || policy.confirmChanges !== undefined));

export const hash = (input: string) => createHash("sha256").update(input).digest("hex");
export function policyKey(policy: GorillaChatPolicy): string {
  const projects = [...policy.projects].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)).map((project) => [
    project.workspaceId, [...project.read].sort(), Object.entries(project.write).sort(([left], [right]) => left.localeCompare(right)),
  ]);
  return hash(JSON.stringify([policy.botId, policy.description, policy.capabilities, policy.audience, policy.rules, projects]));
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
  const writes = policy.projects.flatMap((project) => Object.values(project.write));
  return {
    level: writes.length ? "change" : policy.projects.some((project) => project.read.length) ? "query" : "answer",
    audience: policy.audience, confirm: !writes.length || writes.includes("confirm"), rules: policy.rules,
  };
}
