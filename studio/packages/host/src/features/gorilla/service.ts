import { setTimeout as delay } from "node:timers/promises";
import { supportsIsolatedReply, topicWorkspaceIds, type GorillaChatGroup, type GorillaChatPolicy, type GorillaChatStatus, type GorillaProjectPermissions, type SessionItem, type Workspace } from "@amo-studio/protocol";
import { z } from "zod";
import { GORILLA_CHAT_CREDENTIAL as CREDENTIAL, PlatformFeature } from "../../platform-host.js";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { HostError } from "../../core/shared.js";
import { assertBotsEnabled } from "../botdata/data.js";
import type { CredentialStore } from "../../runtime/credentials.js";
import { discussionSchema, type Discussion, type DiscussionHistory, type DiscussionTurn } from "../../plugins/chat.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import type { Input, Operation, Output } from "../../plugins/sdk.js";
import { GorillaTeamBoard } from "./board.js";
import { agentIdentity, chatEvent, eventEnvelope, GorillaChatHub, HubFailure, type ChatEvent } from "./chat-hub.js";
import { groupAllowed, GroupError, resolveGroup } from "./chat-group.js";
import { GroupSessions } from "./chat-watch.js";
import { assignmentProposalSchema, canSuggest, columnLabel, GorillaChatActions, operationPreview, operationSchema, taskReference, taskSelection, taskSelectionSchema, TASK_RUN_TEXT_MAX, type ChatOperation, type TaskSelection } from "./chat-actions.js";
import { parseDecision, searchCapability, selectedProject, type ChatDecision, type ProjectQuery } from "./chat-decision.js";
import { continuationId, continuationText, runBinding, targetChanged, type Run } from "./chat-continuation.js";
import { hash, hubPolicy, policyKey, readChatPolicy } from "./chat-policy.js";
import { findRepoAttachment, findRepoFiles, inFileScope, makeRepoAttachment, namedFile, readRepoText, suppliedPath, validateRepoAttachment } from "./chat-files.js";
import { readLog } from "../repository/git.js";
import { readMarkdown, writeMarkdown } from "./chat-markdown.js";
import { consultBots, resolveConsultPeers } from "./chat-consult.js";
import { defaultPlanPath, planningIntent, planningProject, type PlanningIntent } from "./chat-planning.js";

const CONFIG_KEY = "gorilla.chat.config";
const RECEIPT_KEY_PREFIX = "gorilla.chat.receipt:";
const identitySchema = z.object({ id: z.string(), name: z.string(), ownerId: z.string() });
const configSchema = z.object({ robot: identitySchema, policy: z.unknown(), enabled: z.boolean(), startup: z.boolean(), ownerSessionId: z.string().optional(), legacyPolicyKey: z.string().optional(), legacyWorkspaceId: z.string().optional() });
type Config = Omit<z.infer<typeof configSchema>, "policy"> & { policy: GorillaChatPolicy | null };
const credentialsSchema = z.object({ robotId: z.string(), token: z.string().min(1) });
const receiptSchema = z.object({
  id: z.string(), robotId: z.string(), policyKey: z.string(), conversationId: z.string(), messageId: z.string(), conversation: z.string(), question: z.string(), reply: z.string(),
  at: z.string(), firstSentAt: z.number().optional(), sent: z.boolean(), reviewed: z.boolean().optional(), ownerSessionId: z.string().optional(),
  action: z.union([operationSchema, z.object({ taskId: z.string(), title: z.string(), note: z.string(), state: z.enum(["pending", "approved", "rejected"]) })]).optional(),
  actor: z.string().optional(),
  actorKey: z.string().optional(),
  submission: z.object({ version: z.string(), text: z.string(), attemptedAt: z.number().optional(), ids: z.array(z.string()).optional() }).optional(),
  replyIds: z.array(z.string()).optional(),
  tasks: z.array(taskSelectionSchema).optional(),
  proposal: assignmentProposalSchema.optional(),
  files: z.array(z.object({ workspaceId: z.string(), path: z.string(), oid: z.string() })).optional(),
  ownerDm: z.boolean().optional(),
  conversationKind: z.enum(["dm", "group", "channel"]).optional(),
  wakeReason: z.string().optional(),
  discussion: discussionSchema.optional(),
  document: z.object({ workspaceId: z.string(), root: z.string(), path: z.string(), version: z.string() }).optional(),
  documentSource: z.string().optional(),
  planThread: z.string().optional(),
  planReplyIds: z.array(z.string()).optional(),
  kickoff: z.boolean().optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
function documentReference(row?: Receipt) {
  if (row?.document) return row.document;
  const action = row?.action;
  if (action && "kind" in action && action.kind === "markdown-write" && action.state === "approved") {
    return { workspaceId: action.workspaceId, root: action.root, path: action.title, version: action.writtenVersion };
  }
}

function authorScope(row: Receipt): string {
  return hash(JSON.stringify([row.robotId, row.conversationKind, row.conversationId, row.actorKey, row.ownerSessionId]));
}

/** The discussion and the author's own document revisions are separate sources. Never follow a sibling draft. */
function documentHistory(rows: Receipt[], current: Receipt, selected: Receipt, workspaceId: string, root: string, path: string) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const result: { question: string; reply: string; version?: string }[] = [];
  const visited = new Set<string>();
  let row: Receipt | undefined = selected;
  while (row && !visited.has(row.id) && result.length < 8) {
    const doc = documentReference(row);
    if (!doc || doc.workspaceId !== workspaceId || doc.root !== root || doc.path !== path || !row.actorKey ||
        authorScope(row) !== authorScope(current) || row.policyKey !== current.policyKey) break;
    visited.add(row.id);
    result.push({ question: row.question, reply: row.reply, version: doc.version });
    row = row.documentSource ? byId.get(row.documentSource) : undefined;
  }
  return result.reverse();
}

function actorTag(row: Receipt): string | undefined {
  return row.actorKey && /^[a-f0-9]{64}$/u.test(row.actorKey) ? row.actorKey.slice(0, 12) : undefined;
}

function requestVersion(row: Receipt): string {
  const action = row.action && "kind" in row.action ? operationSchema.parse(row.action) : row.action;
  return hash(JSON.stringify([authorScope(row), row.id, row.messageId, row.at, action])).slice(0, 24);
}

class AwaitingRequester extends HostError {
  constructor() { super("conflict", "正在处理申请人的新消息，请稍后刷新请求。"); }
}

type ChatRequest = Extract<Operation, `chat.${string}`>;
function discussionTurns(rows: Receipt[]): DiscussionTurn[] {
  return rows.flatMap(({ discussion, messageId, sent, actor, question, reply }) =>
    discussion ? [{ discussion, messageId, sent, actor, question, reply }] : []);
}
const responseIdentity = z.object({ agent: agentIdentity });
const responseMe = responseIdentity.extend({ conversations: z.array(z.object({ id: z.string(), kind: z.string(), name: z.string().nullish() })).optional() });
const eventsResponse = z.object({ events: z.array(z.unknown()) });
const sentResponse = z.object({ message_ids: z.array(z.string()).min(1) });
const historyResponse = z.object({ messages: z.array(z.object({ id: z.string().optional(), text: z.string().nullish(), reply_to: z.string().nullish(), author: z.unknown() })) });
const retryWindow = 115_000;

function decode<T>(raw: string | undefined | null, schema: z.ZodType<T>): T | undefined {
  if (!raw) return undefined;
  try { return schema.parse(JSON.parse(raw)); } catch { return undefined; }
}

export class GorillaFeature extends PlatformFeature<"botLeads" | "bots" | "data" | "tasks" | "topics" | "sessions"> {
  readonly board = new GorillaTeamBoard(this.host);
  readonly hub = new GorillaChatHub(this.store, () => this.assertChatEnabled());
  readonly groupSessions = new GroupSessions(this.host, this.hub, () => {
    this.assertChatEnabled();
    const config = this.config;
    const token = config && this.token(config);
    if (!config?.enabled || !config.policy || !token || !this.active || this.active.signal.aborted) {
      throw new HostError("conflict", "请先在猩球办公设置中配对并开启机器人聊天。");
    }
    return { robot: config.robot, policy: config.policy, token, signal: this.active.signal };
  }, (work) => this.work(work), () => this.assertChatEnabled());
  private readonly actions = new GorillaChatActions(this.host);
  private active?: AbortController;
  private listener?: Promise<void>;
  private pendingStart?: boolean;
  private pausedByPlugin = false;
  private restartAfterPlugin = false;
  private workCount = 0;
  private interpretingAuthor?: string;
  private readonly shutdown = new AbortController();
  get keepsHostAlive(): boolean { return !!this.active || this.pluginBusy(); }
  private onlineState: GorillaChatStatus["state"] = "paused";
  private error?: string;
  private configuring = false;
  private stopped = false;
  private flush = false;
  private nextDiscussionDue = Infinity;
  private groups: GorillaChatGroup[] = [];

  private chatEnabled(): boolean {
    return !this.stopped && !this.pausedByPlugin && pluginEnabled(this.store, "chat");
  }

  private assertChatEnabled(): void {
    if (!this.chatEnabled()) throw new HostError("read_only", "猩球聊天插件未启用。");
  }

  private work<T>(run: () => Promise<T>): Promise<T> {
    return withPluginWork(this.store, "chat", async () => {
      this.assertChatEnabled();
      this.workCount++;
      try { return await run(); } finally { this.workCount--; }
    });
  }

  private async calculate<K extends ChatRequest>(operation: K, signal: AbortSignal, read: () => Input<K>): Promise<Output<K>> {
    const value = await callPlugin(this.store, "chat", operation, () => {
      signal.throwIfAborted();
      this.assertChatEnabled();
      return read();
    });
    signal.throwIfAborted();
    this.assertChatEnabled();
    return value;
  }

  private get config(): Config | undefined {
    const saved = decode(this.store.getKv(CONFIG_KEY)?.value, configSchema);
    if (!saved) return undefined;
    const parsed = readChatPolicy(saved.policy);
    return { ...saved, ...parsed, policy: parsed?.policy ?? null };
  }

  private token(config: Config): string | undefined {
    const secret = decode(this.options.credentials?.read(CREDENTIAL), credentialsSchema);
    return secret?.robotId === config.robot.id ? secret.token : undefined;
  }

  private save(config: Config): void {
    const previous = this.config;
    if (!config.enabled || !config.policy || !previous?.policy || previous.robot.id !== config.robot.id ||
      policyKey(previous.policy) !== policyKey(config.policy)) this.groupSessions.prune(true);
    this.store.setKv(CONFIG_KEY, JSON.stringify(config));
    this.publish({ type: "gorilla.chat.changed" });
  }

  private receiptPrefix(robotId: string): string { return RECEIPT_KEY_PREFIX + hash(robotId) + ":"; }

  private receipts(robotId: string): Receipt[] {
    return this.store.listKv(this.receiptPrefix(robotId)).flatMap((row) => {
      const receipt = decode(row.value, receiptSchema);
      return receipt ? [receipt] : [];
    }).sort((left, right) => right.at.localeCompare(left.at) || (left.discussion?.remaining ?? 0) - (right.discussion?.remaining ?? 0));
  }

  private saveReceipt(key: string, receipt: Receipt): void {
    this.store.setKv(key, JSON.stringify(receipt));
    if (receipt.action) this.publish({ type: "gorilla.chat.changed" });
    if (receipt.sent && receipt.discussion?.target) this.nextDiscussionDue = Math.min(this.nextDiscussionDue, receipt.discussion.until);
  }

  private matchesPolicy(config: Config, receipt: Receipt): boolean {
    return !!config.policy && (receipt.policyKey === policyKey(config.policy) || receipt.policyKey === config.legacyPolicyKey);
  }

  /** A switch can wait for a running turn well past the original approval, including across a Host restart. */
  assignmentApproved(key: string, taskId: string, botId: string): boolean {
    if (!this.chatEnabled()) return false;
    const config = this.config;
    if (!config?.policy || !key.startsWith(this.receiptPrefix(config.robot.id))) return false;
    const receipt = decode(this.store.getKv(key)?.value, receiptSchema);
    if (!receipt || !this.matchesPolicy(config, receipt)) return false;
    const action = this.operation(config, receipt);
    return action?.kind === "task-assign" && action.state === "approved" && action.taskId === taskId && action.botId === botId &&
      !!this.grant(config.policy, action, receipt);
  }

  private operation(config: Config, receipt: Receipt): ChatOperation | undefined {
    const action = receipt.action;
    if (!action || "kind" in action) return action;
    return config.legacyWorkspaceId && receipt.policyKey === config.legacyPolicyKey
      ? { ...action, kind: "note-add", workspaceId: config.legacyWorkspaceId, before: "" } : undefined;
  }

  private grant(policy: GorillaChatPolicy | null, operation: ChatOperation, receipt: Pick<Receipt, "conversationKind" | "conversationId" | "ownerDm">) {
    if (!policy || (receipt.conversationKind !== "dm" && !this.groupAllowed(policy, receipt.conversationId))) return undefined;
    if (operation.kind === "group-send") return this.groupAllowed(policy, operation.groupId) ? policy.sendGroupMessage : undefined;
    const project = this.store.getWorkspace(operation.workspaceId);
    if (!project || project.builtin || project.archivedAt) return undefined;
    const scope = policy?.projects.find((grant) => grant.workspaceId === operation.workspaceId);
    if (!scope || (scope.privateOnly && receipt.conversationKind !== "dm") ||
      (operation.kind === "file-send" && !inFileScope(scope, operation.file.path))) return undefined;
    if (operation.kind === "markdown-write") {
      if (project.path !== operation.root) return undefined;
      if (!scope.read.includes("markdown-read") || (scope.docRoots?.length && !scope.docRoots.some((dir) => operation.title.startsWith(dir + "/")))) return undefined;
    }
    if (operation.kind === "bot-consult") {
      if (!receipt.ownerDm || receipt.conversationKind !== "dm" || project.path !== operation.root) return undefined;
      const path = operation.document?.path;
      if (path && (!scope.read.includes("markdown-read") || (scope.docRoots?.length && !scope.docRoots.some((dir) => path.startsWith(dir + "/"))))) return undefined;
      if (operation.peers.some(({ id }) => !scope.consultBotIds?.includes(id) || id === policy.botId)) return undefined;
    }
    // The assignment itself may be automatic. Starting a local session always needs its own grant and approval.
    if (operation.kind === "task-assign" && operation.execution) {
      return scope.write["task-assign"] && scope.write["task-run"] === "confirm" ? "confirm" : undefined;
    }
    return scope.write[operation.kind];
  }

  private groupAllowed(policy: GorillaChatPolicy, conversationId: string): boolean {
    return groupAllowed(policy, conversationId);
  }

  private approvalIssue(config: Config, receipt: Receipt): string | undefined {
    if (!actorTag(receipt) || !receipt.submission) return "旧请求缺少可核验的申请人身份或送审版本。请让原申请人重新发起。";
    if (receipt.submission.version !== requestVersion(receipt)) return "送审后请求内容已变化。请让原申请人重新发起。";
    if (((receipt.ownerDm || config.policy?.audience === "owner") && receipt.actorKey !== hash(config.robot.ownerId)) ||
        (receipt.ownerDm && this.liveSession(config.ownerSessionId)?.id !== receipt.ownerSessionId)) {
      return "原申请人或私聊绑定已变化。请让原申请人重新发起。";
    }
    const action = receipt.action;
    if (action && "kind" in action && action.kind === "task-run" && action.continuation) {
      try { this.checkContinuation(receipt, action); } catch { return targetChanged().message; }
    }
  }

  private pendingActions(config: Config, receipts: Receipt[]) {
    return receipts.flatMap((receipt) => {
      if (receipt.action?.state !== "pending") return [];
      const action = this.operation(config, receipt);
      if (!action || !this.matchesPolicy(config, receipt) || this.grant(config.policy, action, receipt) !== "confirm") return [];
      const workspace = action.kind === "group-send" ? "猩球群聊" : this.store.getWorkspace(action.workspaceId)!.name;
      return [{ receipt, action, summary: { id: receipt.id, workspace, operation: action.kind, target: action.title } }];
    });
  }

  attention() {
    this.assertChatEnabled();
    const config = this.config;
    return config ? this.pendingActions(config, this.receipts(config.robot.id)).map(({ summary }) => summary) : [];
  }

  status(): GorillaChatStatus {
    this.assertChatEnabled();
    const config = this.config;
    if (!config) return { robot: null, policy: null, state: "unpaired", startup: true, recent: [], requests: [] };
    const state = !this.token(config) ? "expired" : !config.policy ? "setup" : this.onlineState;
    const ownerSession = this.liveSession(config.ownerSessionId);
    const receipts = this.receipts(config.robot.id);
    const error = this.error ?? (receipts.some((receipt) => receipt.reviewed) ? "有猩球回复的发送结果待核对，请在原对话查看。" : undefined);
    return {
      robot: { name: config.robot.name }, policy: config.policy, state, startup: config.startup,
      ...(this.groups.length ? { groups: this.groups } : {}),
      ...(ownerSession ? { ownerSession: { id: ownerSession.id, title: ownerSession.title } } : {}),
      ...(error ? { error } : {}),
      recent: receipts.filter((receipt) => receipt.sent).slice(0, 8).map(({ id, conversation, question, reply, at }) => ({ id, conversation, question, reply, at })),
      requests: this.pendingActions(config, receipts).map(({ receipt, action, summary }) => {
        const issue = this.approvalIssue(config, receipt);
        return { ...summary, conversation: receipt.conversation, actor: receipt.actor, actorTag: actorTag(receipt), change: operationPreview(action),
          canApprove: !issue, ...(issue ? { approvalIssue: issue } : {}) };
      }),
    };
  }

  async pair(code: unknown): Promise<GorillaChatStatus> {
    this.assertChatEnabled();
    if (typeof code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(code.trim())) throw new HostError("bad_request", "请输入猩球办公发放的配对码。");
    const credentials = this.options.credentials;
    if (!credentials || !("write" in credentials)) throw new HostError("runtime_error", "无法使用本机凭据管理器保存聊天连接。");
    return this.change(async () => {
      const result = await this.hub.request("POST", "/pair", responseIdentity.extend({ token: z.string().min(1) }), { signal: this.shutdown.signal, body: { code: code.trim().toUpperCase() } });
      const { id, name, owner } = result.agent;
      if (!owner?.id) throw new HostError("runtime_error", "猩球办公未返回机器人主人的身份，请重新生成配对码。");
      if (this.stopped) throw new HostError("conflict", "Studio 正在退出。");
      (credentials as CredentialStore).write(CREDENTIAL, JSON.stringify({ robotId: id, token: result.token }));
      const old = this.config;
      this.groups = [];
      this.save({ robot: { id, name, ownerId: owner.id }, policy: null, enabled: false, startup: old?.startup ?? true });
    });
  }

  private usablePolicy(policy: GorillaChatPolicy) {
    assertBotsEnabled(this.store);
    const bot = this.f.bots.bot(policy.botId);
    const profile = this.profiles.find((candidate) => candidate.id === bot.profileId);
    if (!bot.enabled || !supportsIsolatedReply(profile?.runtime) || !this.runtime.replyOnly) {
      throw new HostError("bad_request", "请选择已启用且支持独立文本回复的 Codex 或 Claude Bot。");
    }
    return bot;
  }

  async policy(raw: unknown): Promise<GorillaChatStatus> {
    this.assertChatEnabled();
    const parsed = readChatPolicy(raw);
    if (!parsed) throw new HostError("bad_request", "请检查机器人介绍、能力和各项目的权限设置。");
    const { policy } = parsed;
    const expected = raw && typeof raw === "object" && "expectedPolicy" in raw ? raw.expectedPolicy : undefined;
    const expectedKey = expected === null ? null : expected === undefined ? undefined : readChatPolicy(expected)?.policy;
    if (expected !== undefined && expectedKey === undefined) throw new HostError("bad_request", "权限版本无效，请重新打开设置。");
    this.usablePolicy(policy);
    for (const { workspaceId, consultBotIds, write } of policy.projects) {
      if (write["bot-consult"]) this.consultPeers(policy, consultBotIds!);
      const project = this.store.getWorkspace(workspaceId);
      if (!project || project.archivedAt || project.builtin) throw new HostError("bad_request", "请移除已归档或不可用的项目后重试。");
    }
    return this.change(async () => {
      const config = this.config;
      const token = config && this.token(config);
      if (!config || !token) throw new HostError("bad_request", "请先配对机器人。");
      if (expectedKey !== undefined && (expectedKey === null ? config.policy !== null : !config.policy || policyKey(config.policy) !== policyKey(expectedKey))) {
        throw new HostError("conflict", "权限已在其他窗口修改，请取消本次编辑后重新打开。");
      }
      const { agent } = await this.hub.request("PATCH", "/me", responseIdentity, { token, signal: this.shutdown.signal, body: {
        description: policy.description, capabilities: policy.capabilities,
        policy: hubPolicy(policy),
      } });
      if (agent.id !== config.robot.id || agent.owner?.id !== config.robot.ownerId) throw new HostError("conflict", "猩球机器人的身份有变化，请重新配对。");
      if (this.stopped) throw new HostError("conflict", "Studio 正在退出。");
      this.store.transaction(() => {
        // An approval can travel across an unrelated project change, but never across revoked access or a changed audience.
        for (const receipt of this.receipts(config.robot.id)) {
          const action = this.operation(config, receipt);
          if (action?.state !== "pending" || !this.matchesPolicy(config, receipt)) continue;
          const keep = this.grant(policy, action, receipt) === "confirm" && config.policy?.audience === policy.audience && config.policy?.botId === policy.botId && config.policy?.rules === policy.rules;
          this.saveReceipt(this.receiptPrefix(config.robot.id) + hash(receipt.id), { ...receipt, policyKey: policyKey(policy), action: keep ? action : { ...action, state: "revoked" } });
        }
        this.save({ ...config, robot: { ...config.robot, name: agent.name }, policy, legacyPolicyKey: undefined, legacyWorkspaceId: undefined });
      });
      return config.enabled;
    });
  }

  reception(enabled: unknown): GorillaChatStatus {
    this.assertChatEnabled();
    if (typeof enabled !== "boolean") throw new HostError("bad_request", "请选择是否接收猩球消息。");
    if (this.configuring) throw new HostError("conflict", "正在保存猩球配置，请稍后重试。");
    const config = this.config;
    if (!config?.policy || !this.token(config)) throw new HostError("bad_request", "请先配对并保存权限。");
    if (enabled) this.usablePolicy(config.policy);
    this.save({ ...config, enabled });
    if (enabled) this.start(false);
    else this.pause();
    return this.status();
  }

  startup(startup: unknown): GorillaChatStatus {
    this.assertChatEnabled();
    const config = this.config;
    if (typeof startup !== "boolean" || !config || this.configuring) throw new HostError("bad_request", "暂时无法修改启动设置。");
    this.save({ ...config, startup });
    return this.status();
  }

  private liveSession(id: string | undefined) {
    const session = id ? this.store.getSession(id) : undefined;
    return session && !session.archivedAt && session.runtime !== "remote" && session.kind === "main" ? session : undefined;
  }

  binding(sessionId: unknown): GorillaChatStatus {
    this.assertChatEnabled();
    const config = this.config;
    if (!config?.policy || this.configuring) throw new HostError("conflict", "请先完成配对和权限设置。");
    if (sessionId !== null && (typeof sessionId !== "string" || !this.liveSession(sessionId))) {
      throw new HostError("bad_request", "请选择一个未归档的本地主会话。");
    }
    const running = !!this.active || this.pendingStart !== undefined;
    this.pause();
    this.save({ ...config, ownerSessionId: sessionId ?? undefined });
    if (running) this.start(false);
    return this.status();
  }

  private mirror(receipt: Receipt): void {
    const current = this.config;
    const session = current?.robot.id === receipt.robotId && current.ownerSessionId === receipt.ownerSessionId ? this.liveSession(receipt.ownerSessionId) : undefined;
    if (!session) return;
    const id = `gorilla-reply-${hash(receipt.robotId + ":" + receipt.id)}`;
    if (this.store.getItem(id)) return;
    this.publish({ type: "item.appended", item: this.store.appendItem({
      id, sessionId: session.id, type: "notice", level: "info", createdAt: receipt.at,
      message: `猩球办公 · 主人私聊\n来信：${receipt.question}\n回复：${receipt.reply}`,
    }) });
  }

  decide(eventId: unknown, approve: unknown): Promise<GorillaChatStatus> {
    return this.work(() => this.decideActive(eventId, approve));
  }

  private async decideActive(eventId: unknown, approve: unknown): Promise<GorillaChatStatus> {
    const config = this.config;
    if (!config?.policy || this.configuring || typeof eventId !== "string" || typeof approve !== "boolean") {
      throw new HostError("bad_request", "猩球审批请求不可用，请刷新设置。");
    }
    const key = this.receiptPrefix(config.robot.id) + hash(eventId);
    const receipt = decode(this.store.getKv(key)?.value, receiptSchema);
    const action = receipt && this.operation(config, receipt);
    if (!receipt || action?.state !== "pending" || !this.matchesPolicy(config, receipt) || this.grant(config.policy, action, receipt) !== "confirm") throw new HostError("conflict", "请求已经处理或权限已变更，请刷新设置。");
    if (approve) {
      // Old receipts remain rejectable. A display name cannot repair missing author or original submission identity.
      const issue = this.approvalIssue(config, receipt);
      if (issue) throw new HostError("conflict", issue);
      if (this.interpretingAuthor === authorScope(receipt)) throw new AwaitingRequester();
      this.usablePolicy(config.policy);
    }
    try {
      await this.finishAction(key, receipt, action, approve, this.shutdown.signal);
    } catch (error) {
      this.shutdown.signal.throwIfAborted();
      if (!(error instanceof HostError) || error instanceof AwaitingRequester) throw error;
      const current = decode(this.store.getKv(key)?.value, receiptSchema);
      if (current?.action?.state !== "pending" || current.policyKey !== receipt.policyKey) throw error;
      this.saveReceipt(key, { ...receipt, action: { ...action, state: "revoked" }, reply: error.message });
      this.flush = true;
      throw error;
    }
    this.flush = true;
    return this.status();
  }

  private async finishAction(key: string, receipt: Receipt, action: ChatOperation, approve: boolean, signal?: AbortSignal): Promise<Receipt> {
    signal?.throwIfAborted();
    this.assertChatEnabled();
    if (!approve) {
      const rejected = { ...receipt, action: { ...action, state: "rejected" as const }, reply: "主人没有批准这次操作。" };
      this.saveReceipt(key, rejected);
      return rejected;
    }
    const commit = () => {
      const live = this.config;
      if (receipt.action?.state === "pending") {
        const current = decode(this.store.getKv(key)?.value, receiptSchema);
        if (current && this.interpretingAuthor === authorScope(current)) throw new AwaitingRequester();
        if (current?.action?.state !== "pending" || current.policyKey !== receipt.policyKey || requestVersion(current) !== requestVersion(receipt) ||
            !live || this.approvalIssue(live, current)) {
          throw new HostError("conflict", "请求内容、会话或审批状态已变化，请刷新设置。");
        }
      }
      if (!live?.policy || live.robot.id !== receipt.robotId || !this.matchesPolicy(live, receipt) ||
          this.grant(live.policy, action, receipt) !== (receipt.action?.state === "pending" ? "confirm" : "allow")) {
        throw new HostError("conflict", "请求权限已变更，请重新发起。");
      }
      let reply: string;
      if (action.kind === "markdown-write") {
        const scope = live.policy.projects.find((project) => project.workspaceId === action.workspaceId)!;
        action.writtenVersion = writeMarkdown(action.root, scope.docRoots ?? [], action.title, action.version, action.body);
        reply = (action.version === null ? "已创建" : "已更新") + (receipt.kickoff ? "开工总文档" : "本地文档") + "「" + action.title + "」，未提交 Git。" +
          (receipt.kickoff ? "尚未启动任务。" : receipt.planThread ? "敲定后可对我说“生成开工总文档”，我会更新这份文件。" : "");
      } else reply = this.actions.apply(action, key, receipt.conversation);
      const finished = { ...receipt, action: { ...action, state: "approved" as const }, reply };
      this.saveReceipt(key, finished);
      return finished;
    };
    if (action.kind !== "task-assign") return this.host.transaction(commit);
    // The channel check can yield to a rejection or policy change. Save the approval and holder request atomically.
    const operationId = `gorilla-${hash(key)}`;
    // Legacy receipts did not preview local execution and can only authorize a non-starting assignment.
    const gorilla = { receiptKey: key, workspaceId: action.workspaceId, execution: action.execution ?? null };
    await this.f.botLeads.holders.request(action.taskId, { botId: action.botId, operationId }, { by: "person", gorilla }, () => {
      signal?.throwIfAborted();
      const config = this.config;
      const current = decode(this.store.getKv(key)?.value, receiptSchema);
      const expectedGrant = receipt.action?.state === "pending" ? "confirm" : "allow";
      const unchanged = expectedGrant === "confirm" ? current?.action?.state === "pending" && current.policyKey === receipt.policyKey : !current;
      if (!this.chatEnabled() || this.configuring || !config?.policy || config.robot.id !== receipt.robotId || !this.matchesPolicy(config, receipt) ||
          !unchanged || this.grant(config.policy, action, receipt) !== expectedGrant) {
        throw new HostError("conflict", "请求已经处理或权限已变更，请刷新设置。");
      }
      this.usablePolicy(config.policy);
      commit();
    });
    // An idempotent retry returns the existing holder request without calling the commit callback again.
    const saved = decode(this.store.getKv(key)?.value, receiptSchema);
    if (saved?.action?.state !== "approved") throw new HostError("conflict", "没有找到已批准的指派记录，请刷新设置。");
    return saved;
  }

  private change(update: () => Promise<boolean | void>): Promise<GorillaChatStatus> {
    return this.work(() => this.changeActive(update));
  }

  private async changeActive(update: () => Promise<boolean | void>): Promise<GorillaChatStatus> {
    if (this.configuring || this.stopped) throw new HostError("conflict", "猩球聊天正在保存配置或关闭。");
    const running = !!this.active || this.pendingStart !== undefined;
    this.configuring = true;
    this.pause();
    try {
      await this.listener;
      this.assertChatEnabled();
      if (await update()) this.start(false);
      return this.status();
    } catch (cause) {
      if (running) this.start(false);
      if (cause instanceof HostError) throw cause;
      if (cause instanceof HubFailure && cause.status < 500) throw new HostError("bad_request", "猩球办公拒绝了配对或权限设置，请检查配对码和机器人状态。");
      throw new HostError("runtime_error", "无法保存猩球办公连接，请检查网络和本机凭据管理器后重试。");
    } finally { this.configuring = false; }
  }

  start(onHostStartup = true): void {
    if (this.active || !this.chatEnabled()) return;
    if (this.listener) {
      this.pendingStart = (this.pendingStart ?? true) && onHostStartup;
      this.onlineState = "connecting";
      return;
    }
    if (onHostStartup) this.groupSessions.prune();
    const config = this.config;
    if (!config?.policy || !config.enabled || (onHostStartup && !config.startup)) return;
    const token = this.token(config);
    if (!token) return;
    const controller = new AbortController();
    this.active = controller;
    this.onlineState = "connecting";
    this.error = undefined;
    this.listener = this.listen(config, config.policy, token, controller.signal).finally(() => {
      if (this.active === controller) this.active = undefined;
      this.listener = undefined;
      const pending = this.pendingStart;
      this.pendingStart = undefined;
      if (pending !== undefined) this.start(pending);
    });
  }

  private pause(): void {
    this.pendingStart = undefined;
    this.active?.abort();
    this.active = undefined;
    this.onlineState = "paused";
    this.error = undefined;
  }

  pluginBusy(): boolean { return this.workCount > 0; }

  async pausePlugin(): Promise<void> {
    if (!this.pausedByPlugin) {
      if (this.pluginBusy()) throw new HostError("conflict", "猩球聊天正在处理操作，请稍后停用。");
      this.restartAfterPlugin = !!this.active || this.pendingStart !== undefined;
      this.pausedByPlugin = true;
      this.pause();
    }
    await this.listener;
  }

  resumePlugin(connected = true): void {
    const wasRunning = this.restartAfterPlugin;
    this.restartAfterPlugin = false;
    this.pausedByPlugin = false;
    // A replacement Host may expose HTTP before its background workflows have been connected.
    if (connected) this.start(!wasRunning);
  }

  stop(): void {
    this.stopped = true;
    this.shutdown.abort();
    this.pause();
  }

  private async listen(config: Config, policy: GorillaChatPolicy, token: string, signal: AbortSignal): Promise<void> {
    let retry = 1000;
    while (!signal.aborted) {
      try {
        const { agent, conversations } = await this.hub.request("GET", "/me", responseMe, { token, signal });
        signal.throwIfAborted();
        if (agent.id !== config.robot.id || agent.owner?.id !== config.robot.ownerId) throw new HubFailure(401);
        this.groups = (conversations ?? []).filter(({ kind }) => kind === "group").map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
        this.error = undefined;
        await this.flushReceipts(config, policy, token, signal, true);
        this.nextDiscussionDue = 0;
        let wait = 1;
        while (!signal.aborted) {
          // Serialize deadline processing with inbound events so a last-second reply cannot race a second summary.
          if (Date.now() >= this.nextDiscussionDue) await this.closeDueDiscussions(config, policy, token, signal);
          wait = Math.min(wait, Math.max(1, Math.ceil((this.nextDiscussionDue - Date.now()) / 1000)));
          const { events } = await this.hub.request("GET", `/events?wait=${wait}&max=1`, eventsResponse, { token, signal, wait: 35_000 });
          signal.throwIfAborted();
          this.onlineState = "online";
          retry = 1000;
          wait = 25;
          if (this.flush) await this.flushReceipts(config, policy, token, signal);
          for (const event of events) {
            signal.throwIfAborted();
            await this.work(() => this.handle(config, policy, event, token, signal));
          }
          if (!events.length && wait === 25) await delay(250, undefined, { signal });
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof HubFailure && [401, 403].includes(cause.status)) {
          this.onlineState = "expired";
          this.error = "猩球聊天连接已失效，请重新配对。";
          return;
        }
        this.onlineState = "reconnect";
        this.error = "猩球聊天暂时无法连接，Studio 会自动重试。";
        await delay(retry, undefined, { signal }).catch(() => undefined);
        retry = Math.min(retry * 2, 30_000);
      }
    }
  }

  private async flushReceipts(config: Config, policy: GorillaChatPolicy, token: string, signal: AbortSignal, restore = false): Promise<void> {
    this.flush = false;
    const robotId = config.robot.id;
    const binding = this.liveSession(config.ownerSessionId)?.id;
    for (const receipt of this.receipts(robotId).reverse()) {
      signal.throwIfAborted();
      if (receipt.sent && restore) this.mirror(receipt);
      else if (!receipt.sent && receipt.reply && !receipt.reviewed && this.matchesPolicy(config, receipt) && (!receipt.ownerSessionId || receipt.ownerSessionId === binding)) {
        await this.work(() => this.reply(this.receiptPrefix(robotId) + hash(receipt.id), receipt, policy, token, signal));
      }
    }
  }

  private authorizedDiscussion(config: Config, event: ChatEvent, state: Discussion, human: boolean, rows: DiscussionTurn[]): boolean {
    if (state.until <= Date.now() || state.target !== undefined || state.sentIds !== undefined) return false;
    if (human) {
      const mentions = new Set(event.message.mentions?.map(({ agent_id }) => agent_id));
      return state.root === event.id && state.starter === event.message.author.id && mentions.has(config.robot.id) &&
        state.peers.every((peer) => peer !== config.robot.id && mentions.has(peer));
    }
    const peer = event.message.author.agent_id;
    const previous = rows.find(({ discussion }) => discussion?.root === state.root);
    const turn = previous?.discussion;
    return !!peer && peer !== config.robot.id && !!previous?.sent && !!turn?.target && turn.peers.includes(peer) &&
      state.starter === turn.starter && state.started === turn.started && state.until <= turn.until && state.remaining < turn.remaining &&
      state.peers.every((candidate) => turn.peers.includes(candidate));
  }

  private async handle(config: Config, policy: GorillaChatPolicy, raw: unknown, token: string, signal: AbortSignal): Promise<void> {
    const envelope = eventEnvelope.safeParse(raw);
    if (!envelope.success || envelope.data.agent_id !== config.robot.id) return;
    const { id } = envelope.data;
    const event = chatEvent.safeParse(raw);
    const group = event.success && event.data.conversation.kind === "group" && this.groupAllowed(policy, event.data.conversation.id);
    const human = event.success && event.data.message.author.kind === "human" && !!event.data.message.author.id && !event.data.message.author.agent_id && (event.data.wake.hops ?? 0) === 0 &&
      ((event.data.conversation.kind === "dm" && event.data.wake.reason === "dm") || (group && ["mention", "reply"].includes(event.data.wake.reason))) &&
      (policy.audience === "everyone" || event.data.message.author.id === config.robot.ownerId);
    const peer = group && event.data.message.author.kind === "agent" && ["discuss", "reply"].includes(event.data.wake.reason);
    let rows: DiscussionTurn[] = [];
    const incoming = event.success && event.data.type === "message.created" &&
      (human || peer) && (event.data.message.text?.trim() || (human && policy.readChatAttachments && event.data.message.attachments?.length))
      ? await this.calculate("chat.incoming", signal, () => {
        const { id, agent_id, time, conversation, message, wake } = event.data;
        if (peer) rows = discussionTurns(this.receipts(config.robot.id).filter((row) => row.conversationId === conversation.id && this.matchesPolicy(config, row)));
        const { kind, id: authorId, agent_id: authorAgent } = message.author;
        return { event: { id, agent_id, time, conversation: { kind: conversation.kind }, wake,
          message: { time: message.time, text: message.text, reply_to: message.reply_to, mentions: message.mentions,
            author: { kind, id: authorId, agent_id: authorAgent } } },
          rows, now: Date.now(), discuss: group, robotName: config.robot.name };
      })
      : undefined;
    const discussion = incoming?.discussion;
    if (!event.success || !incoming || (!human && !discussion) ||
        (discussion && (!group || !this.authorizedDiscussion(config, event.data, discussion.state, human, rows)))) {
      if (event.success && event.data.wake.reason === "discuss") {
        this.log("Gorilla discussion ignored " + JSON.stringify({ ref: hash(id).slice(0, 12), groupAllowed: group, hasWindow: !!event.data.wake.discussion, hops: event.data.wake.hops }));
      }
      await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
      return;
    }
    const data = event.data;
    const ownerDm = data.conversation.kind === "dm" && data.message.author.id === config.robot.ownerId;
    const effectivePolicy = ownerDm ? policy : { ...policy, projects: policy.projects.filter(({ privateOnly }) => !privateOnly || data.conversation.kind === "dm").map((project) => {
      const write = { ...project.write };
      delete write["bot-consult"];
      return { ...project, write, consultBotIds: undefined };
    }) };
    const ownerSessionId = data.conversation.kind === "dm" && data.message.author.id === config.robot.ownerId ? this.liveSession(config.ownerSessionId)?.id : undefined;
    const key = this.receiptPrefix(config.robot.id) + hash(id);
    let receipt = decode(this.store.getKv(key)?.value, receiptSchema);
    // A duplicate envelope cannot change who submitted a pending operation or where its reply goes.
    if (receipt && (receipt.conversationId !== data.conversation.id || receipt.messageId !== data.message.id ||
        (receipt.actorKey && (!human || receipt.actorKey !== hash(data.message.author.id))))) {
      await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
      return;
    }
    if (!receipt && human && group && !discussion && data.wake.reason === "mention" && data.message.text?.trim() &&
        await this.groupSessions.route(data)) {
      await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
      return;
    }
    if (receipt && (receipt.sent || receipt.reviewed || receipt.action?.state === "revoked" || ((receipt.firstSentAt || receipt.action?.state === "approved" || receipt.action?.state === "rejected") && !this.matchesPolicy(config, receipt)))) {
      await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
      return;
    }
    if (receipt && receipt.ownerSessionId !== ownerSessionId && (receipt.firstSentAt || receipt.action?.state === "approved" || receipt.action?.state === "rejected")) {
      await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
      return;
    }
    if (receipt && (!this.matchesPolicy(config, receipt) || (receipt.ownerSessionId !== ownerSessionId && receipt.action?.state !== "pending"))) receipt = undefined;
    await this.hub.request("POST", "/events/extend", z.unknown(), { token, signal, body: { ids: [id], seconds: 240 } });
    signal.throwIfAborted();
    if (!receipt) {
      const { question, request } = incoming;
      receipt = { id, robotId: config.robot.id, policyKey: policyKey(policy), conversationId: data.conversation.id, conversationKind: data.conversation.kind, messageId: data.message.id, conversation: data.conversation.name || (data.conversation.kind === "dm" ? "私聊" : "群聊"), question, reply: "", at: new Date().toISOString(), sent: false, ownerSessionId,
        ...(data.message.author.name ? { actor: data.message.author.name.slice(0, 100) } : { actor: data.message.author.id.slice(0, 100) }) };
      if (human) receipt.actorKey = hash(data.message.author.id);
      receipt.ownerDm = ownerDm;
      receipt.wakeReason = data.wake.reason;
      let stage = "prepare";
      try {
        // Peer turns never see local projects or owner history and cannot originate a tool call.
        const operation = discussion ? undefined : await this.interpretMessage(effectivePolicy, receipt, request, data, token, signal);
        signal.throwIfAborted();
        if (discussion) {
          stage = "discuss";
          const { state, history } = discussion;
          receipt.discussion = state;
          receipt.reply = await this.discuss(policy, state, history, receipt, signal);
          if (!receipt.reply) receipt.reviewed = true;
        } else if (operation && "answer" in operation) receipt.reply = operation.answer;
        else if (operation && "refusal" in operation) receipt.reply = operation.refusal;
        else if (operation) {
          stage = operation.kind;
          this.usablePolicy(policy);
          const grant = this.grant(policy, operation, receipt);
          if (grant === "allow") receipt = await this.finishAction(key, receipt, operation, true, signal);
          else if (grant === "confirm") {
            receipt.action = operation;
            receipt.submission = { version: requestVersion(receipt), text: "已提交主人确认，尚未执行。需要变更时可以在这里告诉我。" };
          }
          else receipt.reply = "该项目的操作权限已变更，请重新发起请求。";
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof HostError) receipt.reply = error.message;
        else {
          const ref = hash(id).slice(0, 12);
          const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
          const timeout = (error instanceof Error && error.name === "TimeoutError") || /timed? out|timeout|超时/i.test(reason);
          const detail = reason.replaceAll(token, "[redacted]").replaceAll(question, "[question]").replaceAll(request || question, "[request]")
            .split(/[\r\n]/, 1)[0]!.replace(/(?:bearer\s+|(?:token|api[_-]?key|password|authorization)["']?\s*[:=]\s*|sk-).*/i, "[redacted]").slice(0, 400);
          this.log("Gorilla chat failed " + JSON.stringify({ ref, botId: policy.botId, stage, timeout, detail }));
          receipt.reply = (timeout ? "处理这条消息超时了。" : "处理这条消息时出错了。") + "请让机器人主人在 AmoStudio 的 host.log 中搜索错误编号 " + ref + "。";
        }
      }
      signal.throwIfAborted();
      this.saveReceipt(key, receipt);
    }
    if (receipt.action?.state === "pending" && receipt.submission && !receipt.submission.attemptedAt) {
      // This notice has its own delivery claim. It must never mark the approved operation's final reply as sent.
      const submission = { ...receipt.submission, attemptedAt: Date.now() };
      this.saveReceipt(key, { ...receipt, submission });
      try {
        const result = await this.hub.request("POST", "/conversations/" + encodeURIComponent(receipt.conversationId) + "/messages", sentResponse,
          { token, signal, body: { text: submission.text, reply_to: receipt.messageId } });
        const current = decode(this.store.getKv(key)?.value, receiptSchema);
        if (current?.submission?.version === submission.version) this.saveReceipt(key, { ...current, submission: { ...submission, ids: result.message_ids } });
      } catch {
        signal.throwIfAborted();
        this.log("Gorilla pending notice delivery uncertain " + hash(receipt.id).slice(0, 12));
      }
    }
    if (receipt.reply) await this.reply(key, receipt, policy, token, signal);
    else if (receipt.reviewed) await this.hub.request("POST", "/events/ack", z.unknown(), { token, signal, body: { ids: [id], done: true } });
  }

  private async discuss(policy: GorillaChatPolicy, state: Discussion, history: DiscussionHistory, context: Receipt, signal: AbortSignal, closing = false): Promise<string> {
    const prompt = await this.calculate("chat.discussion-prompt", signal, () => ({
      history, incoming: closing ? undefined : { actor: context.actor, question: context.question },
      state: { started: state.started, until: state.until, remaining: state.remaining, peers: state.peers, peerNames: state.peerNames }, now: Date.now(),
    }));
    if (prompt.continuation && Date.now() < state.until) {
      const { instructions, timeout } = prompt.continuation;
      try {
        const raw = await this.infer(policy, context, instructions, prompt.text, signal, Math.max(1, Math.min(timeout, state.until - Date.now())));
        const { reply, target, until } = await this.calculate("chat.discussion-reply", signal, () => ({ state, raw, now: Date.now() }));
        if (!history.length && until !== undefined) state.until = Math.min(state.until, until);
        if (Date.now() - state.until >= retryWindow) return "";
        if (reply && (!target || (state.peers.includes(target) && Date.now() < state.until))) {
          if (target) state.target = target;
          return reply;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof HostError || Date.now() < state.until) throw error;
      }
    }
    state.remaining = 0;
    try {
      const raw = await this.infer(policy, context, prompt.summary, prompt.text, signal, 25_000);
      const { reply, target } = await this.calculate("chat.discussion-reply", signal, () => ({ state, raw, now: Date.now() }));
      if (reply && !target) return reply;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HostError) throw error;
      this.log("Gorilla discussion summary unavailable " + hash(state.root).slice(0, 12));
    }
    return prompt.fallback;
  }

  private async closeDueDiscussions(config: Config, policy: GorillaChatPolicy, token: string, signal: AbortSignal): Promise<void> {
    this.nextDiscussionDue = Infinity;
    const rows = this.receipts(config.robot.id).filter((row) => row.discussion && row.reply && this.matchesPolicy(config, row));
    const seen = new Set<string>();
    for (const row of rows) {
      signal.throwIfAborted();
      const turn = row.discussion!;
      if (seen.has(turn.root)) continue;
      seen.add(turn.root);
      if (!row.sent || !turn.target || !this.groupAllowed(policy, row.conversationId)) continue;
      if (turn.until > Date.now()) {
        this.nextDiscussionDue = Math.min(this.nextDiscussionDue, turn.until);
        continue;
      }
      // Don't revive old conversations after an extended offline period.
      if (Date.now() - turn.until >= retryWindow) continue;
      const id = "discussion-end:" + hash(turn.root);
      const key = this.receiptPrefix(config.robot.id) + hash(id);
      if (this.store.getKv(key)) continue;
      const opening = rows.find((candidate) => candidate.id === turn.root);
      if (!opening || opening.conversationId !== row.conversationId) continue;
      const state = { ...turn, remaining: 0, target: undefined, sentIds: undefined };
      await this.work(async () => {
        const { history } = await this.calculate("chat.discussion-history", signal, () => ({
          rows: discussionTurns(rows.filter((candidate) => candidate.conversationId === row.conversationId && candidate.discussion?.root === turn.root)), root: turn.root,
        }));
        let reply: string;
        try {
          reply = await this.discuss(policy, state, history, opening, signal, true);
        } catch (error) {
          if (error instanceof HostError) return;
          throw error;
        }
        signal.throwIfAborted();
        const summary: Receipt = { id, robotId: row.robotId, policyKey: row.policyKey, conversationId: row.conversationId, conversationKind: "group",
          conversation: row.conversation, messageId: opening.messageId, question: opening.question, reply, at: new Date().toISOString(), sent: false, discussion: state };
        this.saveReceipt(key, summary);
        await this.reply(key, summary, policy, token, signal);
      });
    }
  }

  private consultPeers(policy: GorillaChatPolicy, ids: string[]) {
    return resolveConsultPeers(this.host, policy, ids).map(({ id, name, profileId }) => ({ id, name, profileId }));
  }

  private planningHistory(receipt: Receipt) {
    return this.receipts(receipt.robotId).filter((row) => row.sent && (!row.ownerDm || receipt.ownerDm) && row.policyKey === receipt.policyKey &&
      row.conversationId === receipt.conversationId && row.conversationKind === receipt.conversationKind && row.ownerSessionId === receipt.ownerSessionId &&
      (receipt.conversationKind !== "dm" || (row.actorKey ? row.actorKey === receipt.actorKey : row.ownerDm && receipt.ownerDm)));
  }

  private async preparePlanning(policy: GorillaChatPolicy, receipt: Receipt, request: string, signal: AbortSignal, intent: PlanningIntent,
    history: Receipt[], quoted: Receipt | undefined, sources: readonly string[], groupHistory: Awaited<ReturnType<GorillaFeature["groupHistory"]>>): Promise<ChatOperation | { refusal: string } | { answer: string }> {
    if (intent.kind === "bot-consult" && !receipt.ownerDm) return { refusal: "本地 Bot 咨询仅限主人私聊。" };
    const target = intent.kind === "markdown-draft" || intent.kind === "markdown-write"
      ? planningProject(policy, this.store.listWorkspaces(), intent.project)
      : selectedProject(policy, this.store.listWorkspaces(), intent.project);
    if (target.refusal !== undefined) return { refusal: target.refusal };
    const { project, scope } = target;
    const selected = planningIntent(intent, history);
    if (selected.refusal !== undefined) return { refusal: selected.refusal };
    const { anchor, thread } = selected;
    const rows = this.planningHistory(receipt);
    // A shared discussion is material for a draft. Only the selected author's exact receipt identifies a document.
    const prior = documentReference(anchor);
    if (prior && (!anchor?.actorKey || anchor.actorKey !== receipt.actorKey || prior.workspaceId !== project.id || prior.root !== project.path)) {
      return { refusal: "这份回执不属于你在当前项目的操作，请指定已授权的目标文档。" };
    }
    if (prior && ((quoted && quoted !== anchor && documentReference(quoted)) || (intent.path && intent.path !== prior.path))) {
      return { refusal: "所选文档和引用的回执不一致，未执行。请核对文档路径或回复对应回执。" };
    }
    if (intent.path && !prior && !suppliedPath(intent.path, sources)) return { refusal: "请提供文档的完整相对路径，或引用这份文档的回执。" };
    const roots = scope.docRoots ?? [];
    const draft = intent.kind === "markdown-draft";
    const path = intent.path ?? (intent.kind === "bot-consult" ? undefined : prior?.path) ?? (draft && intent.mode !== "edit" ? defaultPlanPath(roots, receipt.conversationId, thread ?? receipt.id) : undefined);
    if (intent.kind !== "bot-consult" && !path) return { refusal: "请指定文档相对路径，或引用对应文档的回执。" };
    if (path && !scope.read.includes("markdown-read")) return { refusal: "这个项目未开启方案文档读取。" };
    if (intent.kind === "bot-consult" && !scope.write["bot-consult"]) return { refusal: "这个项目未开启本地 Bot 咨询。" };
    const base = { workspaceId: project.id, root: project.path, state: "pending" as const };
    const doc = path ? readMarkdown(project.path, roots, path) : null;
    const revisions = path && prior && anchor ? documentHistory(rows, receipt, anchor, project.id, project.path, path) : undefined;
    if (revisions?.length) receipt.documentSource = anchor?.id;
    if (path && prior && (!prior.version || prior.version !== doc?.version) && intent.kind !== "markdown-read") {
      if (!doc) return { refusal: "原回执中的文档已不存在，未执行。请核对路径。" };
      receipt.document = { workspaceId: project.id, root: project.path, path, version: doc.version };
      receipt.planThread = thread;
      receipt.kickoff = anchor?.kickoff;
      const action = anchor?.action;
      const referenced = action && "kind" in action && action.kind === "markdown-write" ? action.body : undefined;
      const result = parseDecision(await this.infer(policy, receipt, "阶段：文档版本变化。按实际内容向本人说明差异和可选处理方式，只能返回 answer。",
        JSON.stringify({ project: project.name, path, request, referenced, current: doc.text, originalRequest: anchor?.question, documentHistory: revisions }), signal, 100_000));
      return { answer: ("文档版本已变化，未执行。\n" + (result?.kind === "answer" ? result.reply : "请核对当前版本后再继续。")).slice(0, 1800) };
    }
    if (intent.kind === "bot-consult") {
      if (!sources.some((source) => source.includes(intent.question))) return { refusal: "请写明要交给本地 Bot 的问题。" };
      if (path && !doc) return { refusal: "指定的方案文档不存在，未发起咨询。" };
      const peers = this.consultPeers(policy, scope.consultBotIds!);
      return { ...base, kind: "bot-consult", title: peers.map(({ name }) => name).join("、"), peers, question: intent.question,
        document: path && doc ? { path, version: doc.version } : undefined };
    }
    if (intent.kind === "markdown-read") {
      if (!doc || !path) return { refusal: "指定的方案文档不存在。" };
      receipt.document = { workspaceId: project.id, root: project.path, path, version: doc.version };
      receipt.planThread = thread;
      receipt.kickoff = anchor?.kickoff;
      const result = doc.text.length <= 1750 ? doc.text || "（空文档）" : await this.infer(policy, receipt,
        "阶段：文档摘要。仅输出摘要正文。", JSON.stringify({ project: project.name, path, request, document: doc.text }), signal, 100_000);
      return { answer: (doc.text.length > 1750 ? "文档摘要：\n" : "本地文档：\n") + result.slice(0, 1750) };
    }
    if (!path) return { refusal: "请提供文档相对路径。" };
    if (intent.kind === "markdown-write") {
      if (!sources.some((source) => source.includes(intent.body)) || !intent.body.trim()) return { refusal: "未找到要原样写入的完整正文，未写入。" };
      receipt.planThread = thread ?? receipt.id;
      return { ...base, kind: "markdown-write", title: path, version: doc?.version ?? null, body: intent.body };
    }
    if (doc && intent.mode !== "edit" && !(intent.mode === "final" && path === prior?.path)) return { refusal: "文档已存在，请确认是否更新这份文档。" };
    if (!doc && (intent.mode === "edit" || path === prior?.path)) return { refusal: "没有找到要更新的文档，请核对路径。" };
    const discussion = thread ? (await this.calculate("chat.discussion-history", signal, () => ({
      rows: discussionTurns(rows.filter((row) => row.discussion?.root === thread)), root: thread,
    }))).history : [];
    const relevant = discussion.length ? discussion : history.filter((row) => !row.discussion && (!prior || !documentReference(row)) && (!row.planThread || row.planThread === thread) &&
      (!quoted || quoted !== anchor || row === quoted || (!!thread && row.planThread === thread))).map(({ actor, question, reply }) => ({ actor, question, reply }));
    const kickoff = intent.mode === "final" || !!(anchor?.kickoff && prior?.path === path);
    const raw = (await this.infer(policy, receipt, "阶段：起草文档。仅返回含 body 字段的 JSON，不能更换目标或触发其他操作。",
      JSON.stringify({ project: project.name, path, mode: intent.mode, kickoff, history: relevant, documentHistory: revisions, groupHistory: quoted && quoted === anchor ? undefined : groupHistory,
        original: doc?.text, request }), signal, 100_000)).trim();
    const result = decode(/^`{3}(?:json)?\s*([\s\S]+)\s*`{3}$/iu.exec(raw)?.[1] ?? raw, z.strictObject({ body: z.string().trim().min(1).max(24000) }));
    if (!result) return { refusal: "没有生成完整文档，未写入。请补充主题、具体要求或敲定的内容后重试。" };
    receipt.planThread = thread ?? receipt.id;
    receipt.kickoff = kickoff;
    return { ...base, kind: "markdown-write", title: path, version: doc?.version ?? null, body: result.body };
  }

  private async infer(policy: GorillaChatPolicy, receipt: Receipt, instructions: string, text: string, signal: AbortSignal, timeout: number): Promise<string> {
    const current = () => {
      signal.throwIfAborted();
      this.assertChatEnabled();
      const active = this.config;
      if (!active?.enabled || active.robot.id !== receipt.robotId || !this.matchesPolicy(active, receipt) ||
          (receipt.ownerDm && (receipt.actorKey !== hash(active.robot.ownerId) || this.liveSession(active.ownerSessionId)?.id !== receipt.ownerSessionId))) {
        throw new HostError("conflict", "当前机器人、会话或权限已变化，请重新发起。");
      }
      return { bot: this.usablePolicy(policy), robot: active.robot };
    };
    const { bot, robot } = current();
    const who = botChatWhoami({ id: robot.id, name: robot.name, purpose: policy.description }, {
      入口: "猩球办公", 会话: receipt.conversation, 类型: receipt.conversationKind, 对话对象: receipt.actor, 主人私聊: !!receipt.ownerDm,
      唤醒方式: receipt.wakeReason, 发言人身份: receipt.actorKey ? "真人" : "讨论成员", 能力: policy.capabilities, 主人规定: policy.rules, 联网搜索: searchCapability(policy),
    });
    const limit = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const result = await this.runtime.replyOnly!({ profileId: bot.profileId, options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined }, cwd: this.commonWorkspace().path,
      instructions: [who, botChatSkill(), botChatSkill("gorilla"), instructions].join("\n\n"), text, signal: limit,
    });
    limit.throwIfAborted();
    const live = current().bot;
    if (bot.profileId !== live.profileId || bot.model !== live.model || bot.effort !== live.effort) throw new HostError("conflict", "机器人渠道已变更，请重新发起。");
    return result;
  }

  private async prepareGroupSend(policy: GorillaChatPolicy, intent: Extract<ChatDecision, { kind: "group-send" }>, sources: readonly string[], token: string, signal: AbortSignal): Promise<ChatOperation | { refusal: string }> {
    if (!policy.sendGroupMessage) return { refusal: "请先在 Studio 的机器人聊天权限中开启发送群消息。" };
    if (!sources.some((source) => source.includes(intent.group)) || !sources.some((source) => source.includes(intent.message))) return { refusal: "请写明目标群和要原样发送的正文。" };
    const config = this.config;
    if (!config?.enabled) return { refusal: "机器人已暂停，请重新发起。" };
    try {
      const group = await resolveGroup(this.hub, token, config.robot, policy, intent.group, signal);
      return { kind: "group-send", state: "pending", workspaceId: "", title: group.name.slice(0, 120), groupId: group.id,
        selector: intent.group, groupName: group.name, message: intent.message };
    } catch (error) {
      signal.throwIfAborted();
      return { refusal: error instanceof GroupError ? error.message : "暂时无法核对目标群，未发送群消息。" };
    }
  }

  private prepareTaskRun(policy: GorillaChatPolicy, intent: Extract<ChatDecision, { kind: "task-run" }>, sources: readonly string[],
    receipt: Receipt, anchor: Receipt | undefined, incoming?: string): ChatOperation | { refusal: string } {
    const earlier = anchor?.action;
    if (intent.mode === "continue") {
      if (!anchor || !earlier || !("kind" in earlier) || earlier.kind !== "task-run" || !earlier.origin ||
          !incoming || incoming.length > TASK_RUN_TEXT_MAX || !incoming.includes(intent.text))
        return { refusal: "请从同一对话引用本人已启动的原任务，补充原话限 4000 字。没有另建任务。" };
      const target = selectedProject(policy, this.store.listWorkspaces(), intent.project ?? earlier.workspaceId);
      if (!target.project || earlier.workspaceId !== target.project.id || target.scope.write["task-run"] !== "confirm" ||
          (intent.title && intent.title !== earlier.title && intent.title !== earlier.origin.taskId)) return { refusal: targetChanged().message };
      const bot = this.usablePolicy(policy);
      const bound = runBinding(this.host, bot, earlier.origin.taskId, earlier.origin.sessionId);
      const action: Run = { kind: "task-run", state: "pending", workspaceId: target.project.id, title: bound.title, text: incoming,
        botId: bot.id, botName: bot.name, profileId: bot.profileId, permission: bot.permission, origin: earlier.origin,
        continuation: { source: anchor.id, version: requestVersion(anchor), target: bound.target } };
      this.checkContinuation(receipt, action);
      return action;
    }
    const title = intent.title;
    if (!title || (earlier && "kind" in earlier && earlier.kind === "task-run" && intent.mode !== "new"))
      return { refusal: "请明确要继续原任务还是另开一项独立工作。本次没有创建任务。" };
    const target = selectedProject(policy, this.store.listWorkspaces(), intent.project);
    if (target.refusal !== undefined || target.scope.write["task-run"] !== "confirm") return { refusal: "这个项目未授予启动本地执行任务的权限，或项目名称不唯一。" };
    if (intent.text.length > TASK_RUN_TEXT_MAX) return { refusal: `本地执行任务的首条消息须为 1 到 ${TASK_RUN_TEXT_MAX} 字。` };
    if (!sources.some((source) => source.includes(title)) || !sources.some((source) => source.includes(intent.text))) return { refusal: "请提供任务标题和要执行的原文。" };
    const bot = this.usablePolicy(policy);
    return { kind: "task-run", state: "pending", workspaceId: target.project.id, title, text: intent.text, botId: bot.id, botName: bot.name, profileId: bot.profileId, permission: bot.permission };
  }

  private checkContinuation(receipt: Receipt, action: Run) {
    const config = this.config, policy = config?.policy, { continuation, origin } = action;
    if (!config?.enabled || !policy || !this.chatEnabled() || !continuation || !origin || config.robot.id !== receipt.robotId ||
        !this.matchesPolicy(config, receipt) || this.grant(policy, action, receipt) !== "confirm" || !actorTag(receipt) ||
        ((receipt.ownerDm || policy.audience === "owner") && receipt.actorKey !== hash(config.robot.ownerId)) ||
        (receipt.ownerDm && this.liveSession(config.ownerSessionId)?.id !== receipt.ownerSessionId)) throw targetChanged();
    const key = this.receiptPrefix(config.robot.id) + hash(continuation.source);
    const row = decode(this.store.getKv(key)?.value, receiptSchema);
    const prior = row?.action;
    if (!row?.sent || !row.actorKey || row.id !== continuation.source || row.policyKey !== receipt.policyKey ||
        authorScope(row) !== authorScope(receipt) || !prior || !("kind" in prior) || prior.kind !== "task-run" ||
        prior.state !== "approved" || prior.startedTaskId !== origin.taskId || prior.origin?.sessionId !== origin.sessionId ||
        prior.origin.scope !== origin.scope || prior.botId !== action.botId || prior.workspaceId !== action.workspaceId ||
        requestVersion(row) !== continuation.version || action.text !== receipt.question) throw targetChanged();
    const bot = this.usablePolicy(policy);
    if (bot.id !== action.botId || bot.profileId !== action.profileId || bot.permission !== action.permission) throw targetChanged();
    const current = runBinding(this.host, bot, origin.taskId, origin.sessionId, continuationId(receipt.id));
    if (current.origin.scope !== origin.scope || current.target !== continuation.target || current.title !== action.title) throw targetChanged();
    return { sessionId: origin.sessionId, taskId: origin.taskId, text: continuationText(policy, action.text) };
  }

  /** Durable inbox messages keep the same approval and recipient through pauses, manual resends and Host restarts. */
  validateContinuation(item: SessionItem) {
    if (item.type !== "user" || item.delivery === "expired") return;
    try {
      const config = this.config;
      if (!config) throw targetChanged();
      const key = this.receiptPrefix(config.robot.id) + item.id.slice("gorilla-continue:".length);
      const receipt = decode(this.store.getKv(key)?.value, receiptSchema), action = receipt?.action;
      if (!receipt || !action || !("kind" in action) || action.kind !== "task-run" || action.state !== "approved" ||
          item.id !== continuationId(receipt.id) || item.messagePurpose !== "work" || item.fromPerson || item.queuedFromDevice ||
          item.images?.length || item.communication?.kind !== "relay" || item.communication.id !== item.id ||
          receipt.submission?.version !== requestVersion({ ...receipt, action: { ...action, state: "pending", startedTaskId: undefined } }))
        throw targetChanged();
      const target = this.checkContinuation(receipt, action);
      if (target.sessionId !== item.sessionId || item.text !== this.f.sessions.withContext(item.sessionId, target.text)) throw targetChanged();
    } catch {
      const error = targetChanged();
      this.f.sessions.inbox.expire(item.id, error.message);
      throw error;
    }
  }

  private async prepareFileSend(policy: GorillaChatPolicy, intent: Extract<ChatDecision, { kind: "file-send" }>, sources: readonly string[], files?: Receipt["files"]): Promise<ChatOperation | { refusal: string }> {
    const target = selectedProject(policy, this.store.listWorkspaces(), intent.project);
    if (target.refusal !== undefined || !target.scope.write["file-send"]) return { refusal: "请指定一个已授权发送文件的项目。" };
    const selected = files && namedFile(intent.path, files.filter((item) => item.workspaceId === target.project.id));
    const path = files ? selected?.path : suppliedPath(intent.path, sources) ? intent.path : undefined;
    const file = path ? await findRepoAttachment(target.project, target.scope, path) : undefined;
    if (selected && selected.oid !== file?.oid) return { refusal: "上次查到的文件已变化，请重新查找后确认要发的版本。" };
    if (!file) return { refusal: "请明确写出授权目录内唯一的文件名或完整相对路径。" };
    validateRepoAttachment(file);
    return { kind: "file-send", state: "pending", workspaceId: target.project.id, title: file.path, file };
  }

  private async groupHistory(policy: GorillaChatPolicy, event: ChatEvent, token: string, signal: AbortSignal) {
    return policy.readGroupHistory && event.conversation.kind === "group"
      ? await this.hub.request("GET", `/conversations/${encodeURIComponent(event.conversation.id)}/messages?limit=20`, historyResponse, { token, signal })
        .then(({ messages }) => messages.flatMap((msg) => {
          if (msg.id === event.message.id || !msg.text?.trim()) return [];
          const author = z.object({ kind: z.enum(["human", "agent"]), name: z.string().optional() }).safeParse(msg.author).data;
          return [{ kind: author?.kind, actor: author?.name?.slice(0, 100), text: msg.text.trim().slice(0, 800) }];
        }).slice(-16))
        .catch(() => undefined)
      : undefined;
  }

  private async interpretMessage(policy: GorillaChatPolicy, receipt: Receipt, question: string, event: ChatEvent, token: string, signal: AbortSignal) {
    // Inbound turns are serialized. An approval must not run while this same author is changing or withdrawing a request.
    this.interpretingAuthor = authorScope(receipt);
    try { return await this.decideMessage(policy, receipt, question, event, token, signal); }
    finally { this.interpretingAuthor = undefined; }
  }

  private withdraw(receipt: Receipt, pending: Receipt[], version: string) {
    const row = pending.find((item) => requestVersion(item) === version);
    const refusal = "没有找到本人在本对话中仍待审批的这版请求。请核对最新回执。";
    if (!row) return { refusal };
    return this.host.transaction(() => {
      const key = this.receiptPrefix(receipt.robotId) + hash(row.id);
      const current = decode(this.store.getKv(key)?.value, receiptSchema);
      if (!current || !current.actorKey || authorScope(current) !== authorScope(receipt) || current.policyKey !== receipt.policyKey ||
          current.action?.state !== "pending" || !("kind" in current.action) || requestVersion(current) !== version ||
          (current.submission && current.submission.version !== version)) return { refusal };
      this.saveReceipt(key, { ...current, action: { ...current.action, state: "revoked" } });
      return { answer: "已撤回这次待审批的请求，没有执行。" };
    });
  }

  private async decideMessage(policy: GorillaChatPolicy, receipt: Receipt, question: string, event: ChatEvent, token: string, signal: AbortSignal): Promise<ChatOperation | { refusal: string } | { answer: string }> {
    const { ownerSessionId } = receipt;
    const rows = this.planningHistory(receipt);
    const parent = event.message.reply_to;
    const pending = this.receipts(receipt.robotId).filter((row) => row.action?.state === "pending" && "kind" in row.action && row.actorKey &&
      authorScope(row) === authorScope(receipt) && row.policyKey === receipt.policyKey && this.grant(policy, row.action, row) === "confirm");
    const awaiting = pending.flatMap((row) => row.action && "kind" in row.action ? [{
      version: requestVersion(row), at: row.at, question: row.question, operation: row.action.kind, target: row.action.title,
      project: this.store.getWorkspace(row.action.workspaceId)?.name, quoted: !!parent && (row.messageId === parent || !!row.submission?.ids?.includes(parent)),
      receipt: row.submission?.ids?.length ? row.submission.text : undefined,
    }] : []);
    const quoted = parent ? rows.find((row) => row.messageId === parent || row.replyIds?.includes(parent) || row.discussion?.sentIds?.includes(parent) || row.planReplyIds?.includes(parent)) : undefined;
    const recent = rows.slice(0, 8);
    if (quoted && !recent.includes(quoted)) recent.push(quoted);
    recent.reverse();
    const history = recent.map((row, index) => {
      const action = row.action && "kind" in row.action ? row.action : undefined;
      const visible = action && this.grant(policy, action, receipt) && action.state === "approved" ? action : undefined;
      const task = taskReference(visible);
      const own = !!row.actorKey && row.actorKey === receipt.actorKey;
      const doc = own ? documentReference(row) : undefined;
      const proposal = own ? row.proposal : undefined;
      return { source: index + 1, sameAuthor: !!row.actorKey && row.actorKey === receipt.actorKey, quoted: row === quoted, actor: row.actor, question: row.question, reply: row.reply,
        discussion: !!row.discussion, document: doc ? { project: this.store.getWorkspace(doc.workspaceId)?.name, path: doc.path, version: doc.version, kickoff: !!row.kickoff } : undefined,
        approved: visible?.kind, task: task && { project: this.store.getWorkspace(task.workspaceId)?.name, title: task.title },
        ...(own && visible?.kind === "task-run" && visible.startedTaskId && visible.origin && { canContinue: true }),
        proposal: proposal && { project: this.store.getWorkspace(proposal.task.workspaceId)?.name, title: proposal.task.title, bot: proposal.botName },
        tasks: own ? row.tasks?.flatMap((item, index) => {
          const project = this.store.getWorkspace(item.workspaceId);
          return project && !project.builtin && !project.archivedAt ? [{ task: index + 1, project: project.name, title: item.title }] : [];
        }) : undefined,
        files: own ? row.files?.flatMap(({ workspaceId, path }) => {
          const scope = policy.projects.find((item) => item.workspaceId === workspaceId);
          const project = this.store.getWorkspace(workspaceId);
          return scope?.read.includes("file-search") && inFileScope(scope, path) && project && !project.builtin && !project.archivedAt ? [{ project: project.name, path }] : [];
        }) : undefined };
    });
    const groupHistory = await this.groupHistory(policy, event, token, signal);
    const localHistory = ownerSessionId ? [
      ...this.store.findItems(ownerSessionId, "user", { fromPerson: true }, { newest: true, limit: 6 }),
      ...this.store.findItems(ownerSessionId, "agent", { streaming: false }, { newest: true, limit: 6 }),
    ].sort((left, right) => left.seq - right.seq).flatMap((item) => {
      if (item.type === "user" && !item.delivery && !item.botLetter) return [{ role: "user", text: item.text.slice(0, 1800) }];
      if (item.type === "agent") return [{ role: "assistant", text: item.markdown.slice(0, 1800) }];
      return [];
    }) : undefined;
    const attachments = policy.readChatAttachments ? event.message.attachments?.slice(0, 4).map(({ name, text, description, read_error }) => ({
      name: name.slice(0, 240), text: text?.slice(0, 5000), description: description?.slice(0, 1200), readError: read_error?.slice(0, 250),
    })) : undefined;
    const candidates = policy.projects.some((scope) => scope.write["task-assign"]) ? this.f.bots.list() : [];
    const permissions = this.store.listWorkspaces().flatMap((project) => {
      const scope = policy.projects.find(({ workspaceId }) => workspaceId === project.id);
      if (project.builtin || project.archivedAt || !scope || (!scope.read.length && !Object.keys(scope.write).length)) return [];
      return [{ project: project.name, id: project.id, read: scope.read, write: scope.write,
        assignees: scope.write["task-assign"] ? candidates.filter((bot) => canSuggest(bot, project)).map(({ name }) => name) : undefined,
        docRoots: scope.read.includes("markdown-read") ? scope.docRoots : undefined,
        fileRoots: scope.read.includes("file-search") || scope.read.includes("file-read") || scope.write["file-send"] ? scope.fileRoots : undefined }];
    });
    const context = { question, history, pending: awaiting, replyToUnknown: !!parent && !quoted && !awaiting.some((row) => row.quoted), groupHistory, incomingAttachments: attachments, ownerAuthorizedLocalHistory: localHistory,
      permissions, sendGroupMessage: policy.sendGroupMessage, webSearch: searchCapability(policy), hasHumanText: !!event.message.text?.trim() };
    const raw = await this.infer(policy, receipt, "阶段：处理来信。阅读本轮事实，自主选择直接答复或调用工具。只输出一项 JSON 决定。", JSON.stringify(context), signal, 100_000);
    const intent = parseDecision(raw);
    if (!intent) return { refusal: "这次没有收到可用的模型答复，未执行操作。原消息已保留，请稍后重试。" };
    if (intent.kind === "answer") {
      const answer = intent.reply.slice(0, 1800);
      const suggestion = intent.assignment;
      if (suggestion && event.message.text?.trim() && event.message.text.trim().length <= 5000) {
        const source = suggestion.source ? recent[suggestion.source - 1] : undefined;
        if (suggestion.source && (!source?.actorKey || source.actorKey !== receipt.actorKey)) return { refusal: "请核对要交接的任务。" };
        const candidate = this.actions.prepare(policy, { kind: "task-assign", ...suggestion }, source ? [question, source.question] : [question], {
          suggesting: true, tasks: source?.tasks, previous: taskReference(source?.action && "kind" in source.action ? source.action : undefined),
        });
        if ("refusal" in candidate) return candidate;
        if (candidate.kind !== "task-assign" || !candidate.sourceVersion || !candidate.botVersion ||
            !candidates.some((bot) => bot.id === candidate.botId && bot.name === candidate.botName) || !answer.includes(candidate.botName) || !answer.includes(candidate.title)) {
          return { refusal: "没有得到能核对的任务和接手人提议，未进行交接。" };
        }
        receipt.proposal = { task: { workspaceId: candidate.workspaceId, id: candidate.taskId, title: candidate.title, version: candidate.sourceVersion },
          botId: candidate.botId, botName: candidate.botName, botVersion: candidate.botVersion, generation: candidate.before };
      }
      return { answer };
    }
    if (!event.message.text?.trim()) return { refusal: "附件仅作参考，请在消息里说明要处理的事。" };
    if (event.message.text.trim().length > 5000) return { refusal: "消息超过 5000 字，未执行操作。" };
    if (intent.kind === "withdraw") return this.withdraw(receipt, pending, intent.version);
    if (intent.kind === "read") {
      const files: NonNullable<Receipt["files"]> = [];
      const tasks: TaskSelection[] = [];
      const projects = await this.readProjects(policy, intent.queries, files, tasks);
      const { instructions } = await this.calculate("chat.reply-prompt", signal, () => ({}));
      const answer = await this.infer(policy, receipt, instructions, JSON.stringify({ ...context, queries: intent.queries, projects }), signal, 100_000);
      if (!answer.trim()) throw new Error("机器人没有生成回复。");
      if (intent.queries.some((query) => query.read.includes("task-read") || query.read.includes("task-detail"))) receipt.tasks = tasks;
      if (intent.queries.some((query) => query.read.includes("file-search") || query.read.includes("file-read"))) receipt.files = files;
      return { answer: answer.trim().slice(0, 1800) };
    }
    const anchor = intent.source === undefined ? undefined : recent[intent.source - 1];
    if (intent.source !== undefined && !anchor) return { refusal: "引用的消息不在当前可见范围内，请重新指定。" };
    // Only this human's own turns can supply literal tool arguments. History and attachments remain context for the model.
    const own = anchor?.actorKey && anchor.actorKey === receipt.actorKey ? anchor : undefined;
    const sources = own ? [question, own.question] : [question];
    switch (intent.kind) {
      case "markdown-write": case "markdown-read": case "markdown-draft": case "bot-consult":
        return this.preparePlanning(policy, receipt, question, signal, intent, recent, quoted, sources, groupHistory);
      case "task-run": return this.prepareTaskRun(policy, intent, sources, receipt, own, event.message.text?.trim());
      case "group-send": return this.prepareGroupSend(policy, intent, sources, token, signal);
      case "file-send": return this.prepareFileSend(policy, intent, sources, own?.files);
      default: return this.actions.prepare(policy, intent, sources, {
        previous: taskReference(own?.action && "kind" in own.action ? own.action : undefined), tasks: own?.tasks, proposal: own?.proposal,
      });
    }
  }

  private async readProjects(policy: GorillaChatPolicy, queries: ProjectQuery[], files: NonNullable<Receipt["files"]>, references: TaskSelection[]) {
    const allWorkspaces = this.store.listWorkspaces();
    const workspaces = allWorkspaces.filter((workspace) => !workspace.builtin && !workspace.archivedAt);
    const grants = new Map(policy.projects.map((project) => [project.workspaceId, project]));
    const topicReadable = new Set(workspaces.filter(({ id }) => grants.get(id)?.read.includes("topic-read")).map(({ id }) => id));
    const docReadable = new Set(workspaces.filter(({ id }) => grants.get(id)?.read.includes("topic-doc-read")).map(({ id }) => id));
    const tasks = policy.projects.some((project) => project.read.length) ? this.store.listTasks().filter((task) => !task.archivedAt) : [];
    const topics = topicReadable.size || docReadable.size ? this.store.listTopics().filter((topic) => !topic.archivedAt).flatMap((topic) => {
      const memberships = topicWorkspaceIds(topic, tasks, allWorkspaces);
      return memberships.length ? [{ topic, memberships }] : [];
    }) : [];
    const selected = new Map<string, { workspace: Workspace; grant: GorillaProjectPermissions; query: ProjectQuery }>();
    for (const query of queries) {
      const choice = selectedProject(policy, workspaces, query.project);
      if (choice.refusal !== undefined || selected.has(choice.project.id)) continue;
      const read = choice.scope.read.filter((item) => query.read.some((selected) => item === selected));
      if (read.length) selected.set(choice.project.id, { workspace: choice.project, grant: { ...choice.scope, read }, query });
    }
    const number = (task: (typeof tasks)[number]) => {
      const found = references.findIndex((item) => item.id === task.id);
      return found === -1 ? references.push(taskSelection(task)) : found + 1;
    };
    return Promise.all([...selected.values()].map(async ({ workspace, grant, query }) => {
      const read = grant.read;
      const localTasks = tasks.filter((task) => task.workspaceId === workspace.id && !task.remote && !task.botId);
      const projectTasks = read.includes("task-read") ? localTasks : undefined;
      const projectTopics = read.includes("topic-read") ? topics.filter(({ memberships }) => memberships.includes(workspace.id) && memberships.every((id) => topicReadable.has(id))).map(({ topic }) => topic) : undefined;
      const named = ({ id, title }: { id: string; title: string }) => Number(query.targets?.some((target) => id === target || title === target) ?? false);
      const documents = read.includes("topic-doc-read") ? topics.filter(({ topic, memberships }) => named(topic) && memberships.includes(workspace.id) && memberships.every((id) => docReadable.has(id))).slice(0, 3)
        .flatMap(({ topic }) => this.store.listTopicDocs(topic.id).sort((left, right) => named(right) - named(left)).slice(0, 4).map(({ title, body }) => ({ topic: topic.title, title, body: body.slice(0, 3200) }))) : undefined;
      const fileContext = read.includes("file-search") || read.includes("file-read") ? await this.fileContext(workspace, grant, query, files) : undefined;
      const gitHistory = read.includes("git-history")
        ? await readLog(workspace.path, 12).then(({ commits }) => commits.map(({ sha, subject, date }) => ({ sha, subject: subject.slice(0, 300), date })))
          .catch(() => ({ error: "当前项目没有可用的 Git 历史。" })) : undefined;
      return {
        name: workspace.name,
        ...(projectTasks ? { taskCount: projectTasks.length, tasks: projectTasks.sort((left, right) => named(right) - named(left)).slice(0, 40).map((task) => ({ task: number(task), title: task.title, status: columnLabel[task.column] })) } : {}),
        ...(projectTopics ? { topicCount: projectTopics.length, topics: projectTopics.sort((left, right) => named(right) - named(left)).slice(0, 20).map(({ title, description }) => ({ title, description: description?.slice(0, 300) })) } : {}),
        ...(read.includes("task-detail") ? { taskDetails: localTasks.filter(named).slice(0, 4).map((task) => ({ task: number(task), title: task.title, description: task.description?.slice(0, 2400), notes: this.store.listTaskNotes(task.id).slice(-6).map(({ text }) => text.slice(0, 600)) })) } : {}),
        ...(documents ? { documents } : {}),
        ...(fileContext ? { files: fileContext } : {}),
        ...(gitHistory ? { gitHistory } : {}),
      };
    }));
  }

  private async fileContext(workspace: Workspace, grant: GorillaProjectPermissions, query: ProjectQuery, files: NonNullable<Receipt["files"]>) {
    try {
      const matches = await findRepoFiles(workspace, grant, query);
      const read = grant.read.includes("file-read");
      const candidates = read && (query.path || (query.terms?.length && grant.read.includes("file-search"))) ? matches.slice(0, 3) : [];
      for (const { path, oid } of grant.read.includes("file-search") ? matches : candidates) files.push({ workspaceId: workspace.id, path, oid });
      const contents = await Promise.all(candidates.map(async (file) => ({ path: file.path, text: await readRepoText(workspace, file).catch(() => undefined) })));
      return { ...(grant.read.includes("file-search") ? { paths: matches.map(({ path }) => path) } : {}), ...(read ? { contents } : {}) };
    } catch {
      return { error: "无法读取这个项目当前检出的 Git 仓库。" };
    }
  }

  private async reply(key: string, receipt: Receipt, policy: GorillaChatPolicy, token: string, signal: AbortSignal): Promise<void> {
    const path = `/conversations/${encodeURIComponent(receipt.conversationId)}/messages`;
    const expired = !!receipt.discussion?.target && Date.now() >= receipt.discussion.until;
    if (receipt.firstSentAt && (expired || Date.now() - receipt.firstSentAt >= retryWindow)) {
      const { messages } = await this.hub.request("GET", `${path}?limit=30`, historyResponse, { token, signal });
      signal.throwIfAborted();
      const matches = messages.filter((message) => message.reply_to === receipt.messageId && message.text === receipt.reply && z.object({ agent_id: z.literal(receipt.robotId) }).safeParse(message.author).success);
      if (matches.length) {
        if (receipt.discussion) receipt.discussion.sentIds = matches.flatMap(({ id }) => id ? [id] : []);
        receipt.replyIds = matches.flatMap(({ id }) => id ? [id] : []);
        this.saveReceipt(key, { ...receipt, sent: true, reviewed: false });
        this.mirror(receipt);
      } else if (!expired) this.saveReceipt(key, { ...receipt, reviewed: true });
      else this.saveReceipt(key, { ...receipt, reply: "" });
      return;
    }
    if (expired) {
      this.saveReceipt(key, { ...receipt, reply: "" });
      return;
    }
    let files: Awaited<ReturnType<typeof makeRepoAttachment>>[] | undefined;
    const action = receipt.action;
    if (action && "kind" in action && action.kind === "bot-consult" && action.state === "approved" && !action.attempted) {
      // Claim once before model calls. Hub redelivery must not consume another consultation budget.
      receipt = { ...receipt, action: { ...action, attempted: true } };
      this.saveReceipt(key, receipt);
      try {
        const scope = policy.projects.find(({ workspaceId }) => workspaceId === action.workspaceId);
        const ids = action.peers.map(({ id }) => id);
        if (!scope || !this.grant(policy, action, receipt) || JSON.stringify(this.consultPeers(policy, ids)) !== JSON.stringify(action.peers)) {
          throw new HostError("conflict", "咨询授权或成员已变化，请重新发起。" );
        }
        const doc = action.document && readMarkdown(action.root, scope.docRoots ?? [], action.document.path);
        if (doc?.version !== action.document?.version) throw new HostError("conflict", "文档已变更，请重新发起咨询。" );
        const input = JSON.stringify({ question: action.question, document: doc?.text });
        receipt.reply = (await consultBots(this.host, policy, ids, input, signal, this.store.getWorkspace(action.workspaceId)?.name)).slice(0, 1800);
      } catch (error) {
        signal.throwIfAborted();
        receipt.reply = error instanceof HostError ? error.message : "未能完成咨询，请稍后重试。";
      }
    }
    if (action && "kind" in action && action.kind === "group-send" && action.state === "approved" && !receipt.firstSentAt) {
      receipt = await this.sendGroupMessage(key, receipt, action, policy, token, signal);
    }
    if (action && "kind" in action && action.kind === "task-run" && action.state === "approved" && !receipt.firstSentAt) {
      receipt = await this.startTask(key, receipt, action, policy, signal);
    }
    if (action && "kind" in action && action.kind === "file-send" && action.state === "approved") {
      const workspace = this.store.getWorkspace(action.workspaceId);
      const grant = policy.projects.find(({ workspaceId }) => workspaceId === action.workspaceId);
      try {
        if (!workspace || !grant || !this.grant(policy, action, receipt)) throw new HostError("conflict", "仓库文件的发送授权已变更。");
        files = [await makeRepoAttachment(workspace, grant, action.file)];
      } catch (error) {
        signal.throwIfAborted();
        receipt = { ...receipt, action: { ...action, state: "revoked" }, reply: error instanceof HostError ? error.message : "文件无法作为附件发送，请重新查找。" };
      }
    }
    signal.throwIfAborted();
    const inFlight = { ...receipt, firstSentAt: receipt.firstSentAt ?? Date.now() };
    this.saveReceipt(key, inFlight);
    try {
      const turn = inFlight.discussion;
      const mentions = turn?.target && turn.until > Date.now() ? [turn.target] : undefined;
      const sent = await this.hub.request("POST", path, sentResponse, { token, signal, body: { text: receipt.reply, reply_to: receipt.messageId, ...(mentions ? { mentions } : {}), ...(files ? { files } : {}) } });
      if (turn) turn.sentIds = sent.message_ids;
      inFlight.replyIds = sent.message_ids;
    } catch (error) {
      if (!files || !(error instanceof HubFailure) || ![400, 413, 415, 422].includes(error.status)) throw error;
      const reply = "猩球拒绝接收此附件，文件没有发出。";
      await this.hub.request("POST", path, sentResponse, { token, signal, body: { text: reply, reply_to: receipt.messageId } });
      signal.throwIfAborted();
      this.saveReceipt(key, { ...inFlight, reply, sent: true });
      this.mirror({ ...receipt, reply });
      return;
    }
    signal.throwIfAborted();
    this.saveReceipt(key, { ...inFlight, sent: true });
    this.mirror(receipt);
  }

  private async sendGroupMessage(key: string, receipt: Receipt, action: Extract<ChatOperation, { kind: "group-send" }>, policy: GorillaChatPolicy, token: string, signal: AbortSignal): Promise<Receipt> {
    if (action.attemptedAt) return { ...receipt, reply: "主动发送结果待核对，请查看目标群。" };
    const config = this.config;
    const failure = { ...receipt, action: { ...action, state: "revoked" as const }, reply: "目标群或发送权限已变更，群消息没有发出。" };
    if (!config?.enabled || config.robot.id !== receipt.robotId || !this.matchesPolicy(config, receipt) || !this.grant(config.policy, action, receipt)) return failure;
    try {
      // Re-resolve the original selector across *all* memberships before the authorization filter.
      const group = await resolveGroup(this.hub, token, config.robot, policy, action.selector ?? action.title, signal);
      if (group.id !== action.groupId || group.name !== (action.groupName ?? action.title)) return failure;
    } catch (error) {
      signal.throwIfAborted();
      return { ...failure, reply: error instanceof GroupError ? error.message + "群消息没有发出。" : "无法核对当前群成员关系，群消息没有发出。" };
    }
    signal.throwIfAborted();
    const live = this.config;
    const current = decode(this.store.getKv(key)?.value, receiptSchema);
    if (!live?.enabled || live.robot.id !== receipt.robotId || live.robot.ownerId !== config.robot.ownerId || !this.matchesPolicy(live, receipt) ||
        !this.grant(live.policy, action, receipt) || !current || current.action?.state !== "approved" ||
        JSON.stringify(operationSchema.parse(action)) !== JSON.stringify(current.action)) return failure;
    const inFlight = { ...receipt, action: { ...action, attemptedAt: Date.now() } };
    this.saveReceipt(key, inFlight);
    let reply: string;
    try {
      await this.hub.request("POST", `/conversations/${encodeURIComponent(action.groupId)}/messages`, sentResponse, { token, signal, body: { text: action.message } });
      reply = `消息已发到「${action.title}」。`;
    } catch (error) {
      signal.throwIfAborted();
      reply = error instanceof HubFailure && error.status < 500 ? "猩球拒绝了这次群消息发送。" : "主动发送结果待核对，请查看目标群。";
    }
    return { ...inFlight, reply };
  }

  private async startTask(key: string, receipt: Receipt, action: Extract<ChatOperation, { kind: "task-run" }>, policy: GorillaChatPolicy, signal: AbortSignal): Promise<Receipt> {
    if (action.continuation) {
      // A crash after staging the input can only replay this exact row. Never create a replacement task.
      const messageId = continuationId(receipt.id);
      const result = () => {
        const item = this.store.getItem(messageId);
        if (item?.type !== "user" || item.sessionId !== action.origin?.sessionId || item.delivery === "expired" || item.delivery === "unsent")
          return { ...receipt, reply: "这次补充未确认送达，请在 Studio 核对原任务。没有另建任务。" };
        return { ...receipt, action: { ...action, startedTaskId: action.origin.taskId },
          reply: item.delivery ? "补充要求已在原执行会话排队。" : "补充要求已送达原执行会话。" };
      };
      if (this.store.getItem(messageId)) return result();
      try {
        const current = decode(this.store.getKv(key)?.value, receiptSchema);
        if (!current || requestVersion(current) !== requestVersion(receipt)) throw targetChanged();
        const target = this.checkContinuation(receipt, action);
        signal.throwIfAborted();
        await this.f.sessions.inbox.put(target.sessionId, target.text, undefined, messageId, {
          purpose: "work", afterTurn: true, roleIncluded: true, queuedSkillText: "", communication: { kind: "relay" },
        });
        return result();
      } catch {
        signal.throwIfAborted();
        return { ...receipt, reply: "原任务或续办授权已变化，请核对原会话的送达状态。没有另建任务。" };
      }
    }
    if (action.startedTaskId) return { ...receipt, reply: `执行任务已创建，编号 ${action.startedTaskId}。可在 Studio 查看启动状态。` };
    if (this.grant(policy, action, receipt) !== "confirm") return { ...receipt, reply: "本地执行授权已变更，任务没有启动。" };
    let recorded = receipt;
    try {
      const bot = this.usablePolicy(policy);
      if (bot.id !== action.botId || bot.profileId !== action.profileId || bot.permission !== action.permission) throw new HostError("conflict", "处理 Bot 的模型渠道或权限已变更，请重新提交任务。");
      signal.throwIfAborted();
      const text = policy.rules ? `该任务从猩球办公发起。主人设置的禁止事项：${policy.rules}\n\n任务内容：\n${action.text}` : action.text;
      const { task, session } = await this.f.tasks.createTask({ title: action.title, workspaceId: action.workspaceId, executorBotId: bot.id, firstSession: { profileId: bot.profileId, text } }, (created) => {
        recorded = { ...receipt, action: { ...action, startedTaskId: created.id } };
        this.saveReceipt(key, recorded);
      });
      if (session) {
        // Existing receipts lacking this original binding cannot be upgraded by matching a later session's title.
        try {
          const { origin } = runBinding(this.host, bot, task.id, session.id);
          recorded = { ...recorded, action: { ...action, startedTaskId: task.id, origin } };
          this.saveReceipt(key, recorded);
        } catch { /* A missing continuation capability does not undo the first dispatch. */ }
      }
      return { ...recorded, reply: `Studio 已启动执行任务「${task.title}」，编号 ${task.id}。` };
    } catch (error) {
      signal.throwIfAborted();
      const startedId = recorded.action && "startedTaskId" in recorded.action && recorded.action.startedTaskId;
      return { ...recorded, reply: startedId ? `任务 ${startedId} 已创建，首会话未确认启动，请在 Studio 查看。` : error instanceof HostError ? error.message : "Studio 没能启动执行任务。" };
    }
  }
}
