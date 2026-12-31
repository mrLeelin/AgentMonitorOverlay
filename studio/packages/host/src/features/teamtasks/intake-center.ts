import { createHash, randomUUID } from "node:crypto";
import { manualAssignment, isCommon, parseRemoteProfileId, supportsIsolatedReply, supportsLeadRuntime, type BotInput, type IntakeCenter, type IntakeCenterView } from "@amo-studio/protocol";
import { z } from "zod";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";
import { autoIntakeRules } from "../bots/auto-intake.js";
import { botsEnabled } from "../botdata/data.js";

const INTAKE_CENTER_KEY = "team-board:intake-center";
const id = z.string().trim().min(1).max(128);
const filters = { projectIds: z.array(z.string()), requesters: z.array(z.string()) };
const conditions = z.object({
  enabled: z.boolean(), ...filters, keywords: z.array(z.string()), startBranch: z.string().optional(), allowCardBranch: z.boolean().optional(),
}).strict();
const scopeConditions = conditions.extend({
  delivery: z.object({ branch: z.string(), mode: z.enum(["auto", "manual"]) }).strict().optional(),
});
const optionalId = z.string().trim().max(128);
const legacySchema = z.object({
  enabled: z.boolean(),
  rules: z.array(z.object({ botId: id, conditions }).strict()),
  dispatch: z.object({ enabled: z.boolean(), dispatcherBotId: optionalId, ...filters, candidateBotIds: z.array(id) }).strict(),
}).strict();
const schema = z.object({
  version: z.literal(2), enabled: z.boolean(),
  scopes: z.array(z.object({ id, workspaceId: optionalId, conditions: scopeConditions }).strict()),
  assignments: z.array(z.object({
    scopeId: id, routes: z.array(z.object({ keywords: z.array(z.string()), botId: id }).strict()),
    fallback: z.enum(["fixed", "manual", "smart"]), botId: optionalId, dispatcherBotId: optionalId, candidateBotIds: z.array(id),
  }).strict()),
}).strict();

function readSettings(value: unknown): IntakeCenter {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HostError("bad_request", "请检查接单范围和内部分配设置。");
  const next = parsed.data;
  const ids = new Set(next.scopes.map((scope) => scope.id));
  if (ids.size !== next.scopes.length || new Set(next.assignments.map((a) => a.scopeId)).size !== next.assignments.length ||
      next.assignments.some((a) => !ids.has(a.scopeId))) throw new HostError("bad_request", "接单范围重复或不存在。");
  const boundProjects = new Set<string>();
  for (const scope of next.scopes) {
    const { delivery } = scope.conditions;
    scope.conditions = autoIntakeRules(scope.conditions).autoIntake!;
    if (scope.conditions.enabled && !scope.workspaceId) throw new HostError("bad_request", "请为接单范围选择本地项目。");
    if (delivery) {
      const { branch } = delivery;
      const { projectIds, startBranch, allowCardBranch, enabled } = scope.conditions;
      if (projectIds.length !== 1 || !scope.workspaceId) throw new HostError("bad_request", "绑定验收分支时，请选择一个猩球看板和一个本地项目。");
      if (!branch || branch.length > 255 || /[\s\x00-\x1f\x7f~^:?*\[\\]|\.\.|@\{|^(-|refs\/|amo\/review\/)|\.$/u.test(branch)
        || branch === "HEAD" || branch === "@" || branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) {
        throw new HostError("bad_request", "请指定有效的验收分支。");
      }
      if (allowCardBranch || (startBranch && startBranch !== branch)) throw new HostError("bad_request", "绑定验收分支后，起始分支必须与其相同，工单说明不能指定分支。");
      if (enabled && boundProjects.has(projectIds[0]!)) throw new HostError("bad_request", "同一个猩球看板只能启用一条验收分支绑定。");
      if (enabled) boundProjects.add(projectIds[0]!);
      scope.conditions = { ...scope.conditions, startBranch: branch, delivery };
    }
  }
  for (const a of next.assignments) {
    for (const route of a.routes) {
      route.keywords = autoIntakeRules({ enabled: true, keywords: route.keywords, projectIds: [], requesters: [] }).autoIntake!.keywords;
      if (!route.keywords.length) throw new HostError("bad_request", "请填写分配关键词或删除空的分配规则。");
    }
    a.candidateBotIds = [...new Set(a.candidateBotIds)];
    if (a.fallback === "fixed" && !a.botId) throw new HostError("bad_request", "请选择固定主控。");
    if (a.fallback === "smart" && (!a.dispatcherBotId || !a.candidateBotIds.length)) throw new HostError("bad_request", "请选择调度机器人和候选主控。");
  }
  return next;
}

type Host = PlatformHost<"bots">;
const empty = (): IntakeCenter => ({ version: 2, enabled: false, scopes: [], assignments: [] });
export function readIntakeSettings(store: Pick<Host["store"], "getKv">): IntakeCenter {
  const stored = store.getKv(INTAKE_CENTER_KEY);
  return stored ? readSettings(JSON.parse(stored.value)) : empty();
}
function members(host: Host) {
  const rows = host.store.db.prepare("SELECT id, data FROM studio_bots WHERE json_extract(data, '$.deletedAt') IS NULL ORDER BY rowid").all() as { id: string; data: string }[];
  return rows.map(({ id, data }) => ({ id, bot: JSON.parse(data) as BotInput }));
}

function usable(host: Host, workspaceId: string) {
  const workspace = workspaceId && host.store.getWorkspace(workspaceId);
  return workspace && !workspace.archivedAt && !isCommon(workspace) ? workspace : undefined;
}

// Freeze each old default project once. Later edits of a Bot (or its deletion) must never move a checkout or widen intake.
export function migrateIntake(host: Host): void {
  const { store } = host;
  const stored = store.getKv(INTAKE_CENTER_KEY);
  const raw = stored && JSON.parse(stored.value);
  if (raw?.version === 2) return;
  const bots = members(host);
  const old = stored ? legacySchema.parse(raw) : undefined;
  const next = empty();
  for (const { id, bot } of bots) {
    const previous = old ? old.rules.find((r) => r.botId === id)?.conditions : bot.preferences?.autoIntake;
    if (!previous) continue;
    const scopeId = randomUUID();
    const workspaceId = bot.workspaceId ?? "";
    const enabled = previous.enabled && !!usable(host, workspaceId) && bot.enabled && bot.preferences?.allowPlaneIntake !== false;
    next.scopes.push({ id: scopeId, workspaceId, conditions: { ...previous, enabled } });
    next.assignments.push({ ...manualAssignment(scopeId), fallback: "fixed", botId: id });
  }
  const ai = old?.dispatch;
  if (ai?.enabled && ai.projectIds.length && ai.dispatcherBotId && ai.candidateBotIds.length) {
    const scopeId = randomUUID();
    const workspaces = new Set(ai.candidateBotIds.map((id) => bots.find((entry) => entry.id === id)?.bot.workspaceId));
    // A legacy AI pool spanning several repositories has no unique Studio mapping. Keep it disabled for explicit setup.
    const workspaceId = workspaces.size === 1 ? [...workspaces][0] ?? "" : "";
    next.scopes.push({ id: scopeId, workspaceId, conditions: { enabled: !!usable(host, workspaceId), projectIds: ai.projectIds, keywords: [], requesters: ai.requesters } });
    next.assignments.push({ ...manualAssignment(scopeId), fallback: "smart", dispatcherBotId: ai.dispatcherBotId, candidateBotIds: ai.candidateBotIds });
  }
  next.enabled = old?.enabled ?? next.scopes.some((scope) => scope.conditions.enabled);
  store.setKv(INTAKE_CENTER_KEY, JSON.stringify(readSettings(next)));
}

export function intakeCenter(host: Host): Omit<IntakeCenterView, "lastCheck" | "pending"> {
  const available = botsEnabled(host.store);
  const stored = host.store.getKv(INTAKE_CENTER_KEY);
  let settings = empty(), warning: string | undefined;
  if (stored) {
    try { settings = readSettings(JSON.parse(stored.value)); }
    catch { warning = "本机接单设置损坏，已暂停自动接单。重新保存会替换损坏的设置。"; }
  }
  const roster = members(host);
  const bots = roster.map(({ id, bot }) => {
    const profile = host.profiles.find((p) => p.id === bot.profileId);
    const active = available && bot.enabled && !!profile && !profile.unavailable && !parseRemoteProfileId(profile.id);
    const canDispatch = !!(active && !profile.hidden && supportsIsolatedReply(profile.runtime) && host.runtime.replyOnly);
    const blocked = !available ? "本机 Bots 已停用" : !bot.enabled ? "机器人已暂停"
      : bot.preferences?.allowPlaneIntake === false ? "已关闭接收猩球工单"
      : !active || !supportsLeadRuntime(profile.runtime) ? "本机模型不可用" : undefined;
    return { id, name: bot.name, blocked, canDispatch };
  });
  const paths = settings.scopes.map(({ workspaceId }) => usable(host, workspaceId)?.path);
  if (paths.some((path, i) => !path && settings.scopes[i]!.conditions.enabled)) warning = "部分接单范围的本地项目已不可用，请重新选择。";
  else if (settings.scopes.some((s) => !s.workspaceId)) warning = "部分旧规则没有唯一的本地项目，已停用这些范围。请先选择本地项目，再启用对应范围。";
  const identities = roster.map(({ bot }) => [bot.profileId, bot.model, bot.effort, bot.purpose]);
  const revision = createHash("sha256").update(JSON.stringify([settings, bots, paths, identities, warning && stored?.value])).digest("hex");
  return { revision, settings, bots, warning };
}

export function saveIntakeCenter(host: Host, body: unknown): void {
  const request = z.object({ revision: z.string(), settings: z.unknown() }).safeParse(body);
  if (!request.success) throw new HostError("bad_request", "请检查接单设置。");
  const current = intakeCenter(host);
  if (request.data.revision !== current.revision) throw new HostError("conflict", "接单设置或机器人已变化，请重新加载后再保存。");
  const next = readSettings(request.data.settings);
  for (const scope of next.scopes) {
    if ((next.enabled || scope.conditions.delivery) && scope.conditions.enabled && !usable(host, scope.workspaceId)) throw new HostError("bad_request", "请选择可用的本地项目。");
  }
  for (const a of next.assignments) {
    if (current.settings.assignments.some((old) => JSON.stringify(old) === JSON.stringify(a))) continue;
    const targets = a.routes.map((r) => r.botId);
    if (a.fallback === "fixed") targets.push(a.botId);
    if (a.fallback === "smart") {
      if (!current.bots.some((b) => b.id === a.dispatcherBotId && b.canDispatch)) throw new HostError("bad_request", "请重新选择可用的调度机器人。");
      targets.push(...a.candidateBotIds);
    }
    if (targets.some((id) => !current.bots.some((b) => b.id === id && !b.blocked))) throw new HostError("bad_request", "请重新选择可用的主控。");
  }
  host.store.setKv(INTAKE_CENTER_KEY, JSON.stringify(next));
}
