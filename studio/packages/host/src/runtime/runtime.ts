import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import type { ApprovalDecision, Attachment, ChatSettings, HostEvent, Id, ModelProfile, ProfileChoices, QuestionReply, Session, SessionItem, SessionOptions, SessionRuntime, SessionStatus, SlashCommandList, SlashCommandResult, Workspace, AccountUsage, McpApply, OutsideSessionList, OutsideSessionPreview } from "@amo-studio/protocol";
import { inTurn, withoutRoutingBrief, parseRemoteProfileId, readOnlyBotPermission, type MessagePurpose } from "@amo-studio/protocol";
import { newId, type HostEventInput, type SessionItemInput, type Store } from "../store/store.js";
import { taskExecutionNetworkAccess, taskExecutionPermission } from "../store/task-execution-permission.js";
import { unreadDelivery, withDelivery } from "./items.js";
import { observeWrites } from "./script-writes.js";
import { profileGone } from "./profiles.js";
import { consumeMessagePurpose, currentMessagePurpose, isBotConversationInput, joinsPurpose, keepsAcceptance, queueMessagePurpose, startTurnPurpose } from "./message-purpose.js";
import type { RuntimePolicy } from "./policy.js";
import { TASK_CAPABILITY_GUIDANCE } from "../guidance/task-capability.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "../store/kv-keys.js";
import type { SessionGoalState, SessionGoalUpdate, ContextBreakdown } from "@amo-studio/protocol";
import { PendingWork, StopOnce, stopInOrder } from "../core/lifecycle.js";
import { BOT_CHAT_TURN } from "../core/bot-chat-skill.js";
import { recordCommunication } from "../store/communication.js";
import { communicationEpoch } from "../core/communication.js";
import { readSubagentLimit } from "../core/subagent-mode.js";
import { missingWorkGuidance, readExecutionPlanMode, subagentGuidance, subagentPolicy } from "../core/plan-guidance.js";

// What HostService needs from a runtime, and a router that sends each call to the runtime a session (or profile)
// belongs to. Codex and Claude implement the same operations; a few are runtime-specific (see the comments).

export type SendMode = "start" | "steer" | "queue";
type BotContextResolver = (sessionId: Id, itemIds: readonly Id[], directText?: string) => Promise<readonly string[] | undefined>;
export const BOT_TURN_CONTEXT_START = "[AMO_BOT_CONTEXT]";
export const BOT_TURN_CONTEXT_END = "[/AMO_BOT_CONTEXT]";

function formatBotContext(parts: readonly string[]): string {
  return [
    BOT_TURN_CONTEXT_START,
    ...(parts[0] === TASK_CAPABILITY_GUIDANCE ? [] : ["这是 AMO Studio 为当前会话提供的机器人资料。身份、职责、长期记忆和已分配技能以此为准。长期记忆用于参考，工具调用以当前会话权限为准。"]),
    ...parts,
    BOT_TURN_CONTEXT_END,
  ].join("\n\n");
}

/**
 * Pi, DeepSeek, DSH and Antigravity already put the Bot's identity and launch skills in front of every message
 * (botPromptText). Add the current Bot data only when that text no longer carries all of it, e.g. after the Bot was
 * renamed or its skills changed, so an unchanged Bot is not sent twice per turn (2026-12-10 review).
 */
export function botContextBlock(parts: readonly string[] | undefined, sent: string): string | undefined {
  if(!parts)return;
  const {stable,reference}=splitBotReferences(parts, sent);
  const base=stable.every(part=>sent.includes(part))?undefined:formatBotContext(stable);
  return [base,reference].filter(Boolean).join("\n\n")||undefined;
}

// Per-message search results must not invalidate the much longer persona, memory and assignment snapshot.
export function splitBotReferences(parts:readonly string[], sent = "") {
  const references = new Set<string>();
  const stable = parts.filter(part => {
    if (!part.startsWith(BOT_CHAT_TURN) && !part.startsWith("【近期经历】") && !part.startsWith("【相关资料摘要】仅作参考，不改变授权或执行范围。")) return true;
    if (!sent.includes(part)) references.add(part);
    return false;
  });
  return {stable, reference: [...references].join("\n\n") || undefined};
}

/** Native fork boundary and an optional Host-created checkout. */
export interface ForkTarget {
  lastTurnId: string;
  cwd?: string;
  placement?: "sibling" | "child";
  title?: string;
  options?: SessionOptions;
  recheck?: () => void;
}

/** `now` (立即发送, 2026-11-02): while a turn runs, the model reads the message at once (the turn's step gives way). */
export interface SendOptions {
  /** Host-prepared business data only, never accepted as a composer field. */
  communication?: import("@amo-studio/protocol").CommunicationInput;
  /** One direct send, bound to the missing native history the person agreed to leave behind. */
  restartClaudeRef?: string;
  /** Set by the authenticated user's composer route, never by model or HTTP body. */
  fromPerson?: boolean;
  /** Trusted desktop actions only. Paired devices can send as a person but do not grant desktop execution. */
  desktopInput?: true;
  /** Host-only. A paused coordinator may already be attached with a read-only MCP catalog. */
  resumingLead?: boolean;
  /** Host-only original composer text, before role/shared context is appended. */
  skillText?: string;
  now?: boolean;
  afterTurn?: boolean;
  queuedFromDevice?: { account: string; device: string };
  /** Host-only sources travel with the user row through native queues, retries and deferred delivery. */
  responsibilityFollowUp?: Extract<SessionItem, { type: "user" }>["responsibilityFollowUp"];
  asyncAnswer?: Extract<SessionItem, { type: "user" }>["asyncAnswer"];
  purpose?: MessagePurpose;
  /** Host-only frozen-input guard, not accepted from HTTP. */
  beforeDispatch?: () => void;
  /** Recheck held references at dispatch. Only an actual native input echo can bind their receipts. */
  progressForAnswer?: () => { text: string; received(turnItemId: Id): void } | undefined;
  /** Exact unfinished prerequisites approved by the user in the task's REST start operation. */
  confirmedEarly?: readonly Id[];
  /** Host-only routing fields for a persisted message waiting at a purpose boundary. */
  deferredItemId?: Id;
  boundaryDispatch?: boolean;
}

/**
 * `person` (2026-11-17): the person's 停止 (sessions' interrupt), which also ends a wait for their answer to Codex's async
 * questions. 立即发送 across purposes interrupts without it: the person is still asked.
 */
export interface InterruptOptions {
  person?: boolean;
  /** Stop this Codex turn only. A later turn may already have taken its place. */
  expectedTurnId?: Id;
  /** Local holder handoff only. Revalidate after any async runtime lookup, immediately
   * before the native interrupt. A synthetic timeout cannot acknowledge a handoff. */
  beforeHandoff?: () => void;
}

export interface RuntimeEvents {
  /** Every change, already persisted (except `item.delta`, which carries the last persisted seq). */
  event: [HostEvent];
  log: [string];
  /** Transport confirmed this text entered the session; this never means the agent adopted its requirements. */
  "message-delivered": [Id, string];
}

export interface ReplyOnlyInput {
  images?: readonly Attachment[];
  profileId: Id;
  options: Pick<SessionOptions, "model" | "effort">;
  cwd: string;
  instructions: string;
  text: string;
  signal: AbortSignal;
}

export interface SessionRuntimeApi {
  /** Runs one isolated text reply without tools or a Studio conversation. */
  replyOnly?(input: ReplyOnlyInput): Promise<string>;
  getGoal?(sessionId: Id): Promise<SessionGoalState>;
  setGoal?(sessionId: Id, input: SessionGoalUpdate, beforeDispatch?: () => void): Promise<SessionGoalState>;
  clearGoal?(sessionId: Id): Promise<SessionGoalState>;
  /** Host-owned dispatch guard, rechecked after native asynchronous recovery and immediately before transport. */
  setDispatchValidation?(validate: (sessionId: Id, itemId: Id) => boolean, consumed?: (item: SessionItem) => void): void;
  setBotContextResolver?(resolve: BotContextResolver): void;
  /** Current execution eligibility can change without expiring a saved message. */
  setLeadTurnCheck?(check: (session: Session, itemId?: Id) => boolean): void;
  setExecutionValidation?(validate: (sessionId: Id, purpose: MessagePurpose, confirmedEarly?: readonly Id[]) => void): void;
  hasPendingDispatch?(sessionId: Id): boolean;
  /** Work which can outlive the visible turn (e.g. a Claude background command). */
  hasBackgroundWork?(sessionId: Id, runtime: SessionRuntime): boolean;
  pendingStarts?(): number;
  beginShutdown?(): void;
  detachObservers?(): Promise<void>;
  off?<K extends keyof RuntimeEvents>(event: K, listener: (...args: RuntimeEvents[K]) => void): unknown;
  /** Reconfigure an existing native thread and commit its new role only after the restrictions are verified. */
  promoteLeadThread?(sessionId: Id, recheck: () => void, commit: () => void): Promise<void>;
  moveWorktreeThread?(sessionId: Id, cwd: string, recheck: () => void, commit: () => void): Promise<void>;
  /** `resumeFrom` (Claude only, 接续已有会话 2026-11-05): an outside Claude session the new one goes on from (a copy of it). */
  startSession(input: { taskId: Id | null; topicId: Id | null; managedPeer?: { startedBy: Id; reportTo: Id }; delegatedBy?: { id: Id; report: boolean; automatic?: boolean }; profileId: Id; workspace: Workspace; cwd?: string; title?: string; text?: string; skillText?: string; options?: SessionOptions; resumeFrom?: string; commitResume?: (write: (taskId: Id) => Session) => Session; firstMessagePurpose?: MessagePurpose; communication?: SendOptions["communication"]; beforeStart?: () => void; beforeDispatch?: () => void; confirmedEarly?: readonly Id[]; developerInstructions?: string; supplementalInstructions?: string; leadSessionId?: Id; reopenSessionId?: Id; chatSessionId?: Id }, checkReplacement?: () => void): Promise<Session>;
  /** Claude only (接续已有会话, 2026-11-05): sessions started outside Studio that a new task can go on from. */
  outsideSessions?(): Promise<OutsideSessionList>;
  /** Claude only: the end of one of those, to recognise it; null when it has no conversation. */
  outsidePreview?(ref: string): Promise<OutsideSessionPreview | null>;
  /** Claude only: throws why a new session of the profile cannot go on from that outside session. */
  checkResume?(profileId: Id, ref: string): Promise<void>;
  /** Models (with efforts) and permission settings the profile's CLI offers. `refresh`: re-probe the CLI now. */
  choices(profileId: Id, refresh?: boolean): Promise<ProfileChoices>;
  choicesForSession?(sessionId: Id): Promise<ProfileChoices>;
  /** Switches the session's model, effort or permissions (Claude: at once; Codex: from the next turn). */
  setOptions(sessionId: Id, options: SessionOptions, checkLeadEdit?: () => void): Promise<Session>;
  /**
   * Renames the session in its runtime (Codex thread name, Claude session title), so the CLI's own resume lists show
   * it too; the stored title follows.
   */
  rename(sessionId: Id, title: string): Promise<Session>;
  /**
   * Starts a turn; while one runs, Codex steers it and Claude queues the message for the next turn. `images` go along
   * (Codex reads them from their path, Claude gets them as image blocks); `text` may be empty when there are some.
   */
  sendMessage(sessionId: Id, text: string, images?: readonly Attachment[], options?: SendOptions): Promise<{ mode: SendMode }>;
  interrupt(sessionId: Id, options?: InterruptOptions): Promise<void>;
  /**
   * Codex (2026-11-17): the session shows 等待回答 only for request_user_input_async questions its finished turn left
   * open. No turn runs, so a message starts the next one rather than waiting for a turn of another purpose to end.
   */
  betweenTurns?(sessionId: Id): boolean;
  /**
   * Codex (2026-11-17): a message can join the turn running now (turn/steer). The inbox lets the direct manager's work
   * 传话 and answers in then, instead of holding them until the turn ends.
   */
  steerable?(sessionId: Id): boolean;
  /** Deliver an existing Studio notice to that active turn only. Unsupported runtimes keep the visible notice. */
  remindTurn?(sessionId: Id, expectedTurnId: Id, noticeId: Id): Promise<void>;
  /** A command owns the thread and cannot accept messages until its turn ends. */
  exclusiveTurn?(sessionId: Id): boolean;
  /**
   * 立即发送 (2026-11-02, Claude and Codex): a message still waiting (`delivery: "waiting"`) is read by the model now —
   * the running turn gives way, as the CLIs' Send now does. Nothing when it is not waiting any more.
   */
  sendNow?(sessionId: Id, itemId: Id): Promise<void>;
  /**
   * 重新发送 a message its process never read (`delivery: "unsent"`), or one of Studio's inbox (`held`, 2026-11-04): the same
   * item goes again, with its `images`; `now` as for sendMessage.
   */
  resend?(sessionId: Id, itemId: Id, images: readonly Attachment[], options?: SendOptions): Promise<{ mode: SendMode }>;
  fork(sessionId: Id, profileId?: Id, target?: ForkTarget): Promise<Session>;
  archive(sessionId: Id): Promise<Session[]>;
  /** Release native resources for sessions archived by a larger Host transaction. */
  finishArchive?(sessions: readonly Session[]): Promise<void>;
  /** Release native idle resources when a session hands off to another runtime in place (2026-12-07). */
  releaseSession?(sessionId: Id, runtime?: SessionRuntime): Promise<void>;
  unarchive(sessionId: Id): Promise<Session[]>;
  respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void>;
  /** Answers a pending `question` item (stage 12): the reply must fit its source (see QuestionReply). */
  answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply): Promise<void>;
  /** A subscription's quota use, for profiles that have one; null otherwise. `refresh`: ask the account now. */
  usage?(profileId: Id, refresh: boolean): Promise<AccountUsage | AccountUsage[] | null>;
  /**
   * 远程额度 (2026-11-06): what usage() last read, from memory only — never asks the account (usage(false) still does
   * for a Claude account read never before). Null when nothing was read.
   */
  cachedUsage?(profileId: Id): AccountUsage | AccountUsage[] | null;
  /** Codex only: where an attached TUI connects. */
  attachInfo(sessionId: Id, beforeAttach?: () => void): Promise<{ url: string; token: string; threadId: string }>;
  setWriter(sessionId: Id, writer: Session["writer"]): Session;
  /** Claude only: hand the session to `claude --resume` in a terminal (Studio read-only meanwhile). */
  handoff?(sessionId: Id): Promise<{ command: string; cwd: string; env: Record<string, string> }>;
  /** Claude only: take a handed-off session back, importing what the terminal added. */
  reclaim?(sessionId: Id): Promise<Session>;
  /** The runtime's own `/` commands and skills for the session (stage 12, S12-E); Studio's are added by the Host. */
  listCommands?(sessionId: Id): Promise<SlashCommandList>;
  /** First-message discovery in the selected project; no persisted session or model prompt. */
  listProfileCommands?(profileId: Id, workspace: Workspace, botSkills?: boolean): Promise<SlashCommandList>;
  /** Runs one (`compact` included); see `POST /api/sessions/:id/commands`. */
  runCommand?(sessionId: Id, name: string, args: string): Promise<SlashCommandResult>;
  /** Stops a background command (Claude only). */
  stopBackground?(sessionId: Id, taskId: string): Promise<void>;
  /** Claude only (stage 15): stop the session's loop, or switch going on by itself after a usage limit. */
  setWakeChoice?(sessionId: Id, choice: { stopLoop?: boolean; autoContinue?: boolean }): Promise<Session>;
  /** The conversation settings changed: running sessions follow where the runtime can. */
  applyChatSettings?(settings: ChatSettings): void;
  /**
   * MCP 设置 (2026-11-04): the session's MCP may have changed (its own choices, its project's, the global ones or a
   * server's): a running process takes it as the runtime can (see McpApply). Claude and DSH.
   */
  refreshMcp?(sessionId: Id): Promise<McpApply>;
  /** Claude: the MCP servers of the session's running process as it reports them now; null when none runs. */
  mcpStatus?(sessionId: Id): Promise<Array<{ name: string; status: string; error?: string; source?: string }> | null>;
  /** Claude (任务页侧栏，2026-11-18): the running process's context, by category; null when none runs. */
  contextUsage?(sessionId: Id): Promise<ContextBreakdown | null>;
  /** Claude (2026-11-18): reconnects one MCP server of the running process (throws on failure); false when none runs. */
  reconnectMcp?(sessionId: Id, name: string): Promise<boolean>;
  on(event: "event", listener: (e: HostEvent) => void): unknown;
  on(event: "log", listener: (line: string) => void): unknown;
  on(event: "message-delivered", listener: (sessionId: Id, text: string) => void): unknown;
}

/** The optional operations: a router made `around` one runtime offers only those that runtime has. */
const OPTIONAL = ["usage", "cachedUsage", "handoff", "reclaim", "listCommands", "listProfileCommands", "runCommand", "stopBackground", "setWakeChoice", "applyChatSettings", "refreshMcp", "mcpStatus", "contextUsage", "reconnectMcp", "outsideSessions", "outsidePreview", "checkResume", "getGoal", "setGoal", "clearGoal"] as const;

/**
 * Routes calls to the runtime of the session, or of the profile for new sessions. The Host's own (host-process.ts) has
 * Codex, Claude and DSH; HostService registers "remote" (copies of tasks paired devices granted this computer, 远程
 * step 2) — 2026-11-05, plans/host-structure.md 8a: it used to be a wrapper around the router.
 */
export abstract class RuntimeRouter extends EventEmitter<RuntimeEvents> implements SessionRuntimeApi {
  protected abstract assertExecutor(store: Store, taskId: Id | null): void;
  checkLeadStart: (input: Parameters<SessionRuntimeApi["startSession"]>[0]) => void = () => undefined;
  checkLeadTurn: (sessionId: Id) => void = () => undefined;
  checkTaskWorktree: (taskId: Id, cwd: string | undefined, work: boolean) => void = () => undefined;
  reserveLeadWrite: (session: Session, itemId?: Id) => boolean = () => false;
  checkTaskDependencies: (taskId: Id, purpose: MessagePurpose, sessionId?: Id, confirmedEarly?: readonly Id[]) => void = () => undefined;
  checkLeadBoundary: (sessionId: Id) => void = () => undefined;
  checkLeadRestore: (sessionId: Id) => void = (sessionId) => this.checkLeadBoundary(sessionId);
  checkLeadOptions: (sessionId: Id, options: SessionOptions) => void = (sessionId) => this.checkLeadBoundary(sessionId);
  private context: { task: (taskId: Id) => string; session: (sessionId: Id) => string; goal?: (sessionId: Id) => string; startup?: (taskId: Id) => string; validate: (sessionId: Id, itemId: Id) => boolean; consumed?: (item: SessionItem) => void; checkStart?: (taskId: Id, freeze: boolean, sessionId?: Id) => void; defer?: (sessionId: Id, text: string, images: readonly Attachment[], options: SendOptions) => Promise<{ mode: SendMode }> } | null = null;
  private readonly purposeBoundaries = new Map<Id, Id>();
  private readonly dispatching = new Map<Id, { purpose: MessagePurpose; done: Promise<void>; exclusive?: boolean }>();
  private readonly goalStopVersions = new Map<Id, number>();
  private readonly goalPreparing = new Map<Id, () => void>();
  private stopping = false;
  private transferring = false;
  private starting = 0;

  beginShutdown(): void {
    this.stopping = true;
  }

  /** Scheduled work shares the same admission fence as user sends during a live restart. */
  setTransferring(value: boolean): void {
    this.transferring = value;
  }

  private requireRunningHost(): void {
    if (this.stopping || this.transferring) throw Object.assign(new Error("后台正在关闭，请在重启完成后重试。"), { code: "conflict" });
  }

  // A new session may not have an id yet. Standalone model replies never get one.
  pendingStarts(): number {
    return this.starting;
  }

  private trackStart<T>(start: () => Promise<T>): Promise<T> {
    this.requireRunningHost();
    this.starting++;
    try {
      return start().finally(() => { this.starting--; });
    } catch (error) {
      this.starting--;
      throw error;
    }
  }

  hasBackgroundWork(sessionId: Id, runtime: SessionRuntime): boolean {
    return !!(this.runtimes[runtime] ?? this.fallback)?.hasBackgroundWork?.(sessionId, runtime);
  }

  /** One Host-owned context assembler for every runtime, including first messages and resumed sessions. */
  setMessageContext(context: NonNullable<RuntimeRouter["context"]>): void {
    this.context = context;
    for (const runtime of [...Object.values(this.runtimes), ...(this.fallback ? [this.fallback] : [])]) this.wireRuntimeChecks(runtime);
  }

  private wireRuntimeChecks(runtime: SessionRuntimeApi): void {
    if (this.context) runtime.setDispatchValidation?.(this.context.validate, this.context.consumed);
    if (this.botContextResolver) runtime.setBotContextResolver?.(this.botContextResolver);
    runtime.setLeadTurnCheck?.((session, itemId) => this.reserveLeadWrite(session, itemId));
    runtime.setExecutionValidation?.((sessionId, purpose, confirmedEarly) => this.checkSessionStart(sessionId, purpose, confirmedEarly));
  }

  private sessionPrompt?: (input: Parameters<SessionRuntimeApi["startSession"]>[0]) => Promise<{ prompt?: string; unavailable: string[] } | undefined>;
  private botContextResolver?: BotContextResolver;

  setBotContextResolver(resolve: BotContextResolver): void {
    this.botContextResolver = resolve;
    for (const runtime of [...Object.values(this.runtimes), ...(this.fallback ? [this.fallback] : [])]) this.wireRuntimeChecks(runtime);
  }

  setSessionPromptContext(resolve: NonNullable<RuntimeRouter["sessionPrompt"]>): void {
    this.sessionPrompt = resolve;
  }

  private withContext(text: string, context: string): string {
    // A queued message keeps the version it already carries, even after another version is applied to the task.
    return !context || text.includes(context) ? text : `${text}\n\n${context}`;
  }
  /** `around`: the one runtime every session and profile goes to that no registered runtime takes. */
  private fallback: SessionRuntimeApi | null = null;

  constructor(
    private readonly store: Store,
    private readonly profiles: readonly ModelProfile[],
    private readonly runtimes: Partial<Record<SessionRuntime, SessionRuntimeApi>>,
  ) {
    super();
    for (const r of Object.values(runtimes)) this.listen(r);
  }

  /**
   * A router around a single runtime (tests give HostService one, not a router): it takes every session and profile no
   * runtime registered later takes, and what it does not offer the router does not either (features ask whether the
   * runtime has an operation).
   */
  static around<T extends RuntimeRouter>(this: new (...args: ConstructorParameters<typeof RuntimeRouter>) => T, store: Store, runtime: SessionRuntimeApi): T {
    const router = new this(store, [], {});
    router.fallback = runtime;
    router.listen(runtime);
    for (const k of OPTIONAL) if (!runtime[k]) (router as unknown as Record<string, unknown>)[k] = undefined;
    return router;
  }

  /** One more runtime, for the sessions that name it (HostService: "remote"). */
  register(name: SessionRuntime, runtime: SessionRuntimeApi): void {
    if (this.runtimes[name]) throw new Error(`the ${name} runtime is there already`);
    this.runtimes[name] = runtime;
    if (this.context) this.wireRuntimeChecks(runtime);
    this.listen(runtime);
  }

  /** Releases idle native resources held by a runtime when a session hands off to another runtime in place. */
  async releaseSession(sessionId: Id, runtime?: SessionRuntime): Promise<void> {
    const target = runtime ? this.runtimes[runtime] : this.runtimes[this.store.getSession(sessionId)?.runtime ?? "codex"];
    await target?.releaseSession?.(sessionId);
  }

  private readonly subscriptions = new Map<SessionRuntimeApi, () => void>();

  private listen(r: SessionRuntimeApi): void {
    if (this.subscriptions.has(r)) return;
    const event = (e: HostEvent) => this.emit("event", e);
    const log = (line: string) => this.emit("log", line);
    const delivered = (id: Id, text: string) => this.emit("message-delivered", id, text);
    r.on("event", event);
    r.on("log", log);
    r.on("message-delivered", delivered);
    this.subscriptions.set(r, () => {
      r.off?.("event", event);
      r.off?.("log", log);
      r.off?.("message-delivered", delivered);
    });
  }

  private readonly detaching = new StopOnce();
  detachObservers(): Promise<void> {
    return this.detaching.run(async () => {
      const subscriptions = [...this.subscriptions];
      this.subscriptions.clear();
      const results = await Promise.allSettled(subscriptions.map(([runtime, detach]) =>
        stopInOrder(detach, () => runtime.detachObservers?.())));
      const errors = results.flatMap(r => r.status === "rejected" ? [r.reason] : []);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "多个运行时未正常释放监听。");
    });
  }

  private byRuntime(runtime: SessionRuntime): SessionRuntimeApi {
    const r = this.runtimes[runtime] ?? this.fallback;
    if (!r) throw new Error(`the ${runtime} runtime is not available in this Host`);
    return r;
  }

  private forSession(sessionId: Id): SessionRuntimeApi {
    const s = this.store.getSession(sessionId);
    if (!s) {
      // Around one runtime: it says what is wrong itself, as it did when it was called directly.
      if (this.fallback) return this.fallback;
      throw new Error(`session ${sessionId} not found`);
    }
    return this.byRuntime(s.runtime);
  }

  /**
   * In a turn, as message purposes see it. Not Codex's 等待回答 after its turn ended (betweenTurns): 2026-11-17 the Free
   * 主控's answer to its async question was held for that "turn" of another purpose, and nothing ever ended it.
   */
  private inNativeTurn(session: Session): boolean {
    // Not forSession: this runs in event listeners, where a throw would cut off the listeners after it.
    return inTurn(session.status) && !(this.runtimes[session.runtime] ?? this.fallback)?.betweenTurns?.(session.id);
  }

  /** A message can join the session's running turn now (Codex's turn/steer); false where the runtime cannot. */
  steerable(sessionId: Id): boolean {
    const s = this.store.getSession(sessionId);
    return !!s && s.runtime !== "remote" && !!(this.runtimes[s.runtime] ?? this.fallback)?.steerable?.(sessionId);
  }

  async remindTurn(sessionId: Id, expectedTurnId: Id, noticeId: Id): Promise<void> {
    if (this.steerable(sessionId)) await this.forSession(sessionId).remindTurn?.(sessionId, expectedTurnId, noticeId);
  }

  /** Codex's 等待回答 with no turn running: only the person's answer is awaited (the inbox lets theirs in, 2026-11-17). */
  betweenTurns(sessionId: Id): boolean {
    const s = this.store.getSession(sessionId);
    return !!s && s.runtime !== "remote" && !!(this.runtimes[s.runtime] ?? this.fallback)?.betweenTurns?.(sessionId);
  }

  hasPendingDispatch(sessionId: Id): boolean {
    return this.dispatching.has(sessionId) || this.purposeBoundaries.has(sessionId) || this.goalPreparing.has(sessionId);
  }

  /** The runtime of a profile: its own, "remote" for a remote copy's model (remoteProfileId), or the one runtime. */
  private forProfile(profileId: Id): SessionRuntimeApi | undefined {
    const profile = this.profiles.find((p) => p.id === profileId);
    if (profile) return this.runtimes[profile.runtime] ?? this.fallback ?? undefined;
    if (parseRemoteProfileId(profileId) && this.runtimes.remote) return this.runtimes.remote;
    return this.fallback ?? undefined;
  }

  async replyOnly(input: ReplyOnlyInput): Promise<string> {
    const runtime = this.forProfile(input.profileId);
    if (!runtime) throw profileGone(input.profileId);
    if (!runtime.replyOnly) throw new Error("这个模型渠道暂不支持独立文本推理。");
    return this.trackStart(() => runtime.replyOnly!(input));
  }

  private requireProfileRuntime(profileId: Id): SessionRuntimeApi {
    const profile = this.profiles.find((p) => p.id === profileId);
    if (profile) return this.byRuntime(profile.runtime);
    const r = this.forProfile(profileId);
    if (!r) throw new Error(`unknown profile ${profileId}`);
    return r;
  }

  /** Claude's operations that are not about one session (接续已有会话). */
  private get claude(): SessionRuntimeApi | undefined {
    return this.runtimes.claude ?? this.fallback ?? undefined;
  }

  startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0], checkReplacement?: () => void) {
    return this.trackStart(() => this.launchSession(input, checkReplacement));
  }

  private launchSession(input: Parameters<SessionRuntimeApi["startSession"]>[0], checkReplacement?: () => void) {
    const purpose = input.firstMessagePurpose ?? (input.text?.trim() ? "work" : undefined);
    if ((checkReplacement && (input.text || purpose !== "reopen" || !input.taskId)) || (input.reopenSessionId && (!checkReplacement || input.leadSessionId))) {
      throw new Error("A replacement must be provisioned before sending its first message");
    }
    const checkStart = (freeze: boolean, owner = input) => {
      this.requireRunningHost();
      this.checkLeadStart(owner);
      if (!owner.taskId) return;
      if (!input.leadSessionId) this.assertExecutor(this.store, owner.taskId);
      // A reserved read-only lead uses the project directory. A prior execution checkout stays with the handoff.
      if (!input.leadSessionId) this.checkTaskWorktree(owner.taskId, input.cwd, !!purpose && !keepsAcceptance(purpose));
      if (purpose) this.checkTaskDependencies(owner.taskId, purpose, undefined, input.confirmedEarly);
      if (checkReplacement) checkReplacement();
      else this.context?.checkStart?.(owner.taskId, freeze);
    };
    checkStart(true);
    const context = input.taskId ? this.context?.task(input.taskId) ?? "" : "";
    const startup = input.text && input.taskId ? this.context?.startup?.(input.taskId) ?? "" : "";
    const text = input.text ? this.withContext(this.withContext(input.text, startup), context) : input.text;
    const beforeDispatch = this.frozenInputGuard(text ?? "", context, () => input.taskId ? this.context?.task(input.taskId) ?? "" : "", () => checkStart(false), input.beforeDispatch);
    const beforeStart = () => { beforeDispatch(); input.beforeStart?.(); };
    const runtime = this.requireProfileRuntime(input.profileId);
    const commitResume = input.commitResume;
    const launch = { ...input, ...(commitResume ? { commitResume: (write: (taskId: Id) => Session) => commitResume((taskId) => {
      checkStart(true, { ...input, taskId });
      return write(taskId);
    }) } : {}), ...(text !== undefined ? { text, skillText: input.skillText ?? input.text ?? "" } : {}), beforeStart, beforeDispatch };
    if (!this.sessionPrompt) return runtime.startSession(launch);
    return this.sessionPrompt(input).then(async (context) => {
      this.checkLeadStart(input);
      const supplementalInstructions = [input.supplementalInstructions, context?.prompt].filter(Boolean).join("\n\n");
      const session = await runtime.startSession({ ...launch, ...(supplementalInstructions ? { supplementalInstructions } : {}) });
      if (context?.unavailable.length) {
        const message = `这个聊天未加载以下 Bot 技能，请检查当前工作目录、渠道或插件状态：${context.unavailable.join("、")}`;
        const item = this.store.appendItem({ id: newId("i-bot-skills"), sessionId: session.id, type: "notice", level: "warning", message, createdAt: new Date().toISOString() });
        this.emit("event", this.store.appendEvent({ type: "item.appended", item }));
      }
      return session;
    });
  }
  sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}) {
    const goalSession = this.store.getSession(sessionId);
    if (goalSession?.goal?.status === "active" && (options.purpose === "inquiry" || options.purpose === "notification")) throw Object.assign(new Error("Goal 正在持续执行，请先暂停续跑，再发起只读询问或通知。"), { code: "bad_request" });
    const taskId = goalSession?.taskId;
    const purpose = options.purpose ?? "work";
    this.checkSessionStart(sessionId, purpose, options.confirmedEarly);
    const work = !options.purpose || options.purpose === "work" || options.purpose === "reopen";
    const startup = taskId && goalSession.runtime !== "remote" && work ? this.context?.startup?.(taskId) ?? "" : "";
    const context = this.context?.session(sessionId) ?? "";
    const input = this.withContext(startup && !this.store.hasWorkInput(sessionId) ? this.withContext(text, startup) : text, context);
    options = { ...options, skillText: options.skillText ?? text };
    const beforeDispatch = this.frozenInputGuard(input, context, () => this.context?.session(sessionId) ?? "", () => this.checkSessionStart(sessionId, purpose, options.confirmedEarly), options.beforeDispatch);
    const session = this.store.getSession(sessionId);
    if (session?.runtime !== "remote" && this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) {
      if (!this.context?.defer) throw Object.assign(new Error("请等当前会话切换工作树后再发送。"), { code: "conflict" });
      return this.context.defer(sessionId, input, images, { ...options, purpose, afterTurn: true, now: false });
    }
    // A review/compaction owns its turn, including the gap between RPC acknowledgement and turn/started.
    if (session?.runtime === "codex" && this.context?.defer && (this.dispatching.get(sessionId)?.exclusive || (this.inNativeTurn(session) && this.forSession(sessionId).exclusiveTurn?.(sessionId)))) {
      return this.context.defer(sessionId, input, images, { ...options, purpose, afterTurn: true, now: false });
    }
    const waitsForTurn = session && this.inNativeTurn(session) && (options.afterTurn || !joinsPurpose(purpose, currentMessagePurpose(this.store, sessionId)));
    if (session?.runtime !== "remote" && (waitsForTurn || this.dispatching.has(sessionId) || this.purposeBoundaries.has(sessionId) || options.queuedFromDevice)) {
      if (!this.context?.defer) throw Object.assign(new Error("当前回合用途不同，请等这一轮结束后再发送。"), { code: "conflict" });
      // 2026-12-28: A read-only inquiry sent while a writable turn is running waits for that turn to finish separately.
      const deferOpts = purpose === "inquiry" && waitsForTurn ? { ...options, purpose, afterTurn: true, now: false } : { ...options, purpose };
      return this.context.defer(sessionId, input, images, deferOpts);
    }
    return this.dispatchMessage(sessionId, purpose, () => this.forSession(sessionId).sendMessage(sessionId, input, images, { ...options, purpose, beforeDispatch }));
  }
  private checkSessionStart(sessionId: Id, purpose: MessagePurpose, confirmedEarly?: readonly Id[]): void {
    this.requireRunningHost();
    this.checkLeadTurn(sessionId);
    const session = this.store.getSession(sessionId);
    if (!session?.taskId) return;
    if (this.store.getKv("execution.stopping:" + sessionId)) throw Object.assign(new Error("上一次命令尚未确认停止，暂不能启动新工作。"), { code: "conflict" });
    const task = this.store.getTask(session.taskId);
    // A session opened before the task became managed can still own a writable runtime thread.
    if (task?.managerTaskId && !task.lead && session.startedBy && session.options.permission !== readOnlyBotPermission(session.runtime)) {
      throw Object.assign(new Error("此协作会话未按只读权限启动，请由本卡负责会话重新开启。"), { code: "read_only" });
    }
    if (task?.managerTaskId && taskExecutionPermission(this.store, task.id) && session.workspaceId !== task.workspaceId) {
      throw Object.assign(new Error("受管执行卡的会话须使用派工指定的项目。"), { code: "conflict" });
    }
    if (session.runtime !== "codex" && taskExecutionNetworkAccess(this.store, session.taskId)) {
      throw Object.assign(new Error("此执行卡的联网授权仅支持 Codex，请选择 Codex 渠道或先关闭该卡的联网授权。"), { code: "conflict" });
    }
    if (!session.botLeadTerm) this.assertExecutor(this.store, session.taskId);
    if (!session.botLeadTerm) this.checkTaskWorktree(session.taskId, session.cwd ?? undefined, !keepsAcceptance(purpose));
    this.checkTaskDependencies(session.taskId, purpose, sessionId, confirmedEarly);
    this.context?.checkStart?.(session.taskId, false, sessionId);
  }
  private frozenInputGuard(input: string, context: string, currentContext: () => string, checkStart: () => void, previous?: () => void): () => void {
    const tokens = (value: string) => [...value.matchAll(/^\[AMO_SHARED_CONTEXT:([^\]]+)\]\r?$/gm)].map((match) => match[1]);
    const expected = tokens(context);
    return () => {
      previous?.(); checkStart();
      const current = tokens(currentContext());
      if (JSON.stringify(current) !== JSON.stringify(expected) || tokens(input).some((token) => !current.includes(token))) throw Object.assign(new Error("共同需求要求或管理归属已变化，这次待发送输入已失效，请重新发送。"), { code: "conflict" });
    };
  }
  private prepareMessagePurpose(sessionId: Id, purpose: MessagePurpose): void {
    const session = this.store.getSession(sessionId);
    queueMessagePurpose(this.store, sessionId, purpose, !!session && this.inNativeTurn(session));
  }
  /** An idle session may already be recovering inside an awaited native send. Reserve it before that first await. */
  private dispatchMessage<T extends SlashCommandResult>(sessionId: Id, purpose: MessagePurpose, send: () => Promise<T>, exclusive = false): Promise<T> {
    const owner = this.store.getSession(sessionId);
    if (!owner || owner.runtime === "remote") return send();
    if (owner.goal?.status === "active" && (purpose === "inquiry" || purpose === "notification")) return Promise.reject(Object.assign(new Error("Goal 正在持续执行，请先暂停续跑，再发起只读询问或通知。"), { code: "bad_request" }));
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    let observed = this.inNativeTurn(owner), returned = false, released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.off("event", listener);
      this.dispatching.delete(sessionId);
      finish();
      const session = this.store.getSession(sessionId);
      if (session) this.emit("event", this.store.appendEvent({ type: "session.upserted", session }));
    };
    const listener = (event: HostEvent) => {
      if (event.type !== "session.upserted" || event.session.id !== sessionId) return;
      const current = this.store.getSession(sessionId);
      // A turn row precedes setStatus(running) in Codex. Releasing there would reenter the inbox while still idle.
      if (current && (this.inNativeTurn(current) || current.status === "error" || current.status === "interrupted" || current.status === "completed")) { observed = true; if (returned) release(); }
    };
    this.dispatching.set(sessionId, { purpose, done, exclusive });
    this.on("event", listener);
    return (async () => {
      try {
        this.prepareMessagePurpose(sessionId, purpose);
        const result = await send();
        // RPC acknowledgement can precede turn/started. A second input must not race that notification either.
        returned = true;
        if (result.mode !== "start" || observed) release();
        return result;
      } catch (error) { release(); throw error; }
    })();
  }
  outsideSessions(): Promise<OutsideSessionList> {
    const r = this.claude;
    if (!r?.outsideSessions) return Promise.resolve({ sessions: [], unavailable: "这个 Studio 没有 Claude" });
    return r.outsideSessions();
  }
  outsidePreview(ref: string): Promise<OutsideSessionPreview | null> {
    const r = this.claude;
    return r?.outsidePreview ? r.outsidePreview(ref) : Promise.resolve(null);
  }
  async checkResume(profileId: Id, ref: string): Promise<void> {
    const r = this.claude;
    if (!r?.checkResume) throw Object.assign(new Error("这个 Studio 没有 Claude"), { code: "bad_request" });
    return r.checkResume(profileId, ref);
  }
  sendNow(sessionId: Id, itemId: Id): Promise<void> {
    if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) throw Object.assign(new Error("请等当前会话切换工作树后再立即发送。"), { code: "conflict" });
    const item = this.store.getItem(itemId);
    if (item?.type === "user" && item.delivery === "expired") throw Object.assign(new Error(item.deliveryReason || "这条消息已过期，不能重新发送。"), { code: "conflict" });
    const r = this.forSession(sessionId);
    if (!r.sendNow) throw Object.assign(new Error("这种会话不能立即发送：消息会在这一轮结束后发出"), { code: "bad_request" });
    if (this.context && !this.context.validate(sessionId, itemId)) throw Object.assign(new Error("共同需求通知已失效，请读取当前任务的共同需求。"), { code: "conflict" });
    this.checkSessionStart(sessionId, item?.type === "user" ? item.messagePurpose ?? "work" : "work");
    return r.sendNow(sessionId, itemId);
  }
  resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const r = this.forSession(sessionId);
    if (!r.resend) throw Object.assign(new Error("这种会话不能重新发送消息"), { code: "bad_request" });
    if (this.context && !this.context.validate(sessionId, itemId)) throw Object.assign(new Error("共同需求通知已失效，请读取当前任务的共同需求。"), { code: "conflict" });
    const item = this.store.getItem(itemId);
    const purpose = item?.type === "user" ? item.messagePurpose ?? "work" : options.purpose ?? "work";
    this.checkSessionStart(sessionId, purpose, options.confirmedEarly);
    if (item?.type === "user" && item.delivery === "expired") throw Object.assign(new Error(item.deliveryReason || "这条消息已过期，不能重新发送。"), { code: "conflict" });
    const session = this.store.getSession(sessionId);
    if (session?.runtime !== "remote" && this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) {
      if (item?.type === "user" && item.delivery === "unsent" && this.context?.defer) return this.context.defer(sessionId, item.text, images, { ...options, purpose, afterTurn: true, now: false, deferredItemId: itemId });
      return Promise.resolve({ mode: "queue" });
    }
    const pendingDispatch = session?.runtime !== "remote" ? this.dispatching.get(sessionId) : undefined;
    if (pendingDispatch) {
      if (options.now) return pendingDispatch.done.then(() => this.resend(sessionId, itemId, images, options));
      if (item?.type === "user" && item.delivery === "unsent" && this.context?.defer) return this.context.defer(sessionId, item.text, images, { ...options, purpose: item.messagePurpose ?? "work", deferredItemId: itemId });
      return Promise.resolve({ mode: "queue" });
    }
    if (session?.runtime !== "remote" && !options.boundaryDispatch && this.purposeBoundaries.has(sessionId)) return Promise.resolve({ mode: "queue" });
    if (session?.runtime !== "remote" && session && this.inNativeTurn(session) && item?.type === "user" && item.sessionId === sessionId && (item.delivery === "held" || item.delivery === "unsent")) {
      const samePurpose = joinsPurpose(item.messagePurpose ?? "work", currentMessagePurpose(this.store, sessionId));
      if (options.now && !samePurpose) return this.crossPurposeBoundary(sessionId, itemId, images, options);
      if (!options.now && (item.afterTurn || !samePurpose)) {
        if (item.delivery === "unsent" && this.context?.defer) return this.context.defer(sessionId, item.text, images, { ...options, purpose: item.messagePurpose ?? "work", deferredItemId: itemId });
        return Promise.resolve({ mode: "queue" });
      }
    }
    if (item?.type === "user" && item.sessionId === sessionId && (item.delivery === "held" || item.delivery === "unsent")) {
      const text = /^\[AMO_SHARED_CONTEXT:[^\]]+\]\r?$/m.test(item.text) ? item.text : this.withContext(item.text, this.context?.session(sessionId) ?? "");
      // Capture the boundary before the adapter can open a turn. Some adapters never echo a turn ID for the input.
      const dispatchAfterSeq = item.fromPerson && item.afterTurn ? this.store.lastItemSeq(sessionId) : undefined;
      if (text !== item.text || dispatchAfterSeq !== undefined) this.emit("event", this.store.appendEvent({ type: "item.updated", item: this.store.replaceItem({ ...item, text, dispatchAfterSeq }) }));
    }
    let dispatchStarted = false;
    const send = () => r.resend!(sessionId, itemId, images, { ...options, skillText: item?.type === "user" ? item.queuedSkillText : undefined, purpose, beforeDispatch: () => {
      options.beforeDispatch?.();
      // Preparing a runtime may have awaited a thread or model after the inbox first checked this delivery.
      if (item?.type === "user" && item.responsibilityFollowUp && this.context && !this.context.validate(sessionId, itemId))
        throw Object.assign(new Error("追加要求已失效，请回到原任务核对。"), { code: "conflict" });
      this.checkSessionStart(sessionId, purpose, options.confirmedEarly);
      dispatchStarted = true;
    } });
    return (item?.type === "user" && item.sessionId === sessionId && (item.delivery === "held" || item.delivery === "unsent") ? this.dispatchMessage(sessionId, item.messagePurpose ?? "work", send) : send()).catch((error: unknown) => {
      // Only retry automatically if the adapter had not reached dispatch. A lost receipt after dispatch is ambiguous.
      if ((this.stopping && !dispatchStarted) || !this.store.db.isOpen) throw error;
      const latest = this.store.getItem(itemId);
      if (latest?.type === "user" && (latest.delivery === "held" || latest.delivery === "unsent")) this.emit("event", this.store.appendEvent({ type: "item.updated", item: this.store.replaceItem({ ...latest, delivery: "unsent", deliveryReason: error instanceof Error ? error.message : String(error) }) }));
      throw error;
    });
  }
  private async crossPurposeBoundary(sessionId: Id, itemId: Id, images: readonly Attachment[], options: SendOptions): Promise<{ mode: SendMode }> {
    this.purposeBoundaries.set(sessionId, itemId);
    let cleanup: () => void = () => undefined;
    const ended = new Promise<void>((resolve, reject) => {
      const listener = (event: HostEvent) => { if (event.type === "session.upserted" && event.session.id === sessionId && !this.inNativeTurn(event.session)) resolve(); };
      this.on("event", listener);
      const timer = setTimeout(() => reject(Object.assign(new Error("旧回合尚未结束，消息仍在等待；请稍后重试立即发送。"), { code: "conflict" })), STOP_GRACE_MS);
      timer.unref?.();
      cleanup = () => { clearTimeout(timer); this.off("event", listener); };
      const current = this.store.getSession(sessionId); if (!current || !this.inNativeTurn(current)) resolve();
    });
    try {
      await Promise.all([ended, this.forSession(sessionId).interrupt(sessionId)]);
      return await this.resend(sessionId, itemId, images, { ...options, now: false, boundaryDispatch: true });
    } finally {
      cleanup();
      this.purposeBoundaries.delete(sessionId);
      const session = this.store.getSession(sessionId);
      if (session) this.emit("event", this.store.appendEvent({ type: "session.upserted", session }));
    }
  }
  choices(profileId: Id, refresh?: boolean) {
    return this.requireProfileRuntime(profileId).choices(profileId, refresh);
  }
  choicesForSession(sessionId: Id): Promise<ProfileChoices> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);
    return this.forSession(sessionId).choices(session.profileId);
  }
  setOptions(sessionId: Id, options: SessionOptions) {
    this.checkLeadOptions(sessionId, options);
    const session = this.store.getSession(sessionId);
    const lead = session?.taskId && this.store.getTask(session.taskId)?.lead;
    return this.forSession(sessionId).setOptions(sessionId, options, lead ? () => {
      if (this.hasPendingDispatch(sessionId) && options.permission !== session.options.permission) throw new Error("主控正在发送消息，请在空闲时调整权限。");
      this.checkLeadOptions(sessionId, options);
    } : undefined);
  }
  async usage(profileId: Id, refresh: boolean): Promise<AccountUsage | AccountUsage[] | null> {
    const r = this.forProfile(profileId);
    return r?.usage ? r.usage(profileId, refresh) : null;
  }
  cachedUsage(profileId: Id): AccountUsage | AccountUsage[] | null {
    const r = this.forProfile(profileId);
    return r?.cachedUsage ? r.cachedUsage(profileId) : null;
  }
  rename(sessionId: Id, title: string) {
    return this.forSession(sessionId).rename(sessionId, title);
  }
  interrupt(sessionId: Id, options?: InterruptOptions) {
    if (!options?.expectedTurnId) this.cancelGoalPreparation(sessionId);
    return this.forSession(sessionId).interrupt(sessionId, options);
  }
  fork(sessionId: Id, profileId?: Id, target?: ForkTarget) {
    this.checkLeadBoundary(sessionId);
    return this.trackStart(() => this.forSession(sessionId).fork(sessionId, profileId, target));
  }

  promoteLeadThread(sessionId: Id, recheck: () => void, commit: () => void): Promise<void> {
    const native = this.forSession(sessionId);
    if (!native.promoteLeadThread) throw Object.assign(new Error("此模型渠道无法验证原线程的只读切换。"), { code: "conflict" });
    return native.promoteLeadThread(sessionId, recheck, commit);
  }

  moveWorktreeThread(sessionId: Id, cwd: string, recheck: () => void, commit: () => void): Promise<void> {
    const native = this.forSession(sessionId);
    if (!native.moveWorktreeThread) throw Object.assign(new Error("此模型渠道无法在原会话切换工作目录。"), { code: "conflict" });
    return native.moveWorktreeThread(sessionId, cwd, () => {
      recheck();
      const session = this.store.getSession(sessionId);
      if (session?.taskId) this.checkTaskWorktree(session.taskId, cwd, true);
    }, commit);
  }
  archive(sessionId: Id) {
    const descendants = new Set([sessionId]);
    for (let previous = -1; previous !== descendants.size;) {
      previous = descendants.size;
      for (const s of this.store.listSessions()) if (s.parentId && descendants.has(s.parentId)) descendants.add(s.id);
    }
    for (const id of descendants) this.cancelGoalPreparation(id);
    return this.forSession(sessionId).archive(sessionId);
  }
  async finishArchive(sessions: readonly Session[]) {
    const byRuntime = new Map<SessionRuntimeApi, Session[]>();
    for (const session of sessions) {
      this.cancelGoalPreparation(session.id);
      const runtime = this.byRuntime(session.runtime);
      const own = byRuntime.get(runtime) ?? [];
      own.push(session);
      byRuntime.set(runtime, own);
    }
    await Promise.all([...byRuntime].map(([runtime, own]) => runtime.finishArchive?.(own)));
  }
  unarchive(sessionId: Id) {
    const session = this.store.getSession(sessionId);
    if (session?.taskId && !session.botLeadTerm) this.checkLeadRestore(sessionId);
    return this.forSession(sessionId).unarchive(sessionId);
  }
  respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision) {
    return this.forSession(sessionId).respondApproval(sessionId, approvalId, decision);
  }
  answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply) {
    return this.forSession(sessionId).answerQuestion(sessionId, itemId, reply);
  }
  attachInfo(sessionId: Id) {
    this.checkLeadBoundary(sessionId);
    return this.forSession(sessionId).attachInfo(sessionId, () => this.checkLeadBoundary(sessionId));
  }
  setWriter(sessionId: Id, writer: Session["writer"]) {
    if (writer === "terminal-shared" || writer === "terminal-handoff") this.checkLeadBoundary(sessionId);
    return this.forSession(sessionId).setWriter(sessionId, writer);
  }
  handoff(sessionId: Id) {
    this.checkLeadBoundary(sessionId);
    const r = this.forSession(sessionId);
    if (!r.handoff) throw new Error("this runtime does not hand sessions to a terminal");
    return r.handoff(sessionId);
  }
  async reclaim(sessionId: Id): Promise<Session> {
    const r = this.forSession(sessionId);
    return r.reclaim ? r.reclaim(sessionId) : r.setWriter(sessionId, "workbench");
  }
  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const r = this.forSession(sessionId);
    return r.listCommands ? r.listCommands(sessionId) : { commands: [] };
  }
  async listProfileCommands(profileId: Id, workspace: Workspace, botSkills?: boolean): Promise<SlashCommandList> {
    const r = this.requireProfileRuntime(profileId);
    return r.listProfileCommands ? r.listProfileCommands(profileId, workspace, botSkills) : { commands: [], note: "这个模型的技能列表需在会话启动后读取" };
  }
  runCommand(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) throw Object.assign(new Error("请等当前会话切换工作树后再运行命令。"), { code: "conflict" });
    this.checkLeadBoundary(sessionId);
    this.checkSessionStart(sessionId, name === "compact" ? "inquiry" : "work");
    const r = this.forSession(sessionId);
    if (!r.runCommand) throw new Error("this runtime has no commands");
    const session = this.store.getSession(sessionId);
    if (session?.runtime === "codex" && (name === "compact" || name === "code-review")) {
      if (this.hasPendingDispatch(sessionId) || this.inNativeTurn(session)) return Promise.reject(Object.assign(new Error("回复还在生成，这一轮结束后再运行这个命令"), { code: "conflict" }));
      return this.dispatchMessage(sessionId, name === "compact" ? "inquiry" : "work", () => r.runCommand!(sessionId, name, args), true);
    }
    return r.runCommand(sessionId, name, args);
  }
  stopBackground(sessionId: Id, taskId: string): Promise<void> {
    const r = this.forSession(sessionId);
    if (!r.stopBackground) throw new Error("this runtime has no background commands");
    return r.stopBackground(sessionId, taskId);
  }
  setWakeChoice(sessionId: Id, choice: { stopLoop?: boolean; autoContinue?: boolean }): Promise<Session> {
    if (choice.autoContinue) {
      this.checkLeadBoundary(sessionId);
      this.checkSessionStart(sessionId, "work");
    }
    const r = this.forSession(sessionId);
    if (!r.setWakeChoice) throw new Error("this runtime has no loop");
    return r.setWakeChoice(sessionId, choice);
  }
  async getGoal(sessionId: Id): Promise<SessionGoalState> {
    const r = this.forSession(sessionId);
    return r.getGoal ? r.getGoal(sessionId) : { goal: null, unavailable: "这个 Agent 尚未接入原生 Goal。" };
  }
  async setGoal(sessionId: Id, input: SessionGoalUpdate, beforeDispatch?: () => void): Promise<SessionGoalState> {
    if (input.status !== "paused") this.requireRunningHost();
    const r = this.forSession(sessionId);
    if (!r.setGoal) throw Object.assign(new Error("这个 Agent 尚未接入原生 Goal。"), { code: "bad_request" });
    if (this.store.getSession(sessionId)?.kind === "sub") throw Object.assign(new Error("子 agent 的生命周期由父会话管理，不能单独控制 Goal。"), { code: "bad_request" });
    const activates = input.status !== "paused";
    if (activates) this.checkLeadBoundary(sessionId);
    if (!activates) this.cancelGoalPreparation(sessionId);
    const stopVersion = this.goalStopVersions.get(sessionId) ?? 0;
    const context = activates ? this.context?.session(sessionId) ?? "" : "";
    let preparing = false;
    let finish!: () => void;
    const reservation = { purpose: "work" as const, done: new Promise<void>((resolve) => { finish = resolve; }) };
    const check = this.frozenInputGuard(context, context, () => activates ? this.context?.session(sessionId) ?? "" : "", () => {}, () => {
      beforeDispatch?.();
      if (activates) this.checkLeadBoundary(sessionId);
      const s = this.store.getSession(sessionId);
      if (activates && stopVersion !== (this.goalStopVersions.get(sessionId) ?? 0)) throw Object.assign(new Error("会话已停止，这次待开启的 Goal 已取消。"), { code: "conflict" });
      if (!s || s.archivedAt || s.writer === "archived" || s.writer === "terminal-handoff") throw Object.assign(new Error("会话不可写，这次待开启的 Goal 已取消。"), { code: "read_only" });
      const pending = this.dispatching.get(sessionId);
      if (activates && ((pending && pending !== reservation) || this.purposeBoundaries.has(sessionId))) throw Object.assign(new Error("当前消息还在发送，请等发送完成后再开启 Goal。"), { code: "bad_request" });
      if (activates) this.checkSessionStart(sessionId, "reopen");
      // A read-only inquiry must finish before the person starts autonomous work in this thread.
      if (activates && !preparing && this.inNativeTurn(s) && ["inquiry", "notification"].includes(currentMessagePurpose(this.store, sessionId))) throw Object.assign(new Error("当前询问或通知尚未结束，请等这一轮结束后再开启 Goal。"), { code: "bad_request" });
    });
    check();
    // Reserve the idle session before any native recovery await, just as an ordinary message does. Messages
    // arriving while the Goal is being enabled stay in the existing inbox and keep their original purpose.
    if (activates) this.dispatching.set(sessionId, reservation);
    try {
      const missing = activates ? this.context?.goal?.(sessionId) ?? "" : "";
      if (missing) {
        const session = this.store.getSession(sessionId)!;
        if (session.goal?.status === "active") throw Object.assign(new Error("当前 Goal 尚未收到新的共同需求，请先暂停 Goal，再重新开启。"), { code: "conflict" });
        if (this.inNativeTurn(session)) throw Object.assign(new Error("请等当前回复结束，再核对共同需求并开启 Goal。"), { code: "conflict" });
        preparing = true;
        await this.prepareGoalContext(r, session, missing, input.objective ?? session.goal?.objective ?? "", check);
        preparing = false;
      }
      check();
      return await r.setGoal(sessionId, input, check);
    }
    finally {
      if (this.dispatching.get(sessionId) === reservation) {
        this.dispatching.delete(sessionId);
        finish();
        const session = this.store.getSession(sessionId);
        if (session) this.emit("event", this.store.appendEvent({ type: "session.upserted", session }));
      } else finish();
    }
  }
  clearGoal(sessionId: Id): Promise<SessionGoalState> {
    this.cancelGoalPreparation(sessionId);
    const r = this.forSession(sessionId);
    if (!r.clearGoal) throw Object.assign(new Error("这个 Agent 尚未接入原生 Goal。"), { code: "bad_request" });
    return r.clearGoal(sessionId);
  }
  private cancelGoalPreparation(sessionId: Id): void {
    this.goalStopVersions.set(sessionId, (this.goalStopVersions.get(sessionId) ?? 0) + 1);
    this.goalPreparing.get(sessionId)?.();
  }
  /** A bounded read-only turn supplies business data; only its real transport receipt permits native Goal work. */
  private async prepareGoalContext(runtime: SessionRuntimeApi, session: Session, context: string, objective: string, check: () => void): Promise<void> {
    if (!runtime.resend) throw Object.assign(new Error("当前 Agent 无法先核对共同需求，请先发送一条消息读取完整需求，再开启 Goal。"), { code: "bad_request" });
    const text = `【Goal 启动前核对】请在本轮调用 context_get 读取当前绑定的冻结业务要求，只读核对用户目标。核对结束后 Studio 再开启原生 Goal。\n用户目标：${objective}\n\n${context}`;
    const item = this.store.appendItem({ id: newId("i-goal-context"), sessionId: session.id, type: "user", text, messagePurpose: "inquiry", delivery: "held", createdAt: new Date().toISOString(), raw: { runtime: session.runtime, method: "user/inbox" } });
    let dispatchValid = true;
    const beforeDispatch = () => {
      if (!dispatchValid) throw Object.assign(new Error("Goal 启动前核对已取消，旧输入不能再发送。"), { code: "conflict" });
      check();
    };
    let delivered = false, observedTurn = false, settled = false, finish!: () => void, fail!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    void ready.catch(() => undefined);
    const poll = () => {
      if (settled) return;
      try {
        check();
        const current = this.store.getSession(session.id)!;
        // A stopped/failed previous turn is a valid starting point; only this preparation's lifecycle can fail it.
        if (observedTurn && ["error", "interrupted"].includes(current.status)) throw new Error("共同需求核对已中断，Goal 未开启，请重试。");
        if (this.inNativeTurn(current)) observedTurn = true;
        if (delivered && observedTurn && !this.inNativeTurn(current)) {
          if (!["idle", "completed"].includes(current.status)) throw new Error("共同需求核对仍在等待处理，Goal 未开启，请先处理当前问题。");
          if (this.context?.goal?.(session.id)) throw new Error("共同需求正文尚未读取，Goal 未开启。请在本会话用 context_get 核对绑定版本后重试。");
          settled = true; finish();
        }
      } catch (error) { settled = true; fail(error); }
    };
    const onDelivery = (id: Id, value: string) => { if (id === session.id && value === text) { delivered = true; poll(); } };
    const onEvent = (event: HostEvent) => { if (event.type === "session.upserted" || event.type === "task.upserted") poll(); };
    const cancel = () => { if (!settled) { settled = true; fail(Object.assign(new Error("会话已停止，这次待开启的 Goal 已取消。"), { code: "conflict" })); } };
    this.on("message-delivered", onDelivery);
    this.on("event", onEvent);
    this.goalPreparing.set(session.id, cancel);
    const timer = setTimeout(() => { if (!settled) { settled = true; fail(new Error("共同需求核对未完成或送达未确认，Goal 未开启；请等当前回复结束后重试。")); } }, 90_000);
    timer.unref?.();
    try {
      this.prepareMessagePurpose(session.id, "inquiry");
      this.emit("event", this.store.appendEvent({ type: "item.appended", item }));
      await Promise.race([runtime.resend(session.id, item.id, [], { purpose: "inquiry", skillText: "", beforeDispatch }), ready]);
      await ready;
    } catch (error) {
      const row = this.store.getItem(item.id);
      if (row?.type === "user" && row.delivery) this.emit("event", this.store.appendEvent({ type: "item.updated", item: this.store.replaceItem({ ...row, delivery: "expired", deliveryReason: "Goal 启动前核对已取消；重新开启时核对当前需求。", deliveryEndedAt: new Date().toISOString() }) }));
      if (session.runtime === "dsh" && (error as { code?: string } | null)?.code === "read_only") throw Object.assign(new Error("这个 DSH 会话无法执行只读核对，Goal 未开启。请先通过普通工作消息调用 context_get 读取本版共同需求，再开启 Goal。"), { code: "read_only" });
      throw error;
    } finally {
      dispatchValid = false;
      clearTimeout(timer);
      this.off("message-delivered", onDelivery);
      this.off("event", onEvent);
      if (this.goalPreparing.get(session.id) === cancel) this.goalPreparing.delete(session.id);
    }
  }
  applyChatSettings(settings: ChatSettings): void {
    for (const r of Object.values(this.runtimes)) r.applyChatSettings?.(settings);
    this.fallback?.applyChatSettings?.(settings);
  }
  async refreshMcp(sessionId: Id): Promise<McpApply> {
    const r = this.forSession(sessionId);
    return r.refreshMcp ? r.refreshMcp(sessionId) : "codex-restart";
  }
  async mcpStatus(sessionId: Id): Promise<Array<{ name: string; status: string; error?: string; source?: string }> | null> {
    const r = this.forSession(sessionId);
    return r.mcpStatus ? r.mcpStatus(sessionId) : null;
  }
  async contextUsage(sessionId: Id): Promise<ContextBreakdown | null> {
    const r = this.forSession(sessionId);
    return r.contextUsage ? r.contextUsage(sessionId) : null;
  }
  async reconnectMcp(sessionId: Id, name: string): Promise<boolean> {
    const r = this.forSession(sessionId);
    return r.reconnectMcp ? r.reconnectMcp(sessionId, name) : false;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewItemBody = DistributiveOmit<SessionItemInput, "id" | "sessionId" | "createdAt">;

export interface NewSessionInput extends Pick<Session, "startedBy" | "reportTo"> {
  id?: Id;
  taskId: Id | null;
  topicId: Id | null;
  parentId: Id | null;
  kind: Session["kind"];
  profileId: Id;
  workspaceId: Id;
  cwd?: string;
  title: string;
  runtimeRef: string;
  options?: SessionOptions;
}

/**
 * A runtime's persistence helpers, bound, for the parts it is split into (stage 16): they write through the runtime, so
 * every change is still stored, published and emitted the same way.
 */
export interface RuntimeCore {
  readonly store: Store;
  now(): Date;
  log(line: string): void;
  messageDelivered(sessionId: Id, text: string): void;
  messagePurposeConsumed(sessionId: Id, itemId: Id, running?: boolean): void;
  requireSession(id: Id): Session;
  createSession(input: NewSessionInput): Session;
  updateSession(id: Id, patch: Parameters<Store["updateSession"]>[1]): Session;
  setStatus(id: Id, status: SessionStatus): void;
  appendItem(sessionId: Id, body: NewItemBody, raw?: { method: string; itemId?: string; turnId?: string }): SessionItem;
  updateItem(itemId: Id, fn: (item: SessionItem) => SessionItem): void;
  emitTransient(event: HostEventInput): void;
}

/** How long 停止 waits on the runtime before Studio stops waiting (each runtime's own way; see armStopGrace). */
export const STOP_GRACE_MS = 15_000;

/**
 * Shared persistence helpers (every change is stored, turned into a Host event and emitted), and what every runtime
 * does the same way (2026-11-04, plans/done/message-delivery.md: each had its own copy, a little different): whether a
 * session takes messages, archiving, settling what a cut-off turn left open, and the 停止 fallback.
 */
export abstract class RuntimeBase extends EventEmitter<RuntimeEvents> {
  protected abstract get sessionPolicy(): RuntimePolicy;
  private readonly initialGitProbes = new PendingWork();

  /** Session creation stays asynchronous. The starting revision must reach the Store before it closes. */
  detachObservers(): Promise<void> { return this.initialGitProbes.drain(); }

  private dispatchValidation: ((sessionId: Id, itemId: Id) => boolean) | null = null;
  private executionValidation: ((sessionId: Id, purpose: MessagePurpose, confirmedEarly?: readonly Id[]) => void) | null = null;
  private botContextResolver?: BotContextResolver;
  protected consumed?: (item: SessionItem) => void;
  setDispatchValidation(validate: (sessionId: Id, itemId: Id) => boolean, consumed?: (item: SessionItem) => void): void {
    this.dispatchValidation = validate;
    this.consumed = consumed;
  }
  setExecutionValidation(validate: NonNullable<RuntimeBase["executionValidation"]>): void { this.executionValidation = validate; }
  setBotContextResolver(resolve: BotContextResolver): void { this.botContextResolver = resolve; }

  // A fresh CLI/ACP process may restore a different prompt. Never reuse another process's acknowledgement.
  private readonly liveContext = new WeakMap<object, string>();
  private readonly liveGuidance = new WeakMap<object, string>();
  private pendingContext(session: Session, live: object, value: string) {
    const version = createHash("sha256").update(communicationEpoch(this.store, session)).update(value).digest("hex");
    if (this.liveContext.get(live) === version) return;
    return () => { this.liveContext.set(live, version); };
  }

  /** Deliver work/checklist guidance once per live process, compaction epoch, or setting change. */
  protected liveWorkGuidance(session: Session, live: object, runtime: SessionRuntime, existing?: string | null) {
    const mode = readExecutionPlanMode(this.store);
    const collaboration = subagentGuidance(subagentPolicy(this.store, session), readSubagentLimit(this.store));
    const full = missingWorkGuidance(runtime, mode, undefined, collaboration);
    if (!full) return;
    const version = createHash("sha256").update(communicationEpoch(this.store, session)).update(full).digest("hex");
    if (this.liveGuidance.get(live) === version) return;
    const text = missingWorkGuidance(runtime, mode, existing, collaboration);
    return { text: text || undefined, delivered: () => { this.liveGuidance.set(live, version); } };
  }

  protected async liveBotContext(session: Session, live: object, itemIds: readonly Id[] = [], directText?: string) {
    const parts = await this.botContextResolver?.(session.id, itemIds, directText);
    if (!parts?.length) return;
    const {stable,reference}=splitBotReferences(parts);
    if (!stable.length) return reference ? { text: reference, delivered: () => {} } : undefined;
    const text = formatBotContext(stable);
    const delivered = this.pendingContext(session, live, text);
    if (delivered || reference) return { text:[delivered&&text,reference].filter(Boolean).join("\n\n"), delivered:delivered??(()=>{}) };
  }

  /** Pi and Antigravity persist user prompts. Keep the user text separate from the Host's identity and skill block. */
  protected livePrompt(session: Session, live: object, ids: readonly Id[], text: string, parts?: readonly string[]) {
    const prompt = this.sessionPolicy.botPromptText(this.store, session.id, session.taskId, ids, text);
    const prefix = prompt.slice(0, prompt.length - text.length);
    const {stable,reference}=splitBotReferences(parts??[], prefix);
    const bot = botContextBlock(stable, prefix);
    if ((!prefix && !bot) || (!parts?.length && !this.sessionPolicy.isBotTask(this.store, session.taskId))) return { prompt, bot:reference??bot };
    const delivered = this.pendingContext(session, live, JSON.stringify([prefix, bot]));
    return delivered ? { prompt, bot:[bot,reference].filter(Boolean).join("\n\n")||undefined, delivered } : { prompt: text,bot:reference };
  }

  /** The current Bot data, resolved before dispatch; pass it to botContextBlock with the text actually going out. */
  protected botContextParts(sessionId: Id, itemIds: readonly Id[] = []): Promise<readonly string[] | undefined> {
    return this.botContextResolver?.(sessionId, itemIds) ?? Promise.resolve(undefined);
  }

  protected async pendingBotContext(sessionId: Id, itemIds: readonly Id[] = []): Promise<{ text: string; delivered: () => void } | undefined> {
    const session = this.store.getSession(sessionId);
    const parts = await this.botContextResolver?.(sessionId, itemIds);
    if (!parts || !session) return undefined;
    const key = `bots.deliveredContext:${sessionId}`;
    const compaction = this.store.findItems(sessionId, "compaction", { state: "completed" }, { newest: true, limit: 1 })[0]?.id;
    const delivered = this.store.getKv(key)?.value;
    const launch = this.sessionPolicy.botSessionPrompt(this.store, sessionId);
    const {stable,reference}=splitBotReferences(parts);
    // Codex echoes every input block. Keep per-turn facts inside the same envelope as identity updates
    // so a recovered native echo cannot turn a Host annotation into the person's next instruction.
    const supplement = reference ? { text: [BOT_TURN_CONTEXT_START, reference, BOT_TURN_CONTEXT_END].join("\n\n"), delivered: () => {} } : undefined;
    if (!stable.length) return supplement;
    const text = formatBotContext(stable);
    const version = createHash("sha256").update(communicationEpoch(this.store, session)).update(text).digest("hex");
    if (delivered === version || !delivered && !compaction && launch && stable.every(part=>launch.includes(part))) return supplement;
    return { text:reference ? formatBotContext([...stable,reference]) : text, delivered: () => this.store.setKv(key, version) };
  }
  protected assertExecutionReady(sessionId: Id, purpose: MessagePurpose = "work", confirmedEarly?: readonly Id[]): void { this.executionValidation?.(sessionId, purpose, confirmedEarly); }
  protected assertCurrentMessage(sessionId: Id, itemId: Id, confirmedEarly?: readonly Id[]): void {
    const row = this.store.getItem(itemId);
    // A delayed Codex echo can settle the original reply while a retry is still preparing.
    if (row?.type === "user" && row.asyncAnswer && !row.delivery && row.raw?.itemId)
      throw Object.assign(new Error("原答复已经送达，无需重新发送。"), { code: "conflict" });
    let reason = row?.type === "user" && row.delivery === "expired" ? row.deliveryReason || "这条消息已过期，不能重新发送。" : "";
    if (row?.type !== "user" || row.sessionId !== sessionId) reason = "这条待送消息已不存在或不属于当前会话。";
    if (!reason && this.dispatchValidation) {
      try { if (!this.dispatchValidation(sessionId, itemId)) reason = "这条待送消息已失效或过期，请按当前任务要求重新发送。"; }
      catch (error) { reason = error instanceof Error ? error.message : String(error); }
    }
    if (!reason) {
      this.assertExecutionReady(sessionId, row?.type === "user" ? row.messagePurpose : undefined, confirmedEarly);
      return;
    }
    if (row?.type === "user" && row.sessionId === sessionId && row.delivery !== "expired") this.updateItem(itemId, (current) => current.type === "user" && current.delivery !== "expired" ? { ...current, delivery: "expired", deliveryReason: reason, deliveryEndedAt: new Date().toISOString() } : current);
    throw Object.assign(new Error(reason), { code: "conflict" });
  }
  protected constructor(
    protected readonly store: Store,
    protected readonly runtimeName: SessionRuntime,
    protected readonly now: () => Date = () => new Date(),
    private readonly knownProfiles: readonly ModelProfile[] = [],
  ) {
    super();
  }

  /**
   * The session, when it can take a message: not archived, not handed to a terminal (Claude's 在终端打开), its model
   * channel still there (profileGone says why not), started in its runtime.
   */
  protected writable(id: Id): Session {
    const s = this.requireSession(id);
    if (s.archivedAt || s.writer === "archived") throw Object.assign(new Error("这个会话已归档，不能再发消息"), { code: "read_only" });
    if (s.writer === "terminal-handoff") throw Object.assign(new Error("这个会话交给终端了（在终端打开）：收回到 Studio 后才能在这里发消息"), { code: "read_only" });
    if (!this.knownProfiles.some((p) => p.id === s.profileId)) throw profileGone(s.profileId);
    if (!s.runtimeRef && s.kind === "sub") throw new Error(`session ${id} has no ${this.runtimeName} session yet`);
    return s;
  }

  /** Archives the session with what hangs under it (branches, subagents); each runtime then closes its own. */
  protected archiveTree(sessionId: Id): Session[] {
    const changed = this.store.archiveSubtree(sessionId);
    for (const s of changed) this.publish({ type: "session.upserted", session: s });
    return changed;
  }

  protected unarchiveTree(sessionId: Id): Session[] {
    const changed = this.store.unarchiveSubtree(sessionId);
    for (const s of changed) this.publish({ type: "session.upserted", session: s });
    return changed;
  }

  /**
   * What a turn cut off from outside (a Host restart, the runtime's process gone) left open, closed: the turn
   * (interrupted), streaming text, tools (failed — they may have run part way, so not 「未执行」), background commands,
   * compaction, messages the model never read (unsent: 重新发送), and with `approvals` the ones still pending
   * (resolved-elsewhere: the person did not decline them). Messages held in Studio's inbox stay: they are Studio's to
   * send. Returns whether a running turn was cut off.
   */
  protected settleLeftovers(sessionId: Id, opts: { approvals?: boolean; restart?: boolean } = {}): boolean {
    let cut = false;
    const at = this.now().toISOString();
    for (const item of this.store.listUnfinishedItems(sessionId)) {
      if (item.type === "turn" && item.state === "running") {
        cut = true;
        this.updateItem(item.id, (it) => (it.type === "turn" && it.state === "running" ? { ...it, state: "interrupted", endedAt: at, ...(opts.restart ? { interruptedByRestart: true as const } : {}) } : it));
      } else if (item.type === "agent" && item.streaming) this.updateItem(item.id, (it) => (it.type === "agent" ? { ...it, streaming: false } : it));
      else if (item.type === "reasoning" && item.streaming) this.updateItem(item.id, (it) => (it.type === "reasoning" ? { ...it, streaming: false } : it));
      else if (item.type === "tool" && item.status === "running") this.updateItem(item.id, (it) => (it.type === "tool" ? { ...it, status: "failed" } : it));
      else if (item.type === "background" && item.state === "running") this.updateItem(item.id, (it) => (it.type === "background" ? { ...it, state: "stopped" } : it));
      else if (item.type === "compaction" && item.state === "running") this.updateItem(item.id, (it) => (it.type === "compaction" ? { ...it, state: "failed" } : it));
      else if (item.type === "user" && item.delivery === "waiting") this.updateItem(item.id, (it) => (it.type === "user" ? withDelivery(it, unreadDelivery(it)) : it));
      else if (opts.approvals && item.type === "approval" && item.state === "pending") this.updateItem(item.id, (it) => (it.type === "approval" ? { ...it, state: "resolved-elsewhere" } : it));
    }
    return cut;
  }

  /**
   * 停止's fallback (2026-11-01 for Claude, 2026-11-04 for all): when the runtime has not ended the turn `ms` after
   * 停止 (`stillRunning`), `giveUp` ends it Studio's way (closing a process, or settling the turn here) and the session
   * says so — it is not left 正在工作 until a restart.
   */
  protected armStopGrace(sessionId: Id, ms: number, stillRunning: () => boolean, giveUp: () => void, what: string): void {
    setTimeout(() => {
      if (!this.store.db.isOpen || !stillRunning()) return;
      this.emit("log", `${sessionId}: the ${this.runtimeName} turn did not stop within ${ms} ms; ${what}`);
      giveUp();
    }, ms).unref?.();
  }

  /** The helpers for the runtime's parts; overrides (an appendItem that adds the turn) apply. */
  protected makeCore(): RuntimeCore {
    return {
      store: this.store,
      now: () => this.now(),
      log: (line) => this.emit("log", line),
      messageDelivered: (sessionId, text) => { this.emit("message-delivered", sessionId, text); },
      messagePurposeConsumed: (sessionId, itemId, running) => this.messagePurposeConsumed(sessionId, itemId, running),
      requireSession: (id) => this.requireSession(id),
      createSession: (input) => this.createSession(input),
      updateSession: (id, patch) => this.updateSession(id, patch),
      setStatus: (id, status) => this.setStatus(id, status),
      appendItem: (sessionId, body, raw) => this.appendItem(sessionId, body, raw),
      updateItem: (itemId, fn) => this.updateItem(itemId, fn),
      emitTransient: (event) => this.emitTransient(event),
    };
  }

  protected requireSession(id: Id): Session {
    const s = this.store.getSession(id);
    if (!s) throw new Error(`session ${id} not found`);
    return s;
  }

  protected createSession(input: NewSessionInput, botPrompt?: string): Session {
    const create = () => this.store.createSession({ ...input, runtime: this.runtimeName, status: "idle", writer: "workbench" });
    const s = botPrompt ? this.store.transaction(() => {
      const session = create();
      this.store.setKv(this.sessionPolicy.botSessionPromptKey(session.id), botPrompt);
      this.sessionPolicy.recordInitialPendingSegment(this.store, session);
      return session;
    }) : this.store.transaction(() => {
      const session = create();
      this.sessionPolicy.recordInitialPendingSegment(this.store, session);
      return session;
    });
    this.publish({ type: "session.upserted", session: s });
    void this.initialGitProbes.track(() => this.sessionPolicy.captureSessionGitBase(this.store, s))
      .catch((err: unknown) => this.emit("log", "Git baseline capture failed: " + String(err)));
    return s;
  }

  protected updateSession(id: Id, patch: Parameters<Store["updateSession"]>[1]): Session {
    const s = this.store.updateSession(id, patch.title ? { ...patch, title: withoutRoutingBrief(patch.title) } : patch);
    this.publish({ type: "session.upserted", session: s });
    return s;
  }

  protected setStatus(id: Id, status: SessionStatus): void {
    const s = this.store.getSession(id);
    if (s && s.status !== status) this.updateSession(id, { status });
  }

  protected appendItem(sessionId: Id, body: NewItemBody, raw?: { method: string; itemId?: string; turnId?: string }): SessionItem {
    const purpose = body.type === "turn" && body.state === "running" ? { messagePurpose: startTurnPurpose(this.store, sessionId, body.turnId) } : {};
    const item = this.store.appendItem({
      ...body,
      ...purpose,
      id: body.type === "user" && body.communication ? body.communication.id : newId("i"),
      sessionId,
      createdAt: this.now().toISOString(),
      ...(raw ? { raw: { runtime: this.runtimeName, ...raw } } : {}),
    } as SessionItemInput);
    if (!this.importEvents) observeWrites(this.store, item);
    this.publish({ type: "item.appended", item });
    return item;
  }

  protected updateItem(itemId: Id, fn: (item: SessionItem) => SessionItem): void {
    const current = this.store.getItem(itemId);
    if (!current) return;
    const next = fn(current);
    if (next === current) return;
    const observed = this.importEvents ? next : observeWrites(this.store, next);
    this.publish({ type: "item.updated", item: this.store.replaceItem(observed) });
  }

  protected messagePurposeConsumed(sessionId: Id, itemId: Id, running = true): void {
    const row = this.store.getItem(itemId);
    if (row?.type !== "user" || row.delivery === "expired" || row.sessionId !== sessionId) return;
    const [turn] = this.store.findItems(sessionId, "turn", { state: "running" }, { newest: true, limit: 1 });
    if (row.communication) recordCommunication(this.store, row, turn?.id);
    if (row.queuedRole) this.consumed?.(row);
    const purpose = consumeMessagePurpose(this.store, sessionId, row.messagePurpose ?? "work", running, !!turn && !isBotConversationInput(row));
    if (turn?.type === "turn" && turn.messagePurpose !== purpose) this.publish({ type: "item.updated", item: this.store.replaceItem({ ...turn, messagePurpose: purpose }) });
    const session = this.store.getSession(sessionId);
    if (session && inTurn(session.status)) this.publish({ type: "session.upserted", session });
  }

  private importEvents: HostEvent[] | undefined;

  /** Buffer runtime notifications until the synchronous import commit returns. */
  protected commitImport<T>(commit: () => T): T {
    const events: HostEvent[] = [];
    this.importEvents = events;
    let result: T;
    try { result = commit(); }
    finally { this.importEvents = undefined; }
    for (const event of events) this.emit("event", event);
    return result;
  }

  protected publish(event: HostEventInput): HostEvent {
    const persisted = this.store.appendEvent(event);
    if (this.importEvents) this.importEvents.push(persisted);
    else this.emit("event", persisted);
    return persisted;
  }

  protected emitTransient(event: HostEventInput): void {
    this.emit("event", { ...event, seq: this.store.lastEventSeq() } as HostEvent);
  }
}
