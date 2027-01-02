import { randomUUID } from "node:crypto";
import { HostError } from "../../core/shared.js";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createSdkMcpServer, deleteSession, forkSession, getSessionInfo, query, renameSession, tool, type HookCallbackMatcher, type HookEvent, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { inTurn, parseSlashCommand, type ApprovalDecision, type Attachment, type ChatSettings, type Id, type ModelOption, type ModelProfile, type ProfileChoices, type QuestionReply, type Session, type SessionItem, type SessionOptions, type UserDelivery, type SlashCommandList, type SlashCommandResult, type Workspace, type AccountUsage, type McpApply, type OutsideSessionList, type OutsideSessionPreview, type ContextBreakdown } from "@amo-studio/protocol";
import { readChatSettings } from "../chat-settings.js";
import { CLAUDE_BUILTIN_MODELS, CLAUDE_DEFAULT_PERMISSION, CLAUDE_EFFORTS, claudePermissionMode, claudePermissions } from "../choices.js";
import { listSiteModels } from "../site-models.js";
import type { Store } from "../../store/store.js";
import type { CredentialReader } from "../credentials.js";
import { RuntimeBase, STOP_GRACE_MS, type NewItemBody, type InterruptOptions, type ReplyOnlyInput, type SendMode, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { tracksInboxTurn, withDelivery } from "../items.js";
import { claudeEnv, claudeSettingsEnv, type ClaudeHome, type ClaudeProviderDef } from "./claude-env.js";
import { claudeAutoCompactEnv } from "../compact.js";
import { spawnClaudeProcess } from "../priority.js";
import { localClaudeHome, readClaudeLogin, rememberSessionLogin, sessionClaudeLogin } from "./claude-login.js";
import { keepsProcess } from "./wake.js";
import { shellHelpEnv } from "../agent-env.js";
import { agentNetworkEnv } from "../network.js";
import { agentsMdInstructions, botProjectInstructions } from "./project-instructions.js";
import { AMO_MCP_INSTRUCTIONS, AMO_MCP_NAME, botInstructions } from "../../mcp/instructions.js";
import type { AmoTool } from "../../mcp/tool-contract.js";
import { assertDeliveryTools, DeliveryToolsError, requiredDeliveryTools } from "../delivery-tools.js";
import { setTimeout as delay } from "node:timers/promises";
import { BOT_GROUP_ASK_TOOL, BOT_SUGGEST_TOOL, BOT_TOPIC_PROPOSE_TOOL, BOT_WORK_ITEM_REASSIGN_TOOL, isChatTool, isBotItemTool, isBotPeerTool, PLANE_BOT_FEEDBACK_TOOL } from "../../mcp/names.js";
import { sameProcessPart, sdkServer, type McpLaunch, type McpSource } from "../mcp-launch.js";
import { ClaudeAsks, type NativeReview } from "./asks.js";
import { BLOCKED_COMMANDS, claudeCommands } from "./commands.js";
import type { ClaudeCore } from "./core.js";
import { newLive, type Live, type LiveInput } from "./live.js";
import { appendSystemReminder, ClaudeRoleInput, ROLE_CARD_GUIDANCE } from "./role-input.js";
import { missingWorkGuidance, readExecutionPlanMode } from "../../core/plan-guidance.js";
import { ClaudeMessages } from "./messages.js";
import { askCommandList, askModels, CLI_SETTING_SOURCES, withTimeout } from "./probe.js";
import { ClaudeSubagents } from "./subagents.js";
import { firstLine } from "./tool-use.js";
import { requireClaudeCode } from "./executable.js";
import { handoffKey, hasTranscript, importTranscript, readTranscript } from "./transcripts.js";
import { configuredClaudeDir, withConfigDir } from "./config-dir.js";
import { ClaudeTurns } from "./turns.js";
import { ClaudeUsageTracker } from "./usage-tracker.js";
import { ClaudeAccounts } from "./accounts.js";
import { ClaudeWake } from "./wake-control.js";
import { adoptedKey, isCompactSummary, listOutsideSessions, previewOutsideSession, sameFolder } from "./outside.js";
import { leadReadOnlyHooks, leadReadTools, leadToolAllowed, managedWorkflowTool, studioSearchProblem, LEAD_READ_ONLY_REASON } from "./lead-policy.js";
import { claudeAmoOnly, isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { captureExecution, nonCodexLimit } from "../non-codex-execution.js";
import { currentMessagePurpose, isBotConversationInput, queueMessagePurpose } from "../message-purpose.js";
import { claudeSkillPaths } from "./skill-paths.js";
import { ClaudeGoals } from "./goals.js";
import type { SessionGoalState, SessionGoalUpdate } from "@amo-studio/protocol";

export { claudeCommands, localCommandText } from "./commands.js";
export { askedQuestions, describeToolUse, retryReason } from "./tool-use.js";

// Drives Claude sessions through the Claude Agent SDK. Behaviour follows spikes/RESULTS.md section h:
// - permissionMode is passed as "default" (the CLI otherwise picks "auto", where a classifier approves instead of a
//   person) and switched to the session's mode once running; "auto" only when the person picks 帮我审批 (10-19);
//   canUseTool waits for the person and becomes an approval card (asks.ts);
// - a message sent while a turn runs waits at the CLI: it is folded into the turn after its next tool call, or runs as
//   the next turn (CLI 2.1.304; checked 2026-11-02 against the mock). command_lifecycle says when the model got it
//   (`delivery` on the user item); 立即发送 makes the turn give way to it (sendNow; not `priority: "now"`, see deliver);
// - interrupt() ends the turn with error_during_execution, treated as "interrupted"; the query goes on, and messages
//   still waiting run right after (as the CLI's "esc to interrupt and send");
// - one query can produce several results (a background subagent's notification starts another turn);
// - a subagent has no session of its own in Claude: its messages carry parent_tool_use_id (subagents.ts);
// - forks copy the transcript with forkSession() (no model call).
// - "在终端打开" hands the session to `claude --resume` in a terminal: Studio closes its own process first (one
//   process per session id), stays read-only meanwhile, and on reclaim imports what the terminal added.
// Stage 16 split the runtime: this file keeps the operations and each process's life; the messages (messages.ts),
// the turn's rows (turns.ts), loops and usage limits (wake-control.ts) and the quota (usage-tracker.ts) are parts.

export interface ClaudeRuntimeOptions {
  reviewPlan?: NativeReview;
  teamPlatform?: boolean | (() => boolean);
  store: Store;
  profiles: readonly ModelProfile[];
  providers: Record<string, ClaudeProviderDef>;
  credentials: CredentialReader;
  /** Studio's own CLAUDE_CONFIG_DIR; transcripts live under <claudeHome>/projects. */
  claudeHome: string;
  /** The person's Claude Code config dir, used by sessions started with the local login (default: theirs, ~/.claude). */
  localClaudeHome?: string;
  /** Claude 多账号 (2026-11-03): the subscription's accounts; default: the person's own dir only. */
  accounts?: ClaudeAccounts;
  now?: () => Date;
  /** An idle query (no turn, no background task) is closed after this long; the next message resumes it. */
  idleCloseMs?: number;
  /** 停止 not answered by the CLI this long: Studio closes its process (and, as long again later, gives up on it). */
  stopGraceMs?: number;
  /** Variables the child environment starts from (default: process.env). */
  baseEnv?: NodeJS.ProcessEnv;
  /** The AMO MCP tools, given to every Claude session in-process (no token reaches the CLI). */
  mcpTools?: (sessionId: Id) => AmoTool[];
  /** Current card for a CLI input, together with a receipt bound to the same facts. */
  roleInstructions?: (sessionId: Id) => { text: string; received: () => void };
  amoInstructions?: () => string;
  /** MCP 设置 (2026-11-04): the session's other MCP servers. Without it, only amo (strict with the local login, as before). */
  mcp?: McpSource;
  /** Test hook for fetching remote models from an Anthropic-compatible baseUrl; defaults to site-models.listSiteModels. */
  listSiteModels?: (baseUrl: string, key: string) => Promise<string[]>;
}

/** How long after a process is up its MCP servers' statuses are read (they connect in the background). */
const MCP_STATUS_DELAY_MS = 8_000;

/**
 * Defence in depth: an Agent call may ask for a permission `mode` (bypassPermissions, auto, dontAsk…) for its
 * subagent. The Agent tool itself does not go through canUseTool, so the mode is dropped in a PreToolUse hook.
 * (With the parent in "default" mode, CLI 2.1.296 did not honour such a mode anyway; see spikes/RESULTS.md.)
 */
const STRIP_SUBAGENT_MODE: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
  PreToolUse: [
    {
      matcher: "Agent|Task",
      hooks: [
        async (input) => {
          const toolInput = (input as { tool_input?: Record<string, unknown> }).tool_input;
          if (!toolInput || !("mode" in toolInput)) return {};
          const { mode: _dropped, ...rest } = toolInput;
          return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rest } };
        },
      ],
    },
  ],
};

export abstract class ClaudeRuntime extends RuntimeBase implements SessionRuntimeApi {
  async replyOnly(input: ReplyOnlyInput): Promise<string> {
    const profile = this.profile(input.profileId);
    const home = this.newHome(profile);
    const abortController = new AbortController();
    const abort = () => abortController.abort(input.signal.reason);
    input.signal.throwIfAborted();
    input.signal.addEventListener("abort", abort, { once: true });
    try {
      async function* withImages(): AsyncGenerator<SDKUserMessage> {
        yield { type: "user", message: { role: "user", content: messageContent(input.text, input.images ?? []) }, parent_tool_use_id: null, session_id: "" };
      }
      const run = query({
        prompt: input.images?.length ? withImages() : input.text,
        options: {
          cwd: input.cwd,
          env: agentNetworkEnv(this.store, { ...shellHelpEnv(this.store), ...claudeEnv(profile, this.options.providers, this.options.credentials, home, this.options.baseEnv), ...(home.login === "local" ? claudeSettingsEnv(home.dir) : {}) }),
          pathToClaudeCodeExecutable: requireClaudeCode(),
          spawnClaudeCodeProcess: spawnClaudeProcess(() => {}),
          systemPrompt: input.instructions,
          settingSources: [], settings: { disableAllHooks: true, fastMode: false }, plugins: [],
          tools: [], strictMcpConfig: true, permissionMode: "plan", persistSession: false, maxTurns: 1,
          ...(input.options.model ? { model: input.options.model } : {}),
          ...(input.options.effort ? { effort: input.options.effort as never } : {}),
          canUseTool: async () => ({ behavior: "deny", message: "This run only returns text." }),
          abortController,
        },
      });
      try {
        for await (const message of run) {
          if (message.type === "assistant" && message.message.content.some((part) => part.type === "tool_use")) throw new Error("模型尝试调用工具，本次结果未保存。");
          if (message.type === "result") {
            if (message.subtype === "success" && !message.is_error && message.result.trim()) return message.result;
            break;
          }
        }
      } finally { run.close(); }
      throw new Error("Claude 未返回完整的文本回复。");
    } finally {
      input.signal.removeEventListener("abort", abort);
    }
  }

  private readonly live = new Map<Id, Live>();
  private readonly modelCache = new Map<string, { at: number; models: ModelOption[] }>();
  private readonly askingModels = new Map<string, Promise<ModelOption[]>>();
  /** Queries being closed: a new one for the same session must wait, or the CLI says the session id is in use. */
  private readonly closing = new Map<Id, Promise<void>>();
  /** Serializes deliver() per session while verifyDeliveryTools awaits so concurrent sends cannot both start a turn. */
  private readonly delivering = new Map<Id, Promise<unknown>>();
  /** Skill names per profile, from the CLI's init message (its command list does not tell skills apart). */
  private readonly skillNames = new Map<Id, Set<string>>();
  /** Command lists asked without a session (profile and folder -> list). */
  private readonly draftCommandCache = new Map<string, { at: number; list: SlashCommandList }>();
  /** The `/` command a session was last sent, to name the output of a command that runs without the model. */
  private readonly lastCommand = new Map<Id, string>();

  /** The person's own config dir; `explicit` when they set CLAUDE_CONFIG_DIR (read once: helpers set it for a while). */
  private readonly local: { dir: string; explicit: boolean };
  /** Claude 多账号: the subscription runs on the current one (its dir shares the default dir's records). */
  readonly accounts: ClaudeAccounts;

  private readonly core: ClaudeCore;
  private readonly usageTracker: ClaudeUsageTracker;
  private readonly wake: ClaudeWake;
  private readonly turns: ClaudeTurns;
  private readonly asks: ClaudeAsks;
  private readonly subagents: ClaudeSubagents;
  private readonly messages: ClaudeMessages;
  private readonly goals: ClaudeGoals;

  constructor(private readonly options: ClaudeRuntimeOptions) {
    super(options.store, "claude", options.now, options.profiles);
    const env = options.baseEnv ?? process.env;
    this.local = { dir: options.localClaudeHome ?? localClaudeHome(env), explicit: !!options.localClaudeHome || !!configuredClaudeDir(env)?.trim() };
    this.core = {
      ...this.makeCore(),
      live: this.live,
      closing: this.closing,
      homeOf: (id) => this.homeOf(id),
      cwdOf: (id) => this.cwdOf(id),
      ensureLive: (s) => this.ensureLive(s),
      sendMessage: (id, text) => this.sendMessage(id, text),
      close: (id) => this.close(id),
      clearIdle: (live) => this.clearIdle(live),
    };
    this.goals = new ClaudeGoals(this.core, (id) => this.writable(id), (id, live) => this.scheduleIdle(id, live), async (id, check) => {
      const session = this.writable(id);
      if (!requiredDeliveryTools(this.store, session).length) return;
      await this.closing.get(id);
      // Preparing a frozen requirement uses an inquiry process. It cannot run a writable native Goal.
      check();
      const closing = this.switchToolAccess(id, false);
      if (closing) { await closing; check(); }
      await this.verifyDeliveryTools(id, this.ensureLive(this.writable(id)), "work");
    });
    this.accounts = options.accounts ?? new ClaudeAccounts(this.store, { defaultDir: this.local.dir, defaultExplicit: this.local.explicit, ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}) });
    this.accounts.setGuard({ blocked: () => this.switchBlocked(), beforeSwitch: () => this.beforeAccountSwitch() });
    this.usageTracker = new ClaudeUsageTracker(this.store, { accounts: this.accounts, baseUrl: (p) => (p.provider ? this.options.providers[p.provider]?.baseUrl : undefined) });
    this.wake = new ClaudeWake(this.core, (sessionId) => {
      const profileId = this.store.getSession(sessionId)?.profileId;
      return profileId ? this.usageTracker.usedUpUntil(this.limitKey(profileId), this.now().getTime()) : null;
    });
    this.turns = new ClaudeTurns(this.core, (sessionId, live, by) => this.wake.onTurnStart(sessionId, live, by));
    this.asks = new ClaudeAsks(this.core, this.options.reviewPlan, id => !!this.live.get(id)?.readOnlyTools || this.readOnlyTask(id) || currentMessagePurpose(this.store, id) === "inquiry");
    this.subagents = new ClaudeSubagents(this.core, this.turns);
    this.messages = new ClaudeMessages(this.core, {
      turns: this.turns,
      subagents: this.subagents,
      wake: this.wake,
      recordRateLimit: (sessionId, info) => {
        const profileId = this.store.getSession(sessionId)?.profileId;
        if (profileId) this.usageTracker.record(this.limitKey(profileId), info);
      },
      noteSkills: (sessionId, skills) => {
        const profileId = this.store.getSession(sessionId)?.profileId;
        if (profileId) this.skillNames.set(profileId, new Set(skills));
      },
      lastCommand: (sessionId) => this.lastCommand.get(sessionId),
      scheduleIdle: (sessionId, live) => this.scheduleIdle(sessionId, live),
      noteMcp: (sessionId, live) => {
        if (!this.options.mcp?.noteStatus) return;
        setTimeout(() => {
          if (this.live.get(sessionId) !== live) return;
          void this.mcpStatus(sessionId)
            .then((list) => list && this.options.mcp?.noteStatus?.(sessionId, list))
            .catch(() => undefined);
        }, MCP_STATUS_DELAY_MS).unref?.();
      },
    });
    this.recoverAfterRestart();
  }

  // ---- operations -------------------------------------------------------------------------------------------------

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    const profile = this.profile(input.profileId);
    if (input.resumeFrom) return this.resumeOutside(input, profile, input.resumeFrom);
    // Fail early (missing provider, key or login) rather than on the first message.
    const home = this.newHome(profile);
    claudeEnv(profile, this.options.providers, this.options.credentials, home, this.options.baseEnv);
    input.beforeStart?.();
    // Studio picks the Claude session id up front (SDK option `sessionId`), so the session is addressable at once.
    const session = this.createSession({
      id: input.leadSessionId ?? input.chatSessionId,
      ...input.managedPeer,
      taskId: input.taskId,
      topicId: input.topicId,
      parentId: null,
      kind: "main",
      profileId: profile.id,
      workspaceId: input.workspace.id,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      title: input.title ?? "",
      runtimeRef: randomUUID(),
      options: this.sessionPolicy.newChatOptions(this.store, input.taskId, profile.id, "claude", input.options),
    }, [input.developerInstructions, input.supplementalInstructions].filter(Boolean).join("\n\n") || undefined);
    rememberSessionLogin(this.store, session.id, home.login);
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}), beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly });
    return this.store.getSession(session.id)!;
  }

  /**
   * 接续已有会话 (2026-11-05, plans/done/resume-cli-sessions.md): Claude sessions started outside Studio (a terminal, the
   * Claude desktop app), read where the local login's sessions are. Only the subscription on the local login sees them.
   */
  async outsideSessions(): Promise<OutsideSessionList> {
    const home = this.outsideHome();
    if (!home) return { sessions: [], unavailable: "Claude 订阅没有用本机 Claude Code 的登录，看不到终端和 Claude desktop app 里的会话" };
    return { sessions: await listOutsideSessions(home, this.store, this.store.listWorkspaces()) };
  }

  async outsidePreview(ref: string): Promise<OutsideSessionPreview | null> {
    const home = this.outsideHome();
    return home ? previewOutsideSession(home, ref) : null;
  }

  /** The config dir outside sessions are in: the current account's (every account links the default dir's `projects`). */
  private outsideHome(): ClaudeHome | null {
    const profile = this.options.profiles.find((p) => p.runtime === "claude" && this.isSubscription(p));
    return profile && this.newHome(profile).login === "local" ? this.accountHome() : null;
  }

  /** Whether a new session of this profile can go on from that outside session; throws why not (before a task is made). */
  async checkResume(profileId: Id, ref: string): Promise<void> {
    await this.outsideSource(profileId, ref);
  }

  private async outsideSource(profileId: Id, ref: string) {
    const home = this.isSubscription(this.profile(profileId)) ? this.outsideHome() : null;
    if (!home) throw Object.assign(new Error("接续已有会话只能用 Claude 订阅（本机 Claude Code 的登录）"), { code: "bad_request" });
    this.assertOutsideAvailable(ref);
    const info = await withConfigDir(home, () => getSessionInfo(ref));
    if (!info) throw Object.assign(new Error("找不到这个会话的对话记录（可能已被删除）"), { code: "not_found" });
    this.assertOutsideAvailable(info.sessionId);
    return { home, info };
  }

  private assertOutsideAvailable(ref: string): void {
    if (this.store.getKv(adoptedKey(ref)) || this.store.findSessionByRuntimeRef("claude", ref)) throw Object.assign(new Error("这个会话已经在 Studio 里了"), { code: "conflict" });
  }

  /**
   * A new session that goes on from an outside one: always from a copy (forkSession, no model call), so the original is
   * left as it is — it may still be open in the desktop app, and two writers on one transcript would break it. The copy
   * sits beside the original (its folder is the original's); the CLI finds it by id from the project folder Studio runs
   * it in (checked 2026-11-05). The conversation since its last compaction is imported, as the model will see it.
   */
  private async resumeOutside(input: Parameters<SessionRuntimeApi["startSession"]>[0], profile: ModelProfile, ref: string): Promise<Session> {
    const { home, info } = await this.outsideSource(profile.id, ref);
    const original = (info.customTitle || info.summary || info.firstPrompt || "").trim().slice(0, 100);
    const title = (input.title?.trim() || original || "接续的会话").slice(0, 100);
    input.beforeStart?.();
    const forked = await withConfigDir(home, () => {
      this.assertOutsideAvailable(info.sessionId);
      return forkSession(info.sessionId, { title });
    });
    let session: Session;
    try {
      const messages = await readTranscript(forked.sessionId, undefined, home);
      if (!messages) throw new Error("找不到接续副本的对话记录，请重试。");
      const compacted = messages.some(isCompactSummary);
      const where = info.cwd && !sameFolder(info.cwd, input.workspace.path) ? `原来在 ${info.cwd} 里工作，接过来后在项目目录 ${input.workspace.path} 里继续。` : "";
      const parts = [
        `接续自 Studio 之外的会话「${original || ref}」（${ref.slice(0, 8)}）。原会话没有改动，这里是它的一份副本。`,
        where,
        compacted ? "原会话压缩过上下文：下面只有最后一次压缩之后的对话，模型那边也只记得压缩摘要和之后的内容。" : "",
      ];
      input.beforeStart?.();
      const write = (taskId: Id | null) => {
        this.assertOutsideAvailable(info.sessionId);
        const imported = this.createSession({
          taskId,
          topicId: input.topicId,
          parentId: null,
          kind: "main",
          profileId: profile.id,
          workspaceId: input.workspace.id,
          title,
          runtimeRef: forked.sessionId,
          options: this.sessionPolicy.newChatOptions(this.store, taskId, profile.id, "claude", input.options),
        });
        rememberSessionLogin(this.store, imported.id, home.login);
        this.store.setKv(adoptedKey(info.sessionId), imported.id);
        this.appendItem(imported.id, { type: "notice", level: "info", message: parts.filter(Boolean).join("") });
        importTranscript(this.core, imported.id, input.workspace.path, messages.filter((m) => !isCompactSummary(m)));
        return imported;
      };
      session = this.commitImport(() => input.commitResume
        ? input.commitResume(write)
        : this.store.transaction(() => write(input.taskId)));
    } catch (error) {
      // Only delete the new UUID returned by this fork, if no Studio session committed it.
      if (forked.sessionId !== info.sessionId && !this.store.findSessionByRuntimeRef("claude", forked.sessionId)) {
        try { await withConfigDir(home, () => deleteSession(forked.sessionId)); }
        catch (cleanupError) { this.emit("log", `could not remove failed Claude import copy ${forked.sessionId}: ${String(cleanupError)}`); }
      }
      throw error;
    }
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}), beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly });
    return this.store.getSession(session.id)!;
  }

  /** Images go as base64 image blocks before the text (the CLI keeps them in the transcript). */
  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    const slash = parseSlashCommand(text);
    const blocked = slash ? BLOCKED_COMMANDS[slash.name.toLowerCase()] : undefined;
    if (blocked) throw Object.assign(new Error(blocked), { code: "bad_request" });
    if (slash) this.lastCommand.set(sessionId, slash.name);
    // Read the images first: a missing file fails the send before anything is shown or queued.
    const content = messageContent(text, images);
    if (!session.title) this.updateSession(sessionId, { title: (text || "图片").slice(0, 60) });
    return this.deliver(session, content, options, (mode, delivery) => {
      const shown = images.map((a) => ({ id: a.id, path: a.path }));
      return this.appendItem(sessionId, { type: "user", text, ...(options.fromPerson ? { fromPerson: true } : {}), ...(options.desktopInput ? {desktopInput:true as const} : {}), ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.communication ? { communication: options.communication } : {}), ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}), ...(shown.length ? { images: shown } : {}), ...(delivery ? { delivery } : {}) }, { method: mode === "queue" ? "user/queued" : "user" }).id;
    });
  }

  /**
   * One message into the session's process: a turn starts, or it waits at the CLI while one runs (its item `waiting`
   * until command_lifecycle says the model got it — only when the CLI reports msg_lifecycle_v1, else it would never
   * clear). `item` makes the message's row (or brings one back, for 重新发送) and returns its id.
   */
  private deliver(session: Session, content: SDKUserMessage["message"]["content"], options: SendOptions, item: (mode: SendMode, delivery: UserDelivery | undefined) => Id, again?: Id): Promise<{ mode: SendMode }> {
    const sessionId = session.id;
    const prev = this.delivering.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.deliverSerialized(sessionId, content, options, item, again));
    this.delivering.set(sessionId, run);
    void run.finally(() => { if (this.delivering.get(sessionId) === run) this.delivering.delete(sessionId); }).catch(() => undefined);
    return run;
  }

  private async deliverSerialized(sessionId: Id, content: SDKUserMessage["message"]["content"], options: SendOptions, item: (mode: SendMode, delivery: UserDelivery | undefined) => Id, again?: Id): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    if (session.goal?.status === "active" && (options.purpose === "inquiry" || options.purpose === "notification")) throw Object.assign(new Error("Goal 正在持续执行，请先暂停续跑，再发起只读询问或通知。"), { code: "bad_request" });
    await this.closing.get(sessionId);
    this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
    options.beforeDispatch?.();
    if (again) this.assertCurrentMessage(sessionId, again, options.confirmedEarly);
    const inquiry = options.purpose === "inquiry";
    const closing = this.switchToolAccess(sessionId, inquiry);
    if (closing) await closing;
    const live = this.ensureLive(this.writable(sessionId), options.fromPerson && !again ? options.restartClaudeRef : undefined, inquiry);
    await this.verifyDeliveryTools(sessionId, live, options.purpose);
    const text = typeof content === "string" ? content : content.find((block) => block.type === "text")?.text;
    // A resumed process must see the live Bot once. CLI commands (including /compact) retain their original input.
    // Direct composer sends get their row only after the process checks below. Never guess from the chat tail.
    const directText = !again && options.fromPerson && !options.communication && !options.responsibilityFollowUp && !options.asyncAnswer
      ? options.skillText ?? text : undefined;
    const bot = text && parseSlashCommand(text) ? undefined : await this.liveBotContext(session, live, again ? [again] : [], directText);
    this.writable(sessionId);
    if (this.live.get(sessionId) !== live || live.finished) {
      const required = requiredDeliveryTools(this.store, this.requireSession(sessionId), options.purpose);
      if (required.length) throw new DeliveryToolsError(required, [], "Claude 会话进程在工具检查期间已关闭");
      throw Object.assign(new Error("Claude 会话进程已关闭，请重试。"), { code: "conflict" });
    }
    this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
    if (again) this.assertCurrentMessage(sessionId, again, options.confirmedEarly);
    options.beforeDispatch?.();
    this.checkLiveAccess(sessionId, live, inquiry);
    const mode: SendMode = live.running ? "queue" : "start";
    if (!live.running) {
      queueMessagePurpose(this.store, sessionId, options.purpose ?? "work", false, !!again && isBotConversationInput(this.store.getItem(again)));
      // 2026-12-28: Re-apply effective permission mode on every new Claude turn so existing writable sessions tighten immediately when a project/task switches to read-only or an inquiry begins.
      if (!live.readOnlyWorkflow && live.q) {
        const latest = this.requireSession(sessionId);
        const targetMode = live.readOnlyTools ? "plan" : claudePermissionMode(latest.options.permission);
        live.ready = live.ready.then(() => live.q?.setPermissionMode(targetMode).catch((err: unknown) => {
          this.emit("log", `could not re-apply Claude permission mode ${targetMode} in ${sessionId}: ${String(err)}`);
          if (live.readOnlyTools) throw new HostError("read_only", "Claude 未确认只读模式，已停止发送。请重试。");
        })).then(() => undefined);
      }
      this.turns.started(sessionId, live, "person");
    }
    const delivery = mode === "queue" && live.capabilities.has("msg_lifecycle_v1") ? "waiting" : undefined;
    const itemId = item(mode, "held");
    const uuid = randomUUID();
    live.undelivered.set(uuid, itemId);
    this.clearIdle(live);
    // Goes in once the permission mode is in force, without waiting for it here: a new session's process takes a few
    // seconds to come up, and the caller (开始, 新会话) is not held for it (2026-10-23). Sends queue up in order on it.
    void live.ready.then(() => {
      this.assertCurrentMessage(sessionId, itemId, options.confirmedEarly);
      options.beforeDispatch?.();
      this.checkLiveAccess(sessionId, live, inquiry);
      const loadRole = this.options.roleInstructions;
      const outbound = live.roleInput && loadRole
        ? live.roleInput.attach(content, uuid, mode === "start" && !live.capabilities.has("msg_lifecycle_v1"), () => {
            const card = loadRole(sessionId);
            return {
              ...card,
              valid: () => {
                const row = this.store.getItem(itemId);
                return row?.type === "user" && (row.delivery === undefined || row.delivery === "waiting");
              },
            };
          })
        : content;
      this.updateItem(itemId, (row) => {
        if (row.type !== "user") return row;
        const sent = withDelivery(row, delivery);
        return mode === "start" && live.turn && tracksInboxTurn(itemId)
          ? { ...sent, raw: { runtime: "claude", method: row.raw?.method ?? "user/inbox", itemId: uuid, turnId: live.turn.id } } : sent;
      });
      if (bot && live.capabilities.has("msg_lifecycle_v1")) (live.contextReceipts ??= new Map()).set(uuid, bot.delivered);
      if (mode === "start" && live.turn) {
        const current = this.requireSession(sessionId);
        const turn = live.turn;
        const native = live.readOnlyWorkflow ? "default" : live.readOnlyTools ? "plan" : claudePermissionMode(current.options.permission);
        const read = !!live.readOnlyTools;
        // An ordinary interactive plan can be exited. Only a fixed read catalog proves read-only execution.
        const record = read || native === "default" || native === "bypassPermissions" ? captureExecution(this.store, current, this.profile(current.profileId), turn.itemId, {
          mode: read ? "read-only" : native === "default" ? "standard" : "full", sandbox: read ? "claude-read-tools" : "claude-native", approval: native, purpose: options.purpose,
        }, { model: current.options.model, effort: current.options.effort }, this.updateItem.bind(this)) : undefined;
        live.acknowledge = (ref, reported, tools) => {
          if (turn !== live.turn || ref !== current.runtimeRef) return;
          const writes = tools.some(name => ["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "Agent", "ExitPlanMode"].includes(name));
          record?.(reported === native && (read ? tools.includes("Read") && !writes : writes));
        };
      }
      live.push({ content: bot ? appendSystemReminder(outbound, bot.text) : outbound, uuid });
      // Older CLIs have no consumed-message acknowledgement: report transport delivery only after the process is ready.
      if (!live.capabilities.has("msg_lifecycle_v1")) {
        if (mode === "start") bot?.delivered();
        const row = this.store.getItem(itemId);
        if (mode === "start") this.messagePurposeConsumed(sessionId, itemId);
        if (row?.type === "user") this.emit("message-delivered", sessionId, row.text);
      }
    }).catch((error: unknown) => {
      live.contextReceipts?.delete(uuid);
      live.undelivered.delete(uuid);
      const row = this.store.getItem(itemId);
      if (row?.type !== "user" || row.delivery !== "expired") {
        this.updateItem(itemId, (current) => current.type === "user" ? { ...withDelivery(current, "unsent"), deliveryReason: error instanceof Error ? error.message : String(error) } : current);
        this.emit("log", `Claude message dispatch failed for ${sessionId}: ${String(error)}`);
      }
      if (mode === "start" && !live.undelivered.size) {
        this.turns.end(live, "interrupted");
        live.running = false;
        this.setStatus(sessionId, "idle");
        if (live.readOnlyTools && this.live.get(sessionId) === live) void this.close(sessionId);
      }
    });
    // 立即发送 from the composer (Ctrl+Enter, 2026-11-02): the running turn gives way to it, as the button under a
    // waiting message does. 2026-11-03 (问题 #16, "it seems to hang a long time"): it went as a `priority: "now"` message,
    // which CLI 2.1.304 only lets through at once while a shell command is in its first second or two — after that the
    // turn waited for the command to finish (33–40 s for a 41 s sleep against the mock; the Send now request and 停止
    // took 0.03–0.1 s at any point, the command ended). So the message goes as any other and is sent now once at the CLI.
    if (options.now === true && mode === "queue") {
      void this.sendNow(sessionId, itemId).catch((err: unknown) => this.emit("log", `send now after Ctrl+Enter failed for ${sessionId}: ${String(err)}`));
    }
    return { mode };
  }

  /**
   * 立即发送 on a waiting message (2026-11-02): the CLI's own Send now (the interrupt request with `send_now`, internal
   * to the SDK; CLI 2.1.304 advertises interrupt_send_now_v1) — the turn gives way and the message runs at once, nothing
   * queued is cancelled. A CLI without it (or an SDK without `request`) gets a plain interrupt, which does the same here:
   * the waiting messages run right after. Not 停止: approvals are left to the turn's end, and there is no 15 s close.
   */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    this.writable(sessionId);
    const live = this.live.get(sessionId);
    const uuid = live ? [...live.undelivered].find(([, id]) => id === itemId)?.[0] : undefined;
    if (!live || !uuid || !live.running) return;
    // Pressed right after sending: the CLI may still be taking the message in (it would find nothing waiting).
    if (!live.atCli.has(uuid)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        live.onAtCli.set(uuid, () => (clearTimeout(timer), resolve()));
      });
      live.onAtCli.delete(uuid);
      if (!live.undelivered.has(uuid) || !live.running || live.finished) return;
    }
    this.assertCurrentMessage(sessionId, itemId);
    live.givingWay = true;
    const request = (live.q as unknown as { request?: (r: Record<string, unknown>) => Promise<{ response?: { send_now?: unknown } } | undefined> }).request;
    try {
      if (live.capabilities.has("interrupt_send_now_v1") && typeof request === "function") {
        const answer = await request.call(live.q, { subtype: "interrupt", send_now: true, message_uuid: uuid });
        // "stopped": the turn ends (its result comes after this answer). Anything else (nothing waiting, or the CLI
        // moved what the turn waited on to the background and the turn takes the message in) ends no turn.
        if (answer?.response?.send_now !== "stopped") live.givingWay = false;
        this.emit("log", `${sessionId}: send now -> ${String(answer?.response?.send_now)}`);
      } else {
        await live.q.interrupt();
      }
    } catch (err) {
      live.givingWay = false;
      this.emit("log", `send now failed for ${sessionId}: ${String(err)}`);
      throw Object.assign(new Error(`没能立即发送：${firstLine(err)}`), { code: "conflict" });
    }
  }

  /**
   * 重新发送 (2026-11-02): a message its process never read goes again, as the same row (no second copy of it). Also
   * how Studio's inbox sends a held one (2026-11-04).
   */
  async resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId) throw Object.assign(new Error(`message ${itemId} not found`), { code: "not_found" });
    if (item.delivery !== "unsent" && item.delivery !== "held") return { mode: this.live.get(sessionId)?.running ? "queue" : "start" };
    const content = messageContent(item.text, images);
    return this.deliver(session, content, { ...options, purpose: item.messagePurpose === "inquiry" ? "inquiry" : options.purpose ?? item.messagePurpose }, (_mode, delivery) => {
      this.assertCurrentMessage(sessionId, itemId);
      this.updateItem(itemId, (it) => (it.type === "user" ? withDelivery(it, delivery) : it));
      return itemId;
    }, itemId);
  }

  /**
   * 停止. 2026-11-01 (the user: a session hung after moving its project's Claude memory folder; 停止 left it 正在工作
   * until the computer was restarted): the CLI is asked to stop, and Studio does not wait on it for long — a process
   * that has not ended the turn after stopGraceMs is closed, and one that does not even go then is let go.
   */
  async interrupt(sessionId: Id, options: InterruptOptions = {}): Promise<void> {
    if (options.beforeHandoff) {
      const current = this.live.get(sessionId);
      if (!options.expectedTurnId || !current?.running || current.finished || current.turn?.id !== options.expectedTurnId)
        throw new HostError("conflict", "Claude 无法确认待交接的运行回合，未请求中断。");
      options.beforeHandoff();
      current.interrupted = true;
      try { await current.q.interrupt(); }
      catch (error) {
        if (current.turn?.id === options.expectedTurnId) current.interrupted = false;
        throw error;
      }
      return;
    }
    if (options.expectedTurnId && this.live.get(sessionId)?.turn?.id !== options.expectedTurnId) return;
    if (!options.expectedTurnId) this.goals.invalidate(sessionId);
    let goalError: unknown;
    if (!options.expectedTurnId && this.goals.activeOrPending(sessionId)) {
      try { await this.goals.pause(sessionId); } catch (error) { goalError = error; }
    }
    const live = this.live.get(sessionId);
    if (!live?.running || (options.expectedTurnId && live.turn?.id !== options.expectedTurnId)) { if (goalError) throw goalError; return; }
    live.interrupted = true;
    this.asks.declineAll(live);
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    // The timer belongs to the turn that was stopped: a message sent right after the stop starts another in this process.
    const turnId = live.turn?.id;
    const stillRunning = () => this.live.get(sessionId) === live && live.running && !live.finished && live.turn?.id === turnId;
    this.armStopGrace(sessionId, grace, stillRunning, () => {
      this.appendItem(sessionId, { type: "notice", level: "warning", message: `点了停止 ${Math.round(grace / 1000)} 秒后 Claude 还没停下（它可能卡在某个命令或文件操作上），Studio 关掉了它的进程。发一条消息即可接着对话。` });
      void this.close(sessionId);
      // The process did not go either: its end is handled here, so the session is not left 正在工作.
      this.armStopGrace(sessionId, grace, () => !live.finished, () => {
        this.finish(sessionId, live, null);
        // The next message starts a new process rather than waiting on this one (nor does the Host's shutdown).
        this.closing.delete(sessionId);
      }, "the CLI process did not exit after close; leaving it");
    }, "closing its process");
    await Promise.race([live.q.interrupt().catch((err: unknown) => this.emit("log", `interrupt failed for ${sessionId}: ${String(err)}`)), new Promise((r) => setTimeout(r, grace).unref?.())]);
    if (goalError) throw new Error(`当前回复已请求停止，但原生 Goal 清除未能确认：${String(goalError)}`);
  }

  getGoal(sessionId: Id): Promise<SessionGoalState> { return this.goals.get(sessionId); }
  setGoal(sessionId: Id, input: SessionGoalUpdate, beforeDispatch?: () => void): Promise<SessionGoalState> {
    return this.goals.set(sessionId, input, () => {
      beforeDispatch?.();
      const live = this.live.get(sessionId);
      if (live && input.status !== "paused") this.checkLiveAccess(sessionId, live);
    });
  }
  clearGoal(sessionId: Id): Promise<SessionGoalState> { return this.goals.clear(sessionId); }

  /** Copies the transcript into a new Claude session (no model call); the branch continues from there. */
  async fork(sessionId: Id, profileId?: Id): Promise<Session> {
    const parent = this.requireSession(sessionId);
    if (parent.kind === "sub") throw Object.assign(new Error("Claude 的子 agent 没有独立的对话，不能分支"), { code: "read_only" });
    const profile = this.profile(profileId ?? parent.profileId);
    const workspace = this.store.getWorkspace(parent.workspaceId);
    if (!workspace || !parent.runtimeRef) throw new Error(`session ${sessionId} cannot be forked`);
    const home = this.homeOf(parent.id);
    if (!hasTranscript(parent.runtimeRef, home)) throw Object.assign(new Error("这个会话还没有对话内容，不能分支"), { code: "conflict" });
    // The copy stays in the parent's config dir, so the branch runs the way the parent did.
    if (home.login === "local" && !this.isSubscription(profile)) throw Object.assign(new Error("这个会话用本机 Claude Code 的登录，分支只能继续用 Claude 订阅"), { code: "bad_request" });
    const title = `${parent.title || "会话"} · 分支`;
    const forked = await withConfigDir(home, () => forkSession(parent.runtimeRef!, { dir: parent.cwd ?? workspace.path, title }));
    const child = this.createSession({
      taskId: parent.taskId,
      topicId: parent.topicId,
      parentId: parent.id,
      kind: "fork",
      profileId: profile.id,
      workspaceId: parent.workspaceId,
      ...(parent.cwd ? { cwd: parent.cwd } : {}),
      title,
      runtimeRef: forked.sessionId,
      options: parent.options,
    }, this.sessionPolicy.botSessionPrompt(this.store, parent.id));
    rememberSessionLogin(this.store, child.id, home.login);
    return child;
  }

  /** The Claude subscription's quota (see ClaudeUsageTracker); none for other profiles. */
  /**
   * Finished subagents whose usage turn has no speed (before 2026-10-27 none had, and their output was counted far too
   * low): their tokens and speed from Claude Code's transcripts, one session at a time, `gapMs` apart. No model is called.
   */
  async backfillSubagentStats(gapMs = 100, stopping?: () => boolean): Promise<number> {
    let filled = 0;
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "claude" || s.kind !== "sub" || s.status === "running") continue;
      const turn = this.store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0];
      if (turn?.type !== "turn" || turn.decode) continue;
      await new Promise((r) => setTimeout(r, gapMs));
      if (stopping?.()) break;
      try {
        if (this.subagents.fillFromLog(s)) filled++;
      } catch (err) {
        this.emit("log", `claude subagent stats backfill failed for ${s.id}: ${String(err)}`);
      }
    }
    return filled;
  }

  /** One entry per account (current first) once there are several (Claude 多账号, 2026-11-03). */
  async usage(profileId: Id, refresh = false): Promise<AccountUsage | AccountUsage[] | null> {
    const profile = this.profile(profileId);
    if (!this.isSubscription(profile)) return null;
    return this.usageTracker.usage(profile, refresh);
  }

  /** 远程额度 (2026-11-06): what usage() last read, without asking the account. */
  cachedUsage(profileId: Id): AccountUsage | AccountUsage[] | null {
    const profile = this.options.profiles.find((p) => p.id === profileId);
    if (!profile || !this.isSubscription(profile)) return null;
    return this.usageTracker.cached(profile);
  }

  /** The session's title in its transcript (what `claude --resume` lists); a session without a transcript yet keeps it here only. */
  async rename(sessionId: Id, title: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    const home = this.homeOf(sessionId);
    if (session.runtimeRef && hasTranscript(session.runtimeRef, home)) {
      const dir = this.store.getWorkspace(session.workspaceId)?.path;
      try {
        await withConfigDir(home, () => renameSession(session.runtimeRef!, title, dir ? { dir } : {}));
      } catch (err) {
        this.emit("log", `could not rename the Claude session of ${sessionId}: ${String(err)}`);
      }
    }
    return this.updateSession(sessionId, { title });
  }

  /** Switches model, effort or permissions; a running Claude Code process takes them at once. */
  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    const current = this.requireSession(sessionId);
    options = this.sessionPolicy.updatedChatOptions(this.store, current, options);
    const reload = (current.options.executionMode === "read-only") !== (options.executionMode === "read-only");
    const session = this.updateSession(sessionId, { options });
    // The tool list and MCP configuration are fixed when Claude starts. Change them
    // through a fresh process for the same conversation, never just a plan-mode toggle.
    if (reload) { await this.close(sessionId); return session; }
    const live = this.live.get(sessionId);
    if (live) {
      try {
        await live.q.setModel(options.model ?? this.profile(session.profileId).model ?? undefined);
        await live.q.setPermissionMode(live.readOnlyWorkflow ? "default" : live.readOnlyTools || this.readOnlyTask(sessionId) ? "plan" : claudePermissionMode(options.permission));
        await live.q.applyFlagSettings({ effortLevel: (options.effort as never) ?? null, fastMode: (options.fast as never) ?? null });
      } catch (err) {
        this.emit("log", `could not switch options of ${sessionId}: ${String(err)}`);
      }
    }
    return session;
  }

  /** Models: the provider's own list (GLM / custom Anthropic relays, or remote models pulled from baseUrl), or Claude Code's list for the account. */
  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    const profile = this.profile(profileId);
    const provider = profile.provider ? this.options.providers[profile.provider] : undefined;
    const permissions = claudePermissions(provider?.baseUrl);
    const base = { profileId, permissions, defaultPermission: CLAUDE_DEFAULT_PERMISSION };
    if (provider?.baseUrl) {
      if (refresh) {
        const key = profile.credentialId ? this.options.credentials.read(profile.credentialId) : null;
        if (!key) throw Object.assign(new Error("这个渠道还没有保存 API Key，无法拉取远端模型"), { code: "bad_request" });
        const url = provider.baseUrl;
        const fetched = await (this.options.listSiteModels ?? listSiteModels)(url, key);
        if (!profile.provider || this.options.providers[profile.provider]?.baseUrl !== url || !profile.credentialId || this.options.credentials.read(profile.credentialId) !== key) {
          throw Object.assign(new Error("渠道配置已更改，请重新拉取模型"), { code: "bad_request" });
        }
        if (!fetched.length) throw Object.assign(new Error("远端没有返回可用模型"), { code: "bad_request" });
        this.store.setKv(`claude:remote-models:${profileId}`, JSON.stringify(fetched));
      }
      const remote = this.readRemoteModels(profileId);
      if (remote.length) {
        const known = new Map((provider.models ?? []).map((m) => [m.id, m]));
        const ids = profile.model && !remote.includes(profile.model) ? [profile.model, ...remote] : remote;
        const defaultId = profile.model && ids.includes(profile.model) ? profile.model : ids[0];
        const models: ModelOption[] = ids.map((id) => {
          const baseModel = known.get(id);
          return {
            id,
            label: baseModel?.label ?? id,
            ...(baseModel?.description ? { description: baseModel.description } : {}),
            efforts: baseModel?.efforts ?? CLAUDE_EFFORTS,
            ...(id === defaultId ? { isDefault: true } : {}),
          };
        });
        return { ...base, models, source: "cli" };
      }
    }
    if (provider?.models) return { ...base, models: provider.models.map((m) => ({ ...m, ...(m.id === profile.model ? { isDefault: true } : {}) })), source: "builtin" };
    const cacheKey = `${profileId}|${this.newHome(profile).login}|${this.isSubscription(profile) ? this.accounts.currentId() : ""}`;
    if (refresh) {
      try {
        return { ...base, models: await this.askModelsFor(profile, cacheKey), source: "cli" };
      } catch (err) {
        const detail = firstLine(err);
        this.emit("log", `could not ask Claude Code for its models (${profileId}): ${detail}`);
        throw Object.assign(new Error(`拉取 Claude 远端模型失败：${detail}`), { code: "runtime_error" });
      }
    }
    const cached = this.modelCache.get(cacheKey);
    // An older list is answered at once and asked again behind it: asking starts a CLI, seconds that 开始 and 新会话
    // waited for (2026-10-23).
    if (cached) {
      if (Date.now() - cached.at >= 10 * 60_000) this.askModelsFor(profile, cacheKey).catch((err: unknown) => this.emit("log", `could not ask Claude Code for its models (${profileId}): ${firstLine(err)}`));
      return { ...base, models: cached.models, source: "cli" };
    }
    try {
      return { ...base, models: await this.askModelsFor(profile, cacheKey), source: "cli" };
    } catch (err) {
      this.emit("log", `could not ask Claude Code for its models (${profileId}): ${firstLine(err)}`);
      return { ...base, models: CLAUDE_BUILTIN_MODELS, source: "builtin" };
    }
  }

  private readRemoteModels(profileId: Id): string[] {
    const raw = this.store.getKv(`claude:remote-models:${profileId}`)?.value;
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && !!x && !/\s/.test(x)) : [];
    } catch {
      return [];
    }
  }

  /** Asks the CLI for the profile's models into the cache; one ask at a time per profile and login. */
  private async askModelsFor(profile: ModelProfile, cacheKey: string): Promise<ModelOption[]> {
    let asking = this.askingModels.get(cacheKey);
    if (!asking) {
      const env = claudeEnv(profile, this.options.providers, this.options.credentials, this.newHome(profile), this.options.baseEnv);
      asking = askModels(profile, env, this.options.claudeHome).finally(() => this.askingModels.delete(cacheKey));
      this.askingModels.set(cacheKey, asking);
    }
    const models = await asking;
    this.modelCache.set(cacheKey, { at: Date.now(), models });
    return models;
  }

  async archive(sessionId: Id): Promise<Session[]> {
    const ids = new Set<Id>([sessionId]);
    for (let size = -1; size !== ids.size;) { size = ids.size; for (const s of this.store.listSessions()) if (s.parentId && ids.has(s.parentId)) ids.add(s.id); }
    for (const id of ids) { this.goals.invalidate(id); if (this.goals.activeOrPending(id)) await this.goals.pause(id); }
    const changed = this.archiveTree(sessionId);
    await this.finishArchive(changed);
    return changed;
  }

  async finishArchive(sessions: readonly Session[]): Promise<void> {
    await Promise.all(sessions.map((s) => this.close(s.id)));
  }

  async releaseSession(sessionId: Id): Promise<void> {
    await this.close(sessionId);
  }

  async unarchive(sessionId: Id): Promise<Session[]> {
    return this.unarchiveTree(sessionId);
  }

  async respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    this.asks.respondApproval(sessionId, approvalId, decision);
  }

  answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply): Promise<void> {
    return this.asks.answerQuestion(sessionId, itemId, reply);
  }

  /**
   * Hands the session to a terminal: closes Studio's own process for it, remembers how far the transcript went, and
   * marks the session read-only. Returns what the terminal should run; the key is only in `env`.
   */
  async handoff(sessionId: Id): Promise<{ command: string; cwd: string; env: Record<string, string> }> {
    this.goals.invalidate(sessionId);
    if (this.goals.activeOrPending(sessionId)) await this.goals.pause(sessionId);
    const session = this.writable(sessionId);
    if (this.readOnlyTask(sessionId)) throw Object.assign(new Error("主控的本地文件只读，不能交给可写的终端。"), { code: "read_only" });
    if (this.live.get(sessionId)?.running) throw Object.assign(new Error("回复还在生成，等这一轮结束或先打断，再交给终端"), { code: "conflict" });
    const exe = requireClaudeCode();
    const workspace = this.store.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error(`workspace ${session.workspaceId} not found`);
    const cwd = session.cwd ?? workspace.path;
    const home = this.homeOf(sessionId);
    const env = agentNetworkEnv(this.store, { ...shellHelpEnv(this.store), ...claudeEnv(this.profile(session.profileId), this.options.providers, this.options.credentials, home, this.options.baseEnv), ...claudeAutoCompactEnv(this.store, session.profileId) });
    await this.close(sessionId);
    const ref = session.runtimeRef!;
    const present = hasTranscript(ref, home);
    if (!present) this.checkMissingHistory(session);
    const messages = present ? await readTranscript(ref, cwd, home) : [];
    if (!messages) throw new Error("转交时找不到 Claude 对话记录，请重试。");
    if (this.readOnlyTask(sessionId)) throw new HostError("read_only", "当前执行权限不允许交给可写终端。");
    // Legacy cursors used "0" for both an empty file and a session without a transcript.
    this.store.setKv(handoffKey(sessionId), present && !messages.length ? "0:present" : String(messages.length));
    this.updateSession(sessionId, { writer: "terminal-handoff" });
    // The Claude Code the sessions run on, so the transcript format matches; never the "auto" permission mode.
    const resume = present ? `--resume ${ref}` : `--session-id ${ref}`;
    return { command: `& '${exe.replace(/'/g, "''")}' ${resume} --permission-mode default`, cwd, env };
  }

  /** Takes a handed-off session back and imports what the terminal added to the transcript. */
  async reclaim(sessionId: Id): Promise<Session> {
    const session = this.requireSession(sessionId);
    if (session.writer !== "terminal-handoff") return session;
    const cwd = this.cwdOf(sessionId);
    const cursor = this.store.getKv(handoffKey(sessionId))?.value;
    const seen = Number(cursor) || 0;
    const home = this.homeOf(sessionId);
    const messages = session.runtimeRef ? await readTranscript(session.runtimeRef, cwd, home) : null;
    if (!messages?.length && (seen > 0 || (!messages && cursor === "0:present"))) {
      throw new Error("找不到完整的 Claude 对话记录，请恢复记录后重试收回。");
    }
    return this.commitImport(() => this.store.transaction(() => {
      const current = this.requireSession(sessionId);
      if (current.writer !== "terminal-handoff") return current;
      const added = importTranscript(this.core, sessionId, cwd, messages?.slice(seen) ?? []);
      this.store.setKv(handoffKey(sessionId), "");
      this.appendItem(sessionId, { type: "notice", level: "info", message: added ? `已从终端收回，导入了终端里新增的 ${added} 条内容。` : "已从终端收回。" });
      return this.updateSession(sessionId, { writer: "workbench" });
    }));
  }

  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> {
    throw new Error("Claude sessions are handed to a terminal with `claude --resume` (S4-05), not attached");
  }

  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  /** Closes every running query and waits for the processes to end (Host shutdown). Sessions resume on the next message. */
  async closeAll(): Promise<void> {
    this.subagents.shutdown();
    for (const session of this.store.listSessions()) if (session.runtime === "claude" && this.goals.activeOrPending(session.id) && !session.archivedAt && session.writer === "workbench") {
      try { await this.goals.pause(session.id); } catch (error) { this.emit("log", `could not clear Claude Goal before shutdown: ${String(error)}`); }
    }
    this.goals.dispose();
    this.wake.shutdown();
    this.accounts.shutdown();
    await Promise.all([...this.live.keys()].map((id) => this.close(id)));
    await Promise.all([...this.closing.values()]);
  }

  /** The person: stop the loop, or switch going on after a usage limit (stage 15). */
  setWakeChoice(sessionId: Id, choice: { stopLoop?: boolean; autoContinue?: boolean }): Promise<Session> {
    return this.wake.setChoice(sessionId, choice);
  }

  // ---- CLI features (stage 12, S12-E) -------------------------------------------------------------------------------

  /**
   * Claude Code's commands and skills for the session: from its running process, or else from a process started in
   * the project folder just to ask (no model request), kept for a while per profile and folder.
   */
  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const session = this.requireSession(sessionId);
    const profile = this.profile(session.profileId);
    const live = this.live.get(sessionId);
    try {
      if (!live) {
        const cwd = this.cwdOf(sessionId);
        if (!cwd) throw new Error(`workspace ${session.workspaceId} not found`);
        return this.commandsIn(profile, cwd, this.homeOf(sessionId));
      }
      const list = live.commands ?? await withTimeout(live.q.supportedCommands(), 15_000);
      return { commands: await claudeSkillPaths(claudeCommands(list, this.skillNames.get(profile.id)), this.cwdOf(sessionId) ?? "", this.homeOf(sessionId).dir) };
    } catch (err) {
      this.emit("log", `could not ask Claude Code for its commands (${sessionId}): ${firstLine(err)}`);
      return { commands: [], note: `读不到 Claude Code 的命令列表：${firstLine(err)}` };
    }
  }

  async listProfileCommands(profileId: Id, workspace: Workspace, botSkills = false): Promise<SlashCommandList> {
    const profile = this.profile(profileId);
    return this.commandsIn(profile, workspace.path, this.newHome(profile), botSkills);
  }

  private async commandsIn(profile: ModelProfile, cwd: string, home: ClaudeHome, botSkills = false): Promise<SlashCommandList> {
    const key = `${profile.id}|${home.login}|${home.dir}|${cwd}`;
    const cached = this.draftCommandCache.get(key);
    if (!botSkills && cached && Date.now() - cached.at < 60_000) return cached.list;
    try {
      const env = claudeEnv(profile, this.options.providers, this.options.credentials, home, this.options.baseEnv);
      const list = await askCommandList(env, cwd, botSkills);
      if (!botSkills) this.draftCommandCache.set(key, { at: Date.now(), list });
      return list;
    } catch (error) {
      return { commands: [], note: `读不到 Claude Code 的命令和技能列表：${firstLine(error)}` };
    }
  }

  /** Every command goes to Claude Code as the text `/name args` (compact included); it answers as for a message. */
  async runCommand(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    const sent = await this.sendMessage(sessionId, `/${name}${args ? ` ${args}` : ""}`);
    return { mode: sent.mode };
  }

  async stopBackground(sessionId: Id, taskId: string): Promise<void> {
    const live = this.live.get(sessionId);
    const [item] = this.store.findItems(sessionId, "background", { taskId }, { limit: 1 });
    if (!item || item.type !== "background") throw Object.assign(new Error(`background command ${taskId} not found`), { code: "not_found" });
    if (item.state !== "running") return;
    // Without its process the command is gone already.
    if (!live?.bgItems.has(taskId)) return this.turns.settleBackground(item.id, "stopped");
    // Not answered in time (2026-11-01, a CLI stuck on a command): shown as stopped, with what that means.
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    const answered = await Promise.race([live.q.stopTask(taskId).then(() => true), new Promise<false>((r) => setTimeout(() => r(false), grace).unref?.())]);
    if (answered) return;
    const [still] = this.store.findItems(sessionId, "background", { taskId }, { limit: 1 });
    if (still?.type !== "background" || still.state !== "running") return;
    this.turns.settleBackground(still.id, "stopped");
    this.appendItem(sessionId, { type: "notice", level: "warning", message: `点了停止 ${Math.round(grace / 1000)} 秒后 Claude 还没回应，Studio 先把这条后台命令标成已停止，它可能还在跑。要彻底停掉，就停止这个会话。` });
  }

  /** Prompt suggestions follow the setting in running sessions too (the CLI's own setting of that name). */
  applyChatSettings(settings: ChatSettings): void {
    for (const [id, live] of this.live) {
      void live.q.applyFlagSettings({ promptSuggestionEnabled: settings.promptSuggestions } as never).catch((err: unknown) => this.emit("log", `could not apply chat settings to ${id}: ${firstLine(err)}`));
    }
  }

  // ---- the process --------------------------------------------------------------------------------------------------

  private checkMissingHistory(session: Session, confirmedRef?: string): boolean {
    // A UUID is assigned even to a blank chat. Notices and queued messages alone do not establish prior context.
    const ref = session.runtimeRef;
    if (!ref || (!session.goal && !this.store.db.prepare("SELECT 1 FROM items WHERE session_id = ? AND (type = 'agent' OR (type = 'user' AND json_extract(body, '$.delivery') IS NULL)) LIMIT 1").get(session.id))) return false;
    if (confirmedRef === ref) return true;
    throw new HostError("conflict", "找不到 Claude 的本地历史文件。Studio 仍保留聊天记录，但 Claude 无法接着之前的内容工作。请恢复文件后重试，或在会话中发消息并确认重新开始。", { reason: "claude-history-missing", ref });
  }

  // A mode toggle cannot change the tools, plugins or hooks installed in a running process.
  private switchToolAccess(sessionId: Id, inquiry: boolean) {
    const previous = this.live.get(sessionId);
    if (!previous || !!previous.readOnlyTools === (inquiry || this.readOnlyTask(sessionId))) return;
    if (!this.canRestart(previous) || previous.undelivered.size) throw new HostError("read_only", "Claude 仍有工作未结束，暂时无法切换工具权限。请先停止或等待结束后重试。");
    return this.close(sessionId);
  }

  private checkLiveAccess(sessionId: Id, live: Live, inquiry = false): void {
    if (this.live.get(sessionId) !== live || live.finished) throw new HostError("conflict", "Claude 会话进程已关闭，请重试。");
    if (!live.readOnlyTools && (inquiry || this.readOnlyTask(sessionId))) throw new HostError("read_only", "Claude 原进程仍有可写工具，请等当前工作结束后重新发送。");
  }

  private ensureLive(session: Session, confirmedRef?: string, inquiry = false): Live {
    if (confirmedRef && session.runtimeRef !== confirmedRef) throw new HostError("conflict", "Claude 会话已变化，请检查后重新发送。");
    const existing = this.live.get(session.id);
    if (existing) {
      this.checkLiveAccess(session.id, existing, inquiry);
      return existing;
    }
    const profile = this.profile(session.profileId);
    const workspace = this.store.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error(`workspace ${session.workspaceId} not found`);
    const cwd = session.cwd ?? workspace.path;
    const original = session.runtimeRef ?? (() => {
      const nextRef = randomUUID();
      this.updateSession(session.id, { runtimeRef: nextRef });
      rememberSessionLogin(this.store, session.id, this.newHome(profile).login);
      return nextRef;
    })();
    const home = this.homeOf(session.id);
    const resume = hasTranscript(original, home);
    const restart = !resume && this.checkMissingHistory(session, confirmedRef);
    const ref = restart ? randomUUID() : original;
    const bot = this.sessionPolicy.isBotTask(this.store, session.taskId);
    const executor = !session.botLeadTerm && this.sessionPolicy.taskExecutor(this.store, session.taskId);
    const role = session.taskId ? this.store.getTask(session.taskId) : undefined;
    const readOnly = inquiry || this.readOnlyTask(session.id);
    const localToolsOnly = session.options.executionMode === "read-only" || bot || !!executor || !!taskExecutionPermission(this.store, session.taskId) || isManagedPeer(this.store, session);
    const isolated = readOnly || localToolsOnly;
    // SDK plan mode instructs Claude to write a plan and call ExitPlanMode. Both are forbidden
    // for a lead. Give AMO-managed work only the native read tools and the existing role-scoped
    // MCP catalog, retaining live checks on every call. A person's ordinary plan remains a plan.
    const workflow = readOnly && !!(session.options.executionMode === "read-only" || role?.lead || role?.managerTaskId && taskExecutionPermission(this.store, role.id) === "read-only");
    const mode = workflow ? "default" : readOnly ? "plan" : claudePermissionMode(session.options.permission);
    const project = bot ? null : executor ? botProjectInstructions(cwd) : agentsMdInstructions(cwd);
    const withRole = !bot && !!this.options.roleInstructions;
    // Some CLIs resume with the transcript's original system append, so only stable guidance belongs here.
    const savedPrompt = this.sessionPolicy.botSessionPrompt(this.store, session.id);
    // Keep the live first-turn reminder for gateways that do not forward the system append.
    const persona = this.sessionPolicy.botTaskInstructions(this.store, session.taskId);
    const hasPersona = persona && (savedPrompt === persona || savedPrompt?.startsWith(persona + "\n\n"));
    const systemAppend = [project, hasPersona ? undefined : persona,
      workflow ? "当前是 AMO 只读工作回合。只能使用已提供的读取工具和本角色允许的 AMO 工具。直接办理派工、核对或交付，不写计划文件，不切换权限，不调用终端。资料不足时通过 decision_request 提出具体问题。" : undefined,
      bot || executor || session.botLeadTerm ? this.sessionPolicy.withBotContextGuidance(savedPrompt) : savedPrompt,
      withRole ? this.options.amoInstructions?.() : undefined, withRole ? ROLE_CARD_GUIDANCE : undefined,
      bot ? missingWorkGuidance("claude", readExecutionPlanMode(this.store), savedPrompt) : undefined].filter(Boolean).join("\n\n");
    // Before anything is set up: without a Claude Code the person is told so, not a spawn error.
    const exe = requireClaudeCode();

    const queue: LiveInput[] = [];
    let wake: (() => void) | null = null;
    let ended = false;
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (queue.length) {
          const next = queue.shift()!;
          yield { type: "user", message: { role: "user", content: next.content }, parent_tool_use_id: null, session_id: ref, uuid: next.uuid as `${string}-${string}-${string}-${string}-${string}` };
        }
        if (ended) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    }

    const plan = this.mcpPlan(session.id, home, readOnly);
    const env = agentNetworkEnv(this.store, { ...shellHelpEnv(this.store), ...claudeEnv(profile, this.options.providers, this.options.credentials, home, this.options.baseEnv), ...(isolated && home.login === "local" && this.isSubscription(profile) ? claudeSettingsEnv(home.dir) : {}), ...claudeAutoCompactEnv(this.store, profile.id) });
    this.sessionPolicy.guardAgentShell(this.store, cwd, env);
    const settingsEnv = !isolated && home.login === "local" ? claudeSettingsEnv(home.dir) : {};
    // The SDK hides even deferred TaskCreate/TaskUpdate in non-interactive mode without this opt-in.
    const noChecklist = readExecutionPlanMode(this.store) === "off";
    const denied = noChecklist ? ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList"] : [];
    // Resuming a writable transcript can restore native tools even when the new query supplies a read list.
    if (readOnly) denied.push("Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "Agent", "Task", "Skill", "ExitPlanMode");
    if (noChecklist) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "0";
    else env.CLAUDE_CODE_ENABLE_TODO_TOOLS ??= settingsEnv.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? "1";
    const secrets = [env, settingsEnv].flatMap((source) => [source.ANTHROPIC_API_KEY, source.ANTHROPIC_AUTH_TOKEN, source.CLAUDE_CODE_OAUTH_TOKEN]).filter((key): key is string => !!key);
    const live = newLive(
      (next) => {
        queue.push(next);
        wake?.();
      },
      () => {
        ended = true;
        wake?.();
      },
    );
    live.readOnlyWorkflow = workflow;
    live.readOnlyTools = readOnly;
    if (withRole) live.roleInput = new ClaudeRoleInput();
    live.q = query({
      prompt: input(),
      options: {
        cwd,
        // 自动压缩点 (设置 → 模型) over the provider's own window; 命令行适配 (agent-env.ts) under everything. A Bot on the
        // local login also gets the person's settings.json env (claudeSettingsEnv), after Studio's as the CLI applies it.
        env,
        // As in a terminal: CLAUDE.md, settings, hooks, commands and skills of the project and of the config dir (Studio's
        // own with the token, the person's with the local login).
        settingSources: isolated ? [] : CLI_SETTING_SOURCES,
        // Claude Code's own system prompt, as in a terminal (without it the SDK sends a one-line prompt), plus a project's
        // AGENTS.md when it has no CLAUDE.md.
        systemPrompt: { type: "preset", preset: "claude_code", ...(systemAppend ? { append: systemAppend } : {}), ...(withRole ? { snapshot: false } : {}) },
        ...(denied.length ? { disallowedTools: denied } : {}),
        permissionMode: mode,
        // Lets the person switch to 全部允许 mid-session; the mode itself stays what the session chose.
        allowDangerouslySkipPermissions: !readOnly,
        ...(session.options.model ? { model: session.options.model } : {}),
        ...(session.options.effort ? { effort: session.options.effort as never } : {}),
        includePartialMessages: true,
        // A subagent's thinking and text as well as its tool calls (2026-10-27): its child session reads as a
        // conversation, and its output counts come closer to the real ones.
        forwardSubagentText: true,
        promptSuggestions: readChatSettings(this.store).promptSuggestions,
        canUseTool: (toolName, toolInput, ctx) => {
          const inquiry = currentMessagePurpose(this.store, session.id) === "inquiry";
          // Claude can ask for approval in plan mode even when an SDK tool is in allowedTools. The Host checks the actual turn and group.
          const amoTool = toolName.startsWith(`mcp__${AMO_MCP_NAME}__`) ? toolName.slice(`mcp__${AMO_MCP_NAME}__`.length) : "";
          // A read-only Bot in plan mode must still be able to use its auto-approved collaboration tools; a read-only 巡视 files its suggestions and moves its items.
          const collaboration = bot && isChatTool(amoTool) || amoTool === "plan_review" || isBotPeerTool(amoTool) || amoTool === BOT_WORK_ITEM_REASSIGN_TOOL || amoTool === BOT_SUGGEST_TOOL || amoTool === BOT_TOPIC_PROPOSE_TOOL || isBotItemTool(amoTool);
          if ((bot && (amoTool === BOT_GROUP_ASK_TOOL || amoTool === PLANE_BOT_FEEDBACK_TOOL)) ||
            (collaboration && live.mcp?.amo && this.options.mcpTools?.(session.id).some((tool) => tool.name === amoTool && tool.autoApprove))) {
            return Promise.resolve(inquiry ? { behavior: "deny" as const, message: LEAD_READ_ONLY_REASON } : { behavior: "allow" as const, updatedInput: toolInput });
          }
          // Re-check AMO's live allowlist: a task can lose its mandate while this Claude process stays open.
          if (amoTool && live.mcp?.amo &&
            (amoTool === "task_submit_result" || session.taskId && this.readOnlyTask(session.id) && managedWorkflowTool(amoTool, toolInput, this.store.getTask(session.taskId))) &&
            this.options.mcpTools?.(session.id).some(tool => tool.name === amoTool && tool.autoApprove)) {
            return Promise.resolve(inquiry ? { behavior: "deny" as const, message: LEAD_READ_ONLY_REASON } : { behavior: "allow" as const, updatedInput: toolInput });
          }
          return (readOnly || this.readOnlyTask(session.id) || inquiry) && !leadToolAllowed(toolName)
            ? Promise.resolve({ behavior: "deny" as const, message: LEAD_READ_ONLY_REASON })
            : this.asks.askPerson(session.id, live, toolName, toolInput, ctx);
        },
        hooks: { PreToolUse: [...(leadReadOnlyHooks(() => readOnly || this.readOnlyTask(session.id) || currentMessagePurpose(this.store, session.id) === "inquiry", async (input, signal) => {
          if (currentMessagePurpose(this.store, session.id) === "inquiry") return;
          const plan = (input as { plan?: unknown } | null)?.plan;
          if (typeof plan !== "string" || !plan.trim()) return "保留只读权限。有上级时请通过 plan_review 提交完整计划，工具不可用时在本轮回报中交给上级。";
          const answer = await this.asks.delegatePlan(session.id, live, plan, signal);
          if (answer) return (answer.action === "approve" ? "上级已通过计划，仍保留只读权限。" : "上级要求修改计划。") + "\n" + answer.feedback;
        }).PreToolUse ?? []), ...(STRIP_SUBAGENT_MODE.PreToolUse ?? []),
          { matcher: "^(Grep|Read|Glob)$", hooks: [async (input) => {
            if (input.hook_event_name !== "PreToolUse" || !(isolated || workflow)) return {};
            const reason = studioSearchProblem(this.store.path, input.cwd, input.tool_name, input.tool_input);
            return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } } : {};
          }] },
          { matcher: "^(Bash|PowerShell)$", hooks: [async (input) => {
            if (input.hook_event_name !== "PreToolUse") return {};
            const command = (input.tool_input as { command?: unknown } | null)?.command;
            const reason = typeof command === "string" && this.sessionPolicy.agentCommandProblem(this.store, cwd, command);
            return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } } : {};
          }] }] },
        ...this.mcpOptions(session.id, plan, live),
        ...(isolated ? { ...(readOnly ? { tools: workflow && !localToolsOnly ? leadReadTools() : ["Read", "Glob", "Grep"] } : {}), plugins: [] } : {}),
        // MCP 设置 (2026-11-04): in the person's own config dir the CLI loads their servers itself (OAuth, plugins and
        // its approvals as in a terminal); those turned off are denied to this process only (managedSettings is the
        // SDK's policy tier: nothing is written, unlike toggleMcpServer, which writes ~/.claude.json), .mcp.json ones
        // turned on are approved for it. Elsewhere, or with 加载本机 off, only what Studio passes (strict).
        ...(plan.strict ? { strictMcpConfig: true } : {}),
        ...(plan.deny.length ? { managedSettings: { deniedMcpServers: plan.deny.map((serverName) => ({ serverName })) } } : {}),
        // Fast mode (2026-11-05): only when chosen (on or off); never chosen, the person's own setting applies.
        ...(isolated || plan.enableJson.length || session.options.fast !== undefined
          ? { settings: { ...(isolated ? { disableAllHooks: true } : {}), ...(plan.enableJson.length ? { enabledMcpjsonServers: plan.enableJson } : {}), ...(session.options.fast !== undefined ? { fastMode: session.options.fast } : {}) } }
          : {}),
        // A session that already has a transcript continues it; a new one starts under the id Studio chose.
        ...(resume ? { resume: ref } : { sessionId: ref }),
        pathToClaudeCodeExecutable: exe,
        spawnClaudeCodeProcess: spawnClaudeProcess((line) => this.emit("log", `${session.id}: ${line}`)),
      },
    });
    if (restart) {
      this.goals.forgetMissingThread(session.id);
      this.updateSession(session.id, { runtimeRef: ref });
      this.appendItem(session.id, { type: "notice", level: "warning", message: "原 Claude 历史文件缺失，已按你的确认从这里重新开始。Claude 看不到上面的对话。" }, { method: "history/restart" });
    }
    // With CLAUDE_CODE_SUBPROCESS_ENV_SCRUB the CLI starts in "default" whatever --permission-mode says (CLI 2.1.296,
    // checked in S12-B); switching once it runs works, so a session in another mode switches before its first message.
    if (mode !== "default") {
      live.ready = live.q.setPermissionMode(mode).catch((err: unknown) => {
        this.emit("log", `could not set the permission mode of ${session.id}: ${String(err)}`);
      });
    }
    this.live.set(session.id, live);
    live.redactError = (message) => secrets.reduce((safe, secret) => safe.replaceAll(secret, "[Key]"), message)
      .replace(/\b(?:sk-ant-[\w-]+|Bearer\s+[\w.+/=-]+)/gi, "[Key]");
    live.done = this.consume(session.id, live);
    return live;
  }

  private readOnlyTask(sessionId: Id): boolean {
    const session = this.store.getSession(sessionId);
    if (!session) return true;
    const limit = nonCodexLimit(this.store, session);
    return (limit !== undefined && limit !== "full" && !(limit === "standard" && session.options.permission === "default")) || this.sessionPolicy.isReadOnlyTask(this.store, session.taskId, "claude", session.options);
  }

  private async consume(sessionId: Id, live: Live): Promise<void> {
    try {
      for await (const m of live.q) {
        try {
          if (this.goals.observe(sessionId, live, m)) continue;
          this.onMessage(sessionId, live, m);
        } catch (err) {
          // One message Studio cannot handle stays a line in its conversation (and the log); the session goes on.
          this.emit("log", `failed to handle a ${m.type} message for ${sessionId}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
          if (!live.handlerErrors.has(m.type) && this.store.getSession(sessionId)) {
            live.handlerErrors.add(m.type);
            this.appendItem(sessionId, { type: "notice", level: "warning", message: `Studio 处理 Claude 的一条消息（${m.type}）时出错，这条可能没显示出来：${firstLine(err)}。详情在 host.log。` });
          }
        }
      }
      this.finish(sessionId, live, null);
    } catch (err) {
      this.finish(sessionId, live, err);
    }
  }

  private onMessage(sessionId: Id, live: Live, m: SDKMessage): void {
    if (m.type === "system" && m.subtype === "init" && Array.isArray(m.tools)) {
      live.acknowledge?.(m.session_id, m.permissionMode, m.tools);
    }
    this.messages.onMessage(sessionId, live, m);
  }

  /** The query ended: normally (closed), after an interrupt, or with an error. */
  private finish(sessionId: Id, live: Live, err: unknown): void {
    if (live.finished) return;
    live.finished = true;
    if (this.live.get(sessionId) === live) this.live.delete(sessionId);
    this.goals.closed(sessionId);
    this.clearIdle(live);
    for (const id of live.streaming) this.updateItem(id, (it) => (it.type === "agent" ? { ...it, markdown: live.text.get(id) ?? it.markdown, streaming: false } : it));
    for (const t of live.thinking) this.updateItem(t.itemId, (it) => (it.type === "reasoning" ? { ...it, text: live.text.get(t.itemId) ?? it.text, streaming: false } : it));
    const stopped = live.interrupted || live.closedByHost || live.givingWay;
    const failure = !stopped && (err != null || live.turn)
      ? live.redactError(`Claude 会话异常结束：${err == null ? "模型响应结束时未收到轮次结果。" : err instanceof Error ? err.message : String(err)}`)
      : undefined;
    this.turns.end(live, failure ? "failed" : "interrupted", undefined, undefined, failure);
    this.asks.dropAll(live);
    for (const id of live.tools.values()) this.updateItem(id, (it) => (it.type === "tool" && it.status === "running" ? { ...it, status: "failed" } : it));
    // Background commands end with their Claude Code process.
    for (const id of live.bgItems.values()) this.turns.settleBackground(id, "stopped");
    if (live.compaction) this.updateItem(live.compaction, (it) => (it.type === "compaction" && it.state === "running" ? { ...it, state: "failed" } : it));
    // Messages still waiting went with the process (2026-11-02: the 15 s close after 停止 lost them unseen): the person
    // sends them again (重新发送) — not by itself, a process that had to be closed may be stuck.
    for (const itemId of live.undelivered.values()) this.updateItem(itemId, (it) => (it.type === "user" && it.delivery === "waiting" ? withDelivery(it, "unsent") : it));
    live.undelivered.clear();
    live.atCli.clear();
    for (const settle of live.onAtCli.values()) settle();
    this.subagents.endAll(live, !!failure);
    if (!this.store.getSession(sessionId)) return;
    // Its CLI's timers went with the process: Studio's own takes over (see studioWakeDue).
    if (this.store.getSession(sessionId)?.wake) this.wake.arm(sessionId);
    if (failure) {
      this.appendItem(sessionId, { type: "error", message: failure }, { method: "query/error" });
      this.setStatus(sessionId, "error");
    } else if (live.running || live.interrupted) {
      const cut = live.closedByHost && !live.interrupted;
      if (cut) this.appendItem(sessionId, { type: "notice", level: "warning", message: "Host 关闭时这条会话的回复被中断了。发一条消息即可接着对话。" });
      // Cut off from outside (2026-10-28): red until a message carries it on; the person's 停止 leaves it idle.
      this.setStatus(sessionId, cut ? "interrupted" : "idle");
    }
  }

  private close(sessionId: Id): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return this.closing.get(sessionId) ?? Promise.resolve();
    this.live.delete(sessionId);
    this.clearIdle(live);
    live.closedByHost = true;
    live.end();
    live.q.close();
    const done = live.done.finally(() => {
      if (this.closing.get(sessionId) === done) this.closing.delete(sessionId);
    });
    this.closing.set(sessionId, done);
    return done;
  }

  private scheduleIdle(sessionId: Id, live: Live): void {
    this.clearIdle(live);
    if (this.store.getSession(sessionId)?.goal?.status === "active") return;
    // A change of the person's MCP servers waited for this turn: the next message starts a process that has it.
    if (live.mcpStale && this.canRestart(live) && !keepsProcess(this.store.getSession(sessionId)?.wake, this.now())) {
      void this.close(sessionId);
      return;
    }
    if (live.background.size || live.approvals.size || live.questions.size) return;
    live.idleTimer = setTimeout(() => {
      if (live.running || live.background.size) return;
      // The agent's loop wakeup or the CLI's wait at a usage limit lives in this process, and so do its agents (one
      // resumed with SendMessage may run without a task of its own): kept, looked at again later.
      const agentRunning = [...live.subs.values()].some((id) => this.store.getSession(id)?.status === "running");
      if (agentRunning || keepsProcess(this.store.getSession(sessionId)?.wake, this.now())) return this.scheduleIdle(sessionId, live);
      void this.close(sessionId);
    }, this.options.idleCloseMs ?? 10 * 60_000);
    live.idleTimer.unref?.();
  }

  private clearIdle(live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
  }

  /** Items appended while a turn runs belong to it (the subagent sessions' items do not). */
  protected override appendItem(sessionId: Id, body: NewItemBody, raw?: { method: string; itemId?: string; turnId?: string }): SessionItem {
    const turnId = raw?.turnId ?? (body.type === "turn" ? undefined : this.live.get(sessionId)?.turn?.id);
    return super.appendItem(sessionId, body, turnId ? { method: body.type, ...raw, turnId } : raw);
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------

  /** After a Host restart no Claude process is running: turns that were in flight are over. */
  private recoverAfterRestart(): void {
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "claude") continue;
      // No Host-owned Goal can keep working after recovery, including the idle gap between native rounds.
      // Terminal-owned processes may still be alive; archived leftovers cannot be executing in Studio.
      if (s.goal?.status === "active" && (s.writer === "workbench" || s.archivedAt)) this.goals.closed(s.id);
      // Only what was under way, picked out by SQLite (2026-10-20: every item of every session was read and parsed).
      for (const item of this.store.listUnfinishedItems(s.id)) if (item.type === "question" && item.state === "pending") this.asks.cancelQuestion(item.id);
      this.settleLeftovers(s.id, { approvals: true, restart: true });
      if (inTurn(s.status)) {
        if (s.kind !== "sub") this.appendItem(s.id, { type: "notice", level: "warning", message: "Host 重启时这条会话的回复被中断了。发一条消息即可接着对话。" });
        this.setStatus(s.id, "interrupted");
      } else if (s.kind === "sub" && s.status === "idle") {
        // Before 2026-10-27 a stopped subagent was left `idle`: nothing else leaves one there (a finished one is completed).
        this.setStatus(s.id, "interrupted");
      }
      // The CLI's own timers went with its process: Studio sends the loop's wakeup (and goes on after a limit) itself.
      if (s.wake && !s.archivedAt) {
        if (s.wake.loop) this.appendItem(s.id, { type: "notice", level: "info", message: "Host 重启后，这条会话的 loop 由 Studio 按时唤醒。" });
        this.wake.arm(s.id);
      }
    }
  }

  /**
   * The AMO MCP as an in-process SDK server bound to this session. Reads and writes to the session's own task are
   * allowed up front; everything else still goes through canUseTool.
   */
  private mcpOptions(sessionId: Id, plan: McpLaunch, live: Live) {
    const bot = this.sessionPolicy.isBotTask(this.store, this.requireSession(sessionId).taskId);
    const tools = this.options.mcpTools?.(sessionId) ?? [];
    const others = Object.fromEntries(Object.entries(plan.explicit).map(([name, spec]) => [name, sdkServer(spec)]));
    if (!tools.length) {
      live.mcp = { plan, amo: null, dynamic: {} };
      return Object.keys(others).length ? { mcpServers: others as never } : {};
    }
    const server = createSdkMcpServer({
      name: AMO_MCP_NAME,
      version: "0.5.0",
      instructions: bot ? botInstructions(typeof this.options.teamPlatform === "function" ? this.options.teamPlatform() : this.options.teamPlatform !== false,tools) : this.options.roleInstructions
        ? "AMO Studio 工具。使用 amo_whoami 查看当前完整角色卡，使用 amo_guide 查询操作说明。"
        : AMO_MCP_INSTRUCTIONS,
      tools: tools.map((t) => tool(t.name, t.description, t.inputSchema, async (args, extra) => {
        const signal = extra && typeof extra === "object" && "signal" in extra ? extra.signal : undefined;
        return t.run(args as Record<string, unknown>, signal instanceof AbortSignal ? signal : undefined);
      }, { annotations: { readOnlyHint: t.readOnly } })),
      // Claude Code 2.1.304 (SDK 0.3.304) defers MCP tools behind ToolSearch by default: the agent would have to look
      // AMO's few, always-used tools up before every first use. They stay in the prompt (2026-10-20).
      alwaysLoad: true,
    });
    live.mcp = { plan, amo: server, dynamic: {} };
    return { mcpServers: { ...(others as Record<string, never>), [AMO_MCP_NAME]: server }, allowedTools: tools.filter((t) => t.autoApprove).map((t) => `mcp__${AMO_MCP_NAME}__${t.name}`) };
  }

  private async verifyDeliveryTools(sessionId: Id, live: Live, purpose?: SendOptions["purpose"]): Promise<void> {
    const required = requiredDeliveryTools(this.store, this.requireSession(sessionId), purpose);
    if (!required.length) return;
    try {
      await live.ready;
      const deadline = Date.now() + 5_000;
      const status = async () => (await withTimeout(live.q.mcpServerStatus(), Math.max(1, deadline - Date.now())))
        .find((entry) => entry.name === AMO_MCP_NAME && (!entry.source || entry.source === "sdk"));
      let server = live.mcp?.amo ? await status() : undefined;
      // Before CLI startup settles, MCP status may return an empty list rather than a pending row.
      while (live.mcp?.amo && !live.finished && (!server || server.status === "pending") && Date.now() < deadline) {
        await delay(100);
        server = await status();
      }
      const tools = server?.status === "connected" ? (server.tools ?? []).map((tool) => tool.name.replace(/^mcp__amo__/, "")) : [];
      assertDeliveryTools(required, tools);
      assertDeliveryTools(requiredDeliveryTools(this.store, this.requireSession(sessionId), purpose), tools);
    } catch (error) {
      // The next send can rebuild the SDK catalog using the same transcript.
      if (this.live.get(sessionId) === live && !live.running && !live.undelivered.size) await this.close(sessionId);
      throw error instanceof DeliveryToolsError ? error : new DeliveryToolsError(required, [], "Claude 无法读取本会话的 AMO MCP 工具列表");
    }
  }

  /** The session's MCP servers now. `native`: it runs in the person's own config dir (the default account's). */
  private mcpPlan(sessionId: Id, home: ClaudeHome, readOnly = this.live.get(sessionId)?.readOnlyTools): McpLaunch {
    const session = this.requireSession(sessionId);
    if (readOnly || this.readOnlyTask(sessionId) || claudeAmoOnly(this.store, session)) return { explicit: {}, deny: [], enableJson: [], strict: true };
    const native = home.login === "local" && sameDir(home.dir, this.local.dir);
    return this.options.mcp?.launch(sessionId, native) ?? { explicit: {}, deny: [], enableJson: [], strict: home.login === "local" };
  }

  /**
   * MCP 设置: a change of Studio's servers reaches the running process at once (setMcpServers, amo passed along: it
   * replaces the whole dynamic set); one of the person's own (denied or approved names, strict) needs a new process —
   * closed now when idle, else when it gets idle (scheduleIdle); the next message resumes it.
   */
  async refreshMcp(sessionId: Id): Promise<McpApply> {
    const live = this.live.get(sessionId);
    if (!live?.mcp || !this.options.mcp) return "next-message";
    const next = this.mcpPlan(sessionId, this.homeOf(sessionId));
    const started = live.mcp.plan.explicit;
    // What only a new process takes: the person's own servers, or one given at the start going or changing.
    const startChanged = Object.entries(started).some(([name, spec]) => JSON.stringify(next.explicit[name]) !== JSON.stringify(spec));
    if (!sameProcessPart(live.mcp.plan, next) || startChanged) {
      live.mcpStale = true;
      if (this.canRestart(live)) {
        await this.close(sessionId);
        return "next-message";
      }
      return "after-turn";
    }
    const dynamic = Object.fromEntries(Object.entries(next.explicit).filter(([name]) => !(name in started)));
    if (JSON.stringify(sortedEntries(dynamic)) === JSON.stringify(sortedEntries(live.mcp.dynamic))) return "now";
    const all = Object.fromEntries(Object.entries(dynamic).map(([name, spec]) => [name, sdkServer(spec)])) as Record<string, never>;
    if (live.mcp.amo) all[AMO_MCP_NAME] = live.mcp.amo as never;
    const result = await live.q.setMcpServers(all);
    live.mcp = { ...live.mcp, dynamic };
    const failed = Object.entries(result.errors ?? {});
    if (failed.length) this.appendItem(sessionId, { type: "notice", level: "warning", message: `MCP 没连上：${failed.map(([n, e]) => `${n}（${firstLine(e)}）`).join("；")}` });
    return "now";
  }

  async mcpStatus(sessionId: Id): Promise<Array<{ name: string; status: string; error?: string; source?: string }> | null> {
    const live = this.live.get(sessionId);
    if (!live || live.finished) return null;
    const list = await withTimeout(live.q.mcpServerStatus(), 5_000);
    return list
      .filter((x) => x.name !== AMO_MCP_NAME || live.mcp?.amo && (!x.source || x.source === "sdk"))
      .map((x) => {
        const source = x.source ?? x.scope;
        return { name: x.name, status: x.status, ...(x.error ? { error: x.error } : {}), ...(source ? { source } : {}) };
      });
  }

  async contextUsage(sessionId: Id): Promise<ContextBreakdown | null> {
    const live = this.live.get(sessionId);
    if (!live || live.finished) return null;
    // summary：用上一次回复的用量和本地估算，不额外调 token 计数接口（full 会每类调一次）。
    const u = await withTimeout(live.q.getContextUsage({ detail: "summary" }), 5_000);
    return {
      used: u.totalTokens,
      window: u.maxTokens,
      percent: u.percentage,
      categories: u.categories.map((c) => ({ ...(c.id ? { id: c.id } : {}), name: c.name, tokens: c.tokens, kind: c.kind ?? (c.isDeferred ? "deferred" : "used") })),
      memoryFiles: u.memoryFiles.map((f) => ({ path: f.path, type: f.type, tokens: f.tokens })),
      ...(u.model ? { model: u.model } : {}),
      at: new Date().toISOString(),
    };
  }

  async reconnectMcp(sessionId: Id, name: string): Promise<boolean> {
    const live = this.live.get(sessionId);
    if (!live || live.finished) return false;
    if (name === AMO_MCP_NAME) throw new Error("amo 是 Studio 自带的，不用重连");
    // 只让进程重新连这一个服务器，不改任何文件（toggleMcpServer 才会写 ~/.claude.json，见 mcpOptions 的说明）。
    await withTimeout(live.q.reconnectMcpServer(name), 30_000);
    return true;
  }

  hasBackgroundWork(sessionId: Id): boolean {
    const live = this.live.get(sessionId);
    return !!live && (!this.canRestart(live) || live.undelivered.size > 0);
  }

  /** Nothing of the process's own is under way: no turn, approval, question, background command or running agent. */
  private canRestart(live: Live): boolean {
    if (live.running || live.background.size || live.approvals.size || live.questions.size) return false;
    return ![...live.subs.values()].some((id) => this.store.getSession(id)?.status === "running");
  }

  /** Whether the profile is the Claude subscription (the only one the local login applies to). */
  private isSubscription(profile: ModelProfile): boolean {
    return !!profile.provider && this.options.providers[profile.provider]?.auth === "oauth";
  }

  /** Where a session started now runs: the subscription on the current account, every other profile Studio's own dir. */
  private newHome(profile: ModelProfile): ClaudeHome {
    return this.isSubscription(profile) && readClaudeLogin(this.store) === "local" ? this.accountHome() : { dir: this.options.claudeHome, login: "token" };
  }

  /**
   * Where an existing session runs: the way it was started. With the local login that is the current account, whichever
   * it was started on: every account's dir shares the default dir's `projects`, so the transcript is found (2026-11-03).
   */
  private homeOf(sessionId: Id): ClaudeHome {
    return sessionClaudeLogin(this.store, sessionId) === "local" ? this.accountHome() : { dir: this.options.claudeHome, login: "token" };
  }

  private accountHome(): ClaudeHome {
    const { dir, explicit } = this.accounts.currentHome();
    return { dir, explicit, login: "local" };
  }

  /** The key of a profile's rate-limit windows: the subscription's are the current account's. */
  private limitKey(profileId: Id): string {
    const profile = this.options.profiles.find((p) => p.id === profileId);
    return profile && this.isSubscription(profile) ? `${profileId}|${this.accounts.currentId()}` : profileId;
  }

  /**
   * Claude 多账号: switching waits until no session on the local login is at work — a turn, an approval or question
   * waiting, a background command or a subagent in its process (the user, 2026-11-03: 会话进行中禁止切换).
   */
  private switchBlocked(): string | null {
    const busy = new Set<Id>();
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "claude" || s.archivedAt || s.kind === "sub") continue;
      if (!inTurn(s.status)) continue;
      if (sessionClaudeLogin(this.store, s.id) === "local") busy.add(s.id);
    }
    for (const [id, live] of this.live) {
      if (sessionClaudeLogin(this.store, id) !== "local") continue;
      if (live.running || live.background.size || live.approvals.size || live.questions.size) busy.add(id);
    }
    return busy.size ? `有 ${busy.size} 个 Claude 会话正在进行，等它${busy.size > 1 ? "们" : ""}结束（或停止）后再切换账号` : null;
  }

  /** Before switching: the idle processes on the old account close; their next message resumes on the new one. */
  private async beforeAccountSwitch(): Promise<void> {
    const ids = [...this.live.keys()].filter((id) => sessionClaudeLogin(this.store, id) === "local");
    await Promise.all(ids.map((id) => this.close(id)));
    await Promise.all(ids.map((id) => this.closing.get(id)));
  }

  private cwdOf(sessionId: Id): string | undefined {
    const s = this.store.getSession(sessionId);
    return s?.cwd ?? (s ? this.store.getWorkspace(s.workspaceId)?.path : undefined);
  }

  private profile(id: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === id);
    if (!p || p.runtime !== "claude") throw new Error(`unknown Claude profile ${id}`);
    return p;
  }

  protected override writable(id: Id): Session {
    if (this.requireSession(id).kind === "sub") throw Object.assign(new Error("Claude 的子 agent 不能单独接收消息，请在父会话里继续"), { code: "read_only" });
    return super.writable(id);
  }
}

/** A message for the CLI: image blocks (read now, so a missing file fails the send) before the text. */
function messageContent(text: string, images: readonly Attachment[]): SDKUserMessage["message"]["content"] {
  const blocks = images.map((a) => ({ type: "image" as const, source: { type: "base64" as const, media_type: a.mime as "image/png", data: readFileSync(a.path).toString("base64") } }));
  return blocks.length ? [...blocks, ...(text ? [{ type: "text" as const, text }] : [])] : text;
}

/** Two config dirs are the same folder (case and slashes aside, as on Windows). */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => resolvePath(p).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function sortedEntries<T>(v: Record<string, T>): Array<[string, T]> {
  return Object.entries(v).sort(([a], [b]) => a.localeCompare(b));
}
