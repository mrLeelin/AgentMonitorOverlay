import { createHash } from "node:crypto";
import { z } from "zod";
import type { ExternalManifest, ExternalPermission, ExternalPreview } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { parseExternal, validateExternalResult } from "./package.js";

const revision = z.uuid();
const settings = z.record(z.string().regex(/^[a-z][a-z0-9]{0,15}$/), z.string().max(512));
const permissions = z.array(z.enum(["storage", "tools", "events", "notifications.send", "tasks.read", "tasks.create"])).max(6);
const workspace = z.string().min(1).max(128);
const source = z.string().max(524288);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const previewSchema = z.strictObject({ source });
export const control = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("install"), source, digest, revision: revision.optional() }),
  z.strictObject({ action: z.literal("enable"), revision, grants: permissions, workspaceId: workspace.optional() }),
  z.strictObject({ action: z.literal("configure"), revision, settings }),
  z.strictObject({ action: z.enum(["uninstall", "disable", "rollback", "restart"]), revision }),
]);
export const inputText = z.string().max(2048);
export const invocation = z.strictObject({
  revision, kind: z.enum(["command", "panel"]), id: z.string().max(16).optional(), input: inputText.optional(),
});
export const confirmation = z.strictObject({ revision, proposalId: revision });
const saved = z.strictObject({
  source, digest, settings,
  buckets: z.array(z.strictObject({ workspaceId: workspace.optional(), data: z.unknown() })).max(16),
});
const record = z.strictObject({
  schema: z.literal(1), enabled: z.boolean(), grants: permissions, workspaceId: workspace.optional(),
  current: saved, previous: saved.optional(),
});
export type Snapshot = z.infer<typeof saved>;
export type Installation = z.infer<typeof record>;
export function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HostError("bad_request", "请检查外部插件操作和参数。");
  return parsed.data;
}
export function permissionCheck(manifest: ExternalManifest, grants: ExternalPermission[], workspaceId?: string) {
  if (!grants.every(p => manifest.permissions.includes(p)) || new Set(grants).size !== grants.length) {
    throw new HostError("read_only", "插件不能获得未声明或重复的权限。");
  }
  if ((grants.includes("tasks.read") || grants.includes("tasks.create")) && !workspaceId) {
    throw new HostError("bad_request", "请为任务权限选择一个本地工作区。");
  }
}
export function settingsFor(manifest: ExternalManifest, input: Record<string, string>, migrate = false) {
  const fields = manifest.contributes.settings;
  if (!migrate && Object.keys(input).some(key => !fields.some(field => field.id === key))) {
    throw new HostError("bad_request", "插件设置中有未声明的字段。");
  }
  return Object.fromEntries(fields.map(field => [field.id, Object.hasOwn(input, field.id) ? input[field.id]! : field.default]));
}
export function inspect(source: string): ExternalPreview {
  const { manifest } = parseExternal(source);
  return { manifest, digest: createHash("sha256").update(source).digest("hex") };
}

export function decode(id: string, text: string) {
  const result = checked(record, JSON.parse(text));
  function verify(snapshot: Snapshot) {
    const info = inspect(snapshot.source);
    if (info.manifest.id !== id || info.digest !== snapshot.digest) throw new Error("Invalid plugin record");
    snapshot.settings = settingsFor(info.manifest, snapshot.settings);
    const seen = new Set<string | undefined>();
    for (const item of snapshot.buckets) {
      if (item.data === undefined || seen.has(item.workspaceId)) throw new Error("Invalid storage");
      seen.add(item.workspaceId);
      validateExternalResult({ data: item.data }, { kind: "command", input: "", id: "", settings: {}, grants: ["storage"] });
    }
    return info;
  }
  const current = verify(result.current);
  if (result.previous) verify(result.previous);
  permissionCheck(current.manifest, result.grants, result.workspaceId);
  if (!result.enabled && (result.grants.length || result.workspaceId)) throw new Error("Invalid deactivation");
  return result;
}
