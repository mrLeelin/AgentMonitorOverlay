import { contactFromRequest, personalChatContact, rememberContact } from "../../store/responsibility.js";
import { assignmentFingerprint, validateMaterials } from "./assignment.js";
import { modelExecution, sessionExecutionMode, splitFileRefItems, withFileRefs, TASK_EXECUTION_CHOICES } from "@amo-studio/protocol";
import { bumpTaskExecutionEpoch, readExecutionPolicy } from "../../store/execution-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BotLessonDecision, BotRemovalPreview, DeviceBotBinding } from "@amo-studio/protocol";
import { isDeepStrictEqual } from "node:util";
import { supportsFast, acceptsBotMessages, activeWorkSession, botCanSeeProject, hasFormalReview, botWorkLoads, DEFAULT_BOT_PREFERENCES, TASK_DESCRIPTION_MAX, defaultBotPermission, inTurn, isCommon, type BotDestination, type BotGroup, type BotGroupPost, type BotInput, type BotItem, type BotLesson, type BotPeerKind, type BotPeerReplyStage, type BotPeerRequest, type BotPreferences, type BotRequest, type BotSidebarData, type Id, type NewSessionInput, type Session, type SessionItem, type StudioBot, type Task, type TaskResult } from "@amo-studio/protocol";
import { autoIntakeRules } from "./auto-intake.js";
import { Feature } from "../../core/feature.js";
import { BOT_CHAT_TURN, botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { planGuidance, readExecutionPlanMode } from "../../core/plan-guidance.js";
import { recordRole } from "../../core/role.js";
import { boundedText, DISABLED_FEATURES_KEY, handoffReference, HostError, isRemoteCopy, textPage, textPreview } from "../../core/shared.js";
import { pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { botExcerpt, groupHistory, type GroupContext } from "./message-context.js";
import { groupAskId, GroupCoordinations, parseCoordination, type DeviceGroupTurn } from "./group-coordination.js";
import type { ContinueGroupWork, GroupJobFacts, StartGroupWork } from "../botdata/group-dispatch.js";
import { availableTeam, chooseChair } from "./group-organizer.js";
import { latestGroupTopic, type GroupPostInput } from "@amo-studio/protocol";
import { groupScope, parseGroupPolicy } from "./group-policy.js";
import { clearDiscussions, directQuery, homeMemoryScope, privateRecall, projectRecall, rememberDiscussion } from "./recent.js";
import { shareableLesson } from "../../core/memory-privacy.js";
import { canRetainDelivery } from "../../store/topic-memory.js";
import { selectProjectNote } from "../botdata/data.js";
import { recordReferenceRead } from "../../store/communication.js";
import { assignmentContext, businessPreview, communicationEpoch, type CommunicationSpec } from "../../core/communication.js";
import { activeManagementTerm, leadBotUnavailable } from "../../core/bot-lead-access.js";
import type { DutyFeature } from "../duty/service.js";
import { createForkWorktree, forkGitOptions } from "../checkout/fork-worktree.js";
import { directTaskCwd, personalBotCheckout, rememberDirectWorktree, rollbackDirectCheckout } from "../checkout/registry.js";
import { resolveProjectWorktreeSettings } from "../checkout/settings.js";
import { currentOrderChat, isolatedOrderOwner, isOrderSession, isOrderWorker, orderWorkerSession } from "../../store/work-order-identity.js";
import { hasOpenBotOrders } from "../../store/work-order.js";
import { BotLeadStore, botRequestSourceKey, botWorkerOperationId, leadFingerprint } from "../../store/bot-leads.js";
import { assertBotsEnabled, assertBotTaskEnabled, botsEnabled, botInstructions, botPermission, enabledExecutorBot, isBotHome, isBotTask, taskExecutor, withProjectNote } from "../botdata/data.js";
import { TASK_CAPABILITY_GUIDANCE } from "../../guidance/task-capability.js";
import { newId } from "../../store/store.js";
import { GROUP_WORK_PREFIX, TASK_PARTICIPATION_PREFIX } from "../../store/kv-keys.js";
import { currentPractices, recordPractices } from "../botdata/experience.js";
import { assignmentIssue } from "../botdata/team-choice.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { liveBotExists } from "../../store/workspace-bots.js";
import { botMascotId, supportsBotMemory, supportsBotRuntime, supportsReadOnlyBotRuntime } from "@amo-studio/protocol";
import { botSkillPrompt, botSkillRefs, configuredBotSkills, readBotSkills, saveSharedBotSkills, sharedBotSkills } from "../botdata/skills.js";
import { BOT_MEMORY_SUMMARY, BOT_PROJECT_NOTE_MAX, ensureBotFiles, listBotNotes, listProjectNotes, projectNoteText, readBotFiles, readBotNote, readBotPurpose, readProjectNote, removeBotFiles, updateBotFiles, writeBotNote, writeProjectNote } from "../botdata/files.js";
import { clearBotMemorySources, memoryEvidence, memoryNoteError, organizeBotMemory, personalMemoryInput, visibleText } from "./memory.js";
import { BotSuggestions, clue, patrolClues, patrolIndex } from "./suggestions.js";
import { BotItems } from "./items.js";
import { BotWork } from "./work.js";
import { ChatCompletion } from "./chat-completion.js";
import { appendLines, BotLessons, lessonKey, lessonLines, localDay, noteKeys, noteRevision, noteRows, reviseNote } from "../botdata/lessons.js";
import { BotDeliveryStats, deliveryMembers, deliveryTotals } from "./stats.js";
import { BotTopicProposals } from "./proposals.js";
import { ChatRetention } from "./chat-retention.js";
import { ChatOperations } from "./chat-operations.js";
import type { BotDeliveryStat, BotLeadTerm, BotProjectNote, BotSkillRef, BotWorkStart, Workspace } from "@amo-studio/protocol";

interface BotRow {
  id: Id;
  data: string;
  task_id: Id | null;
  home_session_id: Id | null;
}

type GroupRequest = { groupId: Id; postId: Id };
type PatrolRef = { scope: string; promptLength: number };
type DirectOrigin = "desktop" | "device" | "answer";
type SavedRequest = BotRequest & { replyStamp?: string; group?: GroupRequest; groupContext?: GroupContext; planningWorkspace?: Id; direct?: true; directOrigin?: DirectOrigin; deviceBinding?:DeviceBotBinding; duty?: true; patrol?: PatrolRef; attachments?: Id[]; };
type WorkerTarget = { workspaceId: Id; topicId?: Id; title: string; commit?: string; text: string; link(task: Task): void };

interface RequestRow {
  data: string;
  session_id: Id | null;
  delivered: number;
}

function readRequest(row: RequestRow): SavedRequest {
  return { ...(JSON.parse(row.data) as SavedRequest), sessionId: row.session_id };
}

const inboxId = (id: Id) => `bot-request:${id}`;
const peerId = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const chatMessageId = (id: Id) => `bot-chat:${id}`;
const AVATAR_PREFIX = "data:image/png;base64,";
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function botAvatar(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string" && botMascotId(value)) return value;
  if (typeof value === "string" && value.startsWith(AVATAR_PREFIX) && value.length <= 96_000) {
    const payload = value.slice(AVATAR_PREFIX.length);
    const bytes = Buffer.from(payload, "base64");
    if (bytes.length >= 45 && bytes.subarray(0, 16).equals(PNG_HEADER) && bytes.toString("base64") === payload) {
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width === height && width >= 1 && width <= 128) return value;
    }
  }
  throw new HostError("bad_request", "头像格式无效，请重新选择图片。");
}
type DiscussionOrigin = import("./discussion.js").DiscussionOrigin;
type SavedPost = Pick<BotGroupPost, "id" | "text" | "images" | "targetIds" | "createdAt" | "author" | "rootPostId" | "mentionFromPostId" | "coordination" | "scope"> & { peer?: BotPeerRequest; sourceSessionId?: Id; automaticMention?: true; origin?: DiscussionOrigin; coordinationPending?: true; closedForDispatch?:true;
  autoRequest?: { mode: string; targets: Id[]; natural?: GroupPostInput["natural"] } };
type PostRow = { group_id: Id; data: string; dispatched: number };
const activeBot = "json_extract(data, '$.deletedAt') IS NULL";

function botName(value: unknown): string {
  const name = boundedText(value, "名称", 40);
  if (/[\r\n@\u0000]/u.test(name)) throw new HostError("bad_request", "Bot 名称不能包含控制字符或 @。");
  return name;
}

function botPreferences(value: unknown, previous?: BotPreferences): BotPreferences | undefined {
  if (value === undefined) return previous;
  const data = value as Partial<BotPreferences> | null;
  if (!data || typeof data.allowGroupAsk !== "boolean" || (data.inactiveDays !== 5 && data.inactiveDays !== 7 && data.inactiveDays !== 14)
      || (data.directWork !== undefined && typeof data.directWork !== "boolean")
      || (data.autonomousWork !== undefined && typeof data.autonomousWork !== "boolean")
      || (data.workProjectIds !== undefined && data.workProjectIds !== null && (!Array.isArray(data.workProjectIds) || data.workProjectIds.length > 500 || data.workProjectIds.some(id => typeof id !== "string" || !id || id.length > 200)))
      || (data.receiveMessages !== undefined && typeof data.receiveMessages !== "boolean")
      || (data.allowPlaneIntake !== undefined && typeof data.allowPlaneIntake !== "boolean")
      || (data.allowPeerCollaboration !== undefined && typeof data.allowPeerCollaboration !== "boolean")
      || (data.manualAssignmentOnly !== undefined && typeof data.manualAssignmentOnly !== "boolean")
      || !data.notifications || typeof data.notifications.approval !== "boolean" || typeof data.notifications.completed !== "boolean" || typeof data.notifications.failed !== "boolean") {
    throw new HostError("bad_request", "请检查 Bot 的接收、访问、自动化和通知设置。");
  }
  const receiveMessages = data.receiveMessages ?? previous?.receiveMessages;
  const autonomousWork = data.autonomousWork ?? previous?.autonomousWork;
  const directWork = data.directWork ?? previous?.directWork;
  const workProjectIds = data.workProjectIds === undefined ? previous?.workProjectIds : data.workProjectIds;
  const allowPlaneIntake = data.allowPlaneIntake ?? previous?.allowPlaneIntake;
  const planeConcurrency = data.planeConcurrency === undefined ? previous?.planeConcurrency : data.planeConcurrency;
  if (planeConcurrency !== undefined && (!Number.isSafeInteger(planeConcurrency) || planeConcurrency < 1)) {
    throw new HostError("bad_request", "同时执行工单数必须是正整数。");
  }
  return { allowGroupAsk: data.allowGroupAsk, allowPeerCollaboration: data.allowPeerCollaboration ?? previous?.allowPeerCollaboration ?? DEFAULT_BOT_PREFERENCES.allowPeerCollaboration,
    ...(receiveMessages !== undefined ? { receiveMessages } : {}),
    ...((data.manualAssignmentOnly ?? previous?.manualAssignmentOnly) ? { manualAssignmentOnly: true } : {}),
    ...(autonomousWork !== undefined ? { autonomousWork } : {}),
    ...(directWork !== undefined ? { directWork } : {}),
    ...(workProjectIds ? { workProjectIds: [...new Set(workProjectIds)] } : {}),
    ...(allowPlaneIntake !== undefined ? { allowPlaneIntake } : {}),
    ...(planeConcurrency !== undefined ? { planeConcurrency } : {}),
    ...autoIntakeRules(data.autoIntake === undefined ? previous?.autoIntake : data.autoIntake), inactiveDays: data.inactiveDays, notifications: {
    approval: data.notifications.approval, completed: data.notifications.completed, failed: data.notifications.failed,
  } };
}

/** Insertion-ordered cache with at most 64 entries: the oldest goes first. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  const oldest = map.keys().next().value;
  if (map.size >= 64 && oldest !== undefined) map.delete(oldest);
  map.set(key, value);
}

export class BotsFeature extends Feature<"attachments" | "tasks" | "sessions" | "duty" | "data"> {
  readonly operations=new ChatOperations(this.host,this);
  private readonly coordinations = new GroupCoordinations(this.host, this);
  readonly completion=new ChatCompletion(this.host,this);
  deviceInput?:(binding:DeviceBotBinding,botId:Id,sessionId?:Id)=>Extract<SessionItem,{type:"user"}>["queuedFromDevice"];
  deviceRoleChanged?:(botId:Id)=>void;
  startGroupWork?: StartGroupWork;
  continueGroupWork?: ContinueGroupWork;
  recognizeGroupDelivery?: (job:{groupId:Id;postId:Id;originalId:Id;stamp:string;device?:true})=>{resultVersion:number};
  groupJobFacts?: GroupJobFacts;
  groupAssignmentOptions?: (groupId:Id,workspaceId:Id)=>Map<Id,{purpose:string;read:boolean;write:boolean;stamp:string;mode?:string}>;
  personalWorkRoute?: (botId:Id,sessionId:Id,taskId:Id)=>{sessionId:Id;revision:string}|undefined;
  chatRevisionTarget?: (taskId:Id,resultId:Id)=>import("@amo-studio/protocol").DeliveryReturnTarget;
  requestChatRevision?: (taskId:Id,resultId:Id,revision:string,text:string,attachments:Id[],record:()=>void)=>TaskResult;
  recognizeDelivery?: (taskId:Id,resultId:Id,revision:string,record:()=>void)=>TaskResult;
  reopenPersonalWork?: (botId:Id,sessionId:Id,taskId:Id,resultId:Id,operationId:Id,request:string,reserve:()=>void)=>Promise<{queued:boolean}>;
  sendTaskReply?: (botId:Id,work:{rootId:Id;operationId:Id;revision:string;text:string},
    source:{attachments:Id[];chatReply:{sessionId:Id;requestId:Id;stamp:string}})=>Promise<{queued:boolean}>;
  readonly chatRetention = new ChatRetention(this.host, this);
  currentWorkAccepted: (task: Task, result: TaskResult, tasks: Task[]) => boolean = () => false;
  readonly work = new BotWork(this, {
    workflow: this.host,
    notify: item => this.publish({ type: "item.appended", item }),
    profile: id => this.requireProfile(id),
    append: (sessionId, input, beforeDispatch, responsibilityFollowUp) => this.f.sessions.sendMessage(sessionId, input.text, input.attachments, [], { fromPerson: true, purpose: "work", beforeDispatch, responsibilityFollowUp }),
    imageAvailable: id => this.imageAvailable(id),
    images: ids => this.f.attachments.messageImages(ids),
    latest: id => this.f.tasks.latestDelivery(id),
    accepted: (task, result, tasks) => this.currentWorkAccepted(task, result, tasks),
    projectHead: async id => (await forkGitOptions(this.requireWorkspace(id).path))?.head ?? null,
    create: (bot, input, record, beforeDispatch, personal) => this.f.tasks.createTask({
      ...(input.worktreeCommit && { worktree: { commit: input.worktreeCommit }, [personalBotCheckout]: true as const }),
      workspaceId: input.workspaceId, topicId: input.topicId, title: input.title, description: input.text.slice(0, TASK_DESCRIPTION_MAX), executorBotId: bot.id,
      firstSession: { profileId: bot.profileId, text: input.text, attachments: input.attachments, options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: bot.permission ?? undefined } },
    }, record, beforeDispatch, personal),
    resume: (bot, taskId, input) => this.resumeCommissionedWork(bot, taskId, input),
    log: message => this.log(message),
  });

  /**
   * A safe retry on the original commissioned card (2026-12-20, task 01.1): the kept first message goes to an existing
   * idle session, or a new session starts on the same card. Missing attachments and a running session are refused.
   */
  async resumeCommissionedWork(bot: StudioBot, taskId: Id, input: BotWorkStart & { worktreeCommit?: string }): Promise<{ sessionId: Id }> {
    const check = () => {
      this.work.assertProject(bot.id, input.workspaceId);
      const task = this.store.getTask(taskId);
      if (!task || task.archivedAt || task.workspaceId !== input.workspaceId || task.holderBot?.id !== bot.id || task.holderSwitch ||
        (task.topicId ?? undefined) !== input.topicId || task.topicId && this.store.getTopic(task.topicId)?.archivedAt)
        throw new HostError("conflict", "任务归属或权限已变化，请打开原卡核对。");
    };
    let images: Id[] = [];
    if (input.attachments?.length) {
      try {
        images = this.f.attachments.messageImages(input.attachments).map(a => {
          if (!existsSync(a.path)) throw new HostError("bad_request", "委托图片文件已丢失。");
          return a.id;
        });
      } catch (error) {
        if (error instanceof HostError && error.code === "bad_request") throw new HostError("bad_request", "委托中的图片已不存在，请重新上传图片后再交办。");
        throw error;
      }
    }
    const sessions = this.store.listSessions({ taskId }).filter(activeWorkSession);
    const mains = sessions.filter(s => s.kind === "main" && !s.parentId);
    if (mains.some(s => s.status === "running")) throw new HostError("conflict", "原卡已有会话在运行，请先核对原任务再决定。");
    const idle = mains.find(s => !this.store.hasWorkInput(s.id) && !this.store.findItems(s.id, "user", { delivery: "held" }, { limit: 1 }).length &&
      !this.store.findItems(s.id, "user", { delivery: "waiting" }, { limit: 1 }).length);
    if (idle) {
      if (input.worktreeCommit && !directTaskCwd(this.store, taskId, this.requireWorkspace(input.workspaceId), [idle]))
        throw new HostError("conflict", "原会话没有对应的工作树，未发送。");
      await this.f.sessions.sendMessage(idle.id, input.text, images, [], { purpose: "work", beforeDispatch: check });
      return { sessionId: idle.id };
    }
    const first = { profileId: bot.profileId, text: input.text,
      ...(images.length ? { attachments: images } : {}),
      options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: bot.permission ?? undefined } };
    if (input.worktreeCommit) {
      const workspace = this.requireWorkspace(input.workspaceId);
      const existing = directTaskCwd(this.store, taskId, workspace, mains);
      if (existing) return { sessionId: (await this.f.tasks.startSession({ taskId, topicId: null }, workspace, first, existing, check)).id };
      if (mains.length) throw new HostError("conflict", "无法确认原任务的工作树，请核对后再试。");
      const tree = await createForkWorktree(workspace.path, workspace.path, undefined, input.worktreeCommit, {
        store: this.store, settings: resolveProjectWorktreeSettings(this.store, workspace.id), promptHint: input.title,
      });
      try {
        check();
        rememberDirectWorktree(this.store, tree, workspace, taskId, "task");
        return { sessionId: (await this.f.tasks.startSession({ taskId, topicId: null }, workspace, first, tree.cwd, check)).id };
      } catch (err) {
        if (!this.store.listSessions({ taskId }).some(s => s.cwd === tree.cwd)) throw await rollbackDirectCheckout(this.store, tree, err);
        throw err;
      }
    }
    const session = await this.f.tasks.addSession(taskId, first, check);
    return { sessionId: session.id };
  }
  private readonly capabilityWarnings = new Map<Id, string>();
  private readonly pendingMembers = new Map<Id, NonNullable<Task["capabilityBots"]>>();
  private readonly pendingPractices = new Map<Id, import("@amo-studio/protocol").ExperienceRef[]>();
  private readonly turnSkills = new Map<string, { expires: number; result: Promise<ReturnType<typeof botSkillPrompt>> }>();
  /** The last resolution per chat context whose skill listing did not fail; used when a later listing fails. */
  private readonly settledSkills = new Map<string, ReturnType<typeof botSkillPrompt>>();
  private readonly memoryRuns = new Set<Id>();
  private readonly pendingOperations = new Map<Id, Promise<unknown>>();
  private readonly notified = new Set<Id>();
  private suggestionStore?: BotSuggestions;
  private itemStore?: BotItems;
  private lessonStore?: BotLessons;
  private statStore?: BotDeliveryStats;
  private proposalStore?: BotTopicProposals;
  onRequestSettled: (id: Id) => void = () => {};
  get suggestions(): BotSuggestions {
    return this.suggestionStore ??= new BotSuggestions(this.store, () => this.publish({ type: "bots.changed" }));
  }
  get items(): BotItems {
    return this.itemStore ??= new BotItems(this.store, () => this.publish({ type: "bots.changed" }));
  }
  get lessons(): BotLessons {
    return this.lessonStore ??= new BotLessons(this.store, () => this.publish({ type: "bots.changed" }));
  }
  get stats(): BotDeliveryStats {
    return this.statStore ??= new BotDeliveryStats(this.store, () => this.publish({ type: "bots.changed" }));
  }
  get topicProposals(): BotTopicProposals {
    return this.proposalStore ??= new BotTopicProposals(this.store, () => this.publish({ type: "bots.changed" }));
  }

  /** 交付统计 of every Bot not deleted, for 换持卡人 and the Bot home page. */
  deliveryStats(): { botId: Id; rows: BotDeliveryStat[] }[] {
    return this.stats.all(this.list().map((bot) => bot.id));
  }

  /**
   * One Bot's execution-card record in one project, for task_bots: totals and one line per channel, model and route
   * (plans 交付统计的口径: candidates are judged by Bot + 实际渠道和型号 + 路线). Lead terms are a different job, left out.
   */
  deliveryRecord(botId: Id, workspaceId: Id): { accepted: number; returned: number; byModel: { model: string; routeKey?: string; accepted: number; returned: number }[] } | undefined {
    const rows = this.stats.rows(botId).filter((row) => row.workspaceId === workspaceId && !row.lead);
    if (!rows.length) return undefined;
    const { accepted, returned } = deliveryTotals(rows);
    const byModel = rows.map((row) => ({ model: [row.profileId, row.model].filter(Boolean).join(" / ") || "未记录", ...(row.routeKey ? { routeKey: row.routeKey } : {}), accepted: row.accepted, returned: row.returned }));
    return { accepted, returned, byModel };
  }

  /** The Bot whose own local chat this is: suggestions and items are filed only from there, and only into that Bot's page. */
  private ownBot(sessionId: Id, what: string): Id {
    assertBotsEnabled(this.store);
    const session = this.requireSession(sessionId);
    if (session.archivedAt || session.kind !== "main" || isRemoteCopy(session) || !session.taskId) throw new HostError("read_only", `请在本机的 Bot 聊天里${what}。`);
    assertBotTaskEnabled(this.store, session.taskId);
    const row = this.store.db.prepare(`SELECT id FROM studio_bots WHERE task_id = ? AND ${activeBot}`).get(session.taskId) as { id: Id } | undefined;
    if (!row) throw new HostError("read_only", `只有 Bot 自己的聊天可以${what}。`);
    return row.id;
  }

  /** bot_suggest: only the Bot's own local chats file suggestions, and only into that Bot's home page. */
  suggest(sessionId: Id, raw: Record<string, unknown>) {
    if (!pluginEnabled(this.store, "automation")) throw new HostError("read_only", "机器人自动化已停用。");
    return this.suggestions.add(this.ownBot(sessionId, "提交建议"), sessionId, raw);
  }

  suggestionStatus(sessionId: Id, bot: unknown, ids: unknown) {
    assertBotsEnabled(this.store);
    const session = this.requireSession(sessionId);
    const task = session.taskId && this.store.getTask(session.taskId);
    const denied = () => new HostError("read_only", "只能在本机有效主会话核对本项目指定机器人的建议，机器人聊天只能核对自己的建议。请核对项目、机器人和当前权限，不要搜索数据库。");
    if (!task || task.remote || task.archivedAt || session.archivedAt || session.holderRetired || session.kind !== "main" ||
        session.parentId || session.writer === "archived" || isRemoteCopy(session) || session.workspaceId !== task.workspaceId) throw denied();
    assertBotTaskEnabled(this.store, task.id);
    if (session.botLeadTerm && !activeManagementTerm(this.store, session)) throw denied();
    const own = isBotTask(this.store, task.id) ? this.ownBot(sessionId, "核对建议") : undefined;
    if (own && !isBotHome(this.store, sessionId)) throw denied();
    const name = typeof bot === "string" ? bot.trim() : "";
    if (!name && !own) throw new HostError("bad_request", "请提供建议来源机器人的完整名称或 ID。");
    if (own && !name) return this.suggestions.status(own, ids);
    const rows = this.store.db.prepare("SELECT id, task_id FROM studio_bots WHERE (id = ? OR name_key = ?) AND " + activeBot).all(name, name.normalize("NFKC").toLowerCase());
    const target = rows.length === 1 ? rows[0] : undefined;
    if (!target || typeof target.id !== "string" || typeof target.task_id !== "string") throw denied();
    if (own) {
      if (target.id !== own) throw denied();
      return this.suggestions.status(own, ids);
    }
    const workspace = this.store.getWorkspace(task.workspaceId);
    const info = enabledExecutorBot(this.store, target.id);
    if (!workspace || info.workspaceId !== workspace.id || !botCanSeeProject({ id: target.id, preferences: info.preferences }, workspace)) throw denied();
    const actor = session.botLeadTerm?.botId ?? task.holderBot?.id;
    if (actor && !botCanSeeProject({ id: actor, preferences: enabledExecutorBot(this.store, actor).preferences }, workspace)) throw denied();
    return this.suggestions.status(target.id, ids, { taskId: target.task_id, workspaceId: workspace.id });
  }

  /**
   * bot_topic_propose (Bot 持卡 step 7): only a Bot's own local chat files one, for itself as the root lead. The project and
   * the Bot's standing are checked now so the Bot hears at once, and again when the person agrees.
   */
  proposeTopic(sessionId: Id, raw: Record<string, unknown>) {
    const botId = this.ownBot(sessionId, "提议开专题");
    const workspace = typeof raw.workspaceId === "string" ? this.store.getWorkspace(raw.workspaceId) : undefined;
    if (!workspace || isCommon(workspace)) throw new HostError("bad_request", "找不到这个项目。请在主聊天用 bot_work_find 查找项目，或请用户选择项目。");
    this.work.assertProject(botId, workspace.id);
    const unavailable = leadBotUnavailable(this.store, botId);
    if (unavailable) throw new HostError("read_only", unavailable);
    const fields = this.topicProposals.fields(raw, workspace);
    const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
    return this.topicProposals.add(botId, sessionId, turn?.type === "turn" && turn.state === "running" ? turn.id : undefined, fields);
  }

  /** The proposals filed in one Bot chat, for the cards under its replies. */
  sessionTopicProposals(sessionId: Id) {
    const session = this.requireSession(sessionId);
    const row = session.taskId ? this.store.db.prepare(`SELECT id FROM studio_bots WHERE task_id = ? AND ${activeBot}`).get(session.taskId) as { id: Id } | undefined : undefined;
    return row ? this.topicProposals.forSession(row.id, session.id) : [];
  }

  /** bot_item_add / bot_item_set / bot_item_list: a Bot keeps only its own items. */
  addItem(sessionId: Id, raw: Record<string, unknown>) {
    return this.items.add(this.ownBot(sessionId, "记事项"), sessionId, raw);
  }
  setItem(sessionId: Id, raw: Record<string, unknown>) {
    return this.items.set(this.ownBot(sessionId, "改事项"), raw);
  }
  listItems(sessionId: Id) {
    return this.items.list(this.ownBot(sessionId, "看事项"));
  }

  /**
   * The person answers an item that waits on them (2026-12-10). The answer goes to the chat that keeps the item (the home
   * chat when that one is no longer a usable chat of this Bot) as the person's own message, and only once it is there is it
   * recorded on the item: a failed send leaves the item waiting, and sending the same answer again reuses the same message.
   */
  async answerItem(botId: Id, itemId: Id, raw: Record<string, unknown>): Promise<BotItem> {
    const bot = this.bot(botId);
    assertBotsEnabled(this.store);
    if (!bot.enabled) throw new HostError("conflict", `「${bot.name}」已暂停，先继续它再回答。`);
    const { item, text: answer } = this.items.answerable(bot.id, itemId, raw);
    const chat = item.sessionId ? this.store.getSession(item.sessionId) : undefined;
    const usable = chat && !chat.archivedAt && chat.kind === "main" && !isRemoteCopy(chat) && chat.taskId === bot.taskId && supportsBotRuntime(chat.runtime);
    const text = [`【事项 #${item.number} 我的回答】${item.title}`, ...(item.ask ? [`问题：${item.ask.question}`] : []), `回答：${answer}`,
      `按回答接着做，并用 bot_item_set 更新事项 #${item.number}。`].join("\n");
    const id = `item-answer-${createHash("sha256").update(JSON.stringify([item.id, item.version, answer])).digest("hex").slice(0, 40)}`;
    const request = await this.request(bot.id, { id, destination: usable ? { sessionId: chat.id } : "home", text }, false, undefined, undefined, "answer");
    if (request.status === "failed") throw new HostError("conflict", `没能把回答送到「${bot.name}」：${request.result ?? "未知原因"}。事项仍在等你回答，可以再试一次。`);
    return this.items.answer(bot.id, item.id, answer);
  }

  list(): StudioBot[] {
    return this.botRows().map((row) => this.readBot(row, true));
  }

  /** A work-card refresh only needs roster settings, never the contents of private memory files. */
  groupRoster(group: BotGroup): StudioBot[] {
    return group.memberIds.flatMap(id => {
      const row = this.botRow(id);
      if (!row) return [];
      const bot = JSON.parse(row.data) as BotInput;
      return acceptsBotMessages(bot) ? [{ ...bot, id, taskId: row.task_id, homeSessionId: row.home_session_id }] : [];
    });
  }

  folderRoster(): Array<{ id: string; name: string }> {
    return this.store.db.prepare(`SELECT id, json_extract(data, '$.name') AS name FROM studio_bots WHERE ${activeBot} ORDER BY name_key`).all() as Array<{ id: string; name: string }>;
  }

  private botRows(): BotRow[] {
    return this.store.db.prepare(`SELECT * FROM studio_bots WHERE ${activeBot} ORDER BY name_key`).all() as unknown as BotRow[];
  }

  private readBot(row: BotRow, listOnly = false): StudioBot {
    const data = JSON.parse(row.data) as BotInput;
    let content: BotInput;
    try { content = readBotFiles(this.store, row.id, data); }
    catch (error) {
      // Keep the roster accessible if one Bot has a broken local file. Opening or saving it still reports the file error.
      if (!listOnly) throw error;
      content = data;
    }
    return { ...content, id: row.id, taskId: row.task_id, homeSessionId: row.home_session_id };
  }

  sidebar(botId?: Id): BotSidebarData {
    const latest = this.store.db.prepare(`SELECT b.id, (
      SELECT substr(json_extract(i.body, '$.markdown'), 1, 180)
      FROM sessions s JOIN items i ON i.session_id = s.id
      WHERE s.task_id = b.task_id AND s.kind = 'main' AND s.archived_at IS NULL AND i.type = 'agent'
      ORDER BY i.created_at DESC, i.seq DESC LIMIT 1
    ) AS preview FROM studio_bots b WHERE b.task_id IS NOT NULL AND ${activeBot}`).all() as { id: Id; preview: string | null }[];
    const workers = this.store.db.prepare(`SELECT r.bot_id AS botId, w.task_id AS taskId
      FROM studio_bot_workers w JOIN studio_bot_requests r ON r.id = w.request_id`).all() as BotSidebarData["workers"];
    const previews = Object.fromEntries(latest.flatMap(({ id, preview }) => preview ? [[id, preview.replace(/\s+/gu, " ").trim()]] : []));
    const botIds = this.store.db.prepare(`SELECT id FROM studio_bots WHERE ${activeBot}`).all() as { id: Id }[];
    const suggestions: NonNullable<BotSidebarData["suggestions"]> = {};
    for (const { id } of botIds) {
      const open = this.suggestions.list(id);
      if (open.length) suggestions[id] = { count: open.length, latestTitle: open[0]!.title };
    }
    const workUpdates = Object.fromEntries(botIds.flatMap(({ id }) => {
      const count = this.work.updates(id);
      return count ? [[id, count]] : [];
    }));
    const patrols = Object.fromEntries((this.store.db.prepare(`SELECT r.session_id, r.bot_id FROM studio_bot_requests r JOIN sessions s ON s.id = r.session_id
      WHERE s.status = 'running' AND json_extract(r.data, '$.duty') = 1`).all() as { session_id: Id; bot_id: Id }[]).map(row => [row.session_id, row.bot_id]));
    if (!botId) return { previews, workers, suggestions, workUpdates, patrols, watchedTaskIds: this.work.watchedTaskIds(), following: this.work.followingCounts(),
      work: this.work.directory(botIds.map(b => b.id)) };
    const taskId = this.botRow(botId)?.task_id;
    const chats = !taskId ? [] : this.store.db.prepare(`SELECT s.id, (
      SELECT substr(CASE WHEN i.type = 'agent' THEN json_extract(i.body, '$.markdown') ELSE json_extract(i.body, '$.text') END, 1, 180)
      FROM items i WHERE i.session_id = s.id AND (i.type = 'agent' AND length(json_extract(i.body, '$.markdown')) > 0
        OR i.type = 'user' AND coalesce(json_extract(i.body, '$.queueCancelled'), 0) = 0)
      ORDER BY i.seq DESC LIMIT 1
    ) AS preview FROM sessions s
      WHERE s.task_id = ? AND s.kind = 'main' AND s.parent_id IS NULL ORDER BY s.updated_at DESC LIMIT 100`).all(taskId) as { id: Id; preview: string | null }[];
    const chatPreviews = Object.fromEntries(chats.flatMap(({ id, preview }) => preview ? [[id, preview.replace(/\s+/gu, " ").trim()]] : []));
    return { previews, workers, chatPreviews, suggestions, workUpdates, patrols, chatRetention: this.chatRetention.list(botId) };
  }

  bot(id: Id): StudioBot {
    const bot = this.findBot(id);
    if (!bot) throw new HostError("not_found", "找不到这个 Bot。");
    return bot;
  }

  private findBot(id: Id): StudioBot | undefined {
    const row = this.botRow(id);
    return row && this.readBot(row);
  }

  private botRow(id: Id): BotRow | undefined {
    return this.store.db.prepare(`SELECT * FROM studio_bots WHERE id = ? AND ${activeBot}`).get(id) as unknown as BotRow | undefined;
  }

  files(id: Id) {
    const folder = ensureBotFiles(this.store, id, this.bot(id));
    return { folder, notes: listBotNotes(folder) };
  }

  note(id: Id, name: string) { return { text: readBotNote(this.files(id).folder, name) }; }

  saveNote(id: Id, name: string, raw: Record<string, unknown>) {
    if (typeof raw.expected !== "string" && raw.expected !== null) throw new HostError("bad_request", "请先打开记忆文件再保存。");
    if (name === BOT_MEMORY_SUMMARY) throw new HostError("read_only", "这是旧版整理记录。可在 MEMORY.md 中编辑长期记忆。");
    writeBotNote(this.files(id).folder, name, raw.text, raw.expected);
    this.publish({ type: "bot-files.changed", botId: id });
    return this.files(id);
  }

  /** 工程笔记 (Bot 持卡 step 5b, 2026-12-11): one per project the Bot learned something in, `projects/<workspaceId>.md`. */
  projectNotes(id: Id): BotProjectNote[] {
    const folder = this.files(id).folder;
    return listProjectNotes(folder).map((workspaceId) => {
      let length = 0;
      try { length = readProjectNote(folder, workspaceId)?.length ?? 0; } catch { /* listed anyway; opening it says what is wrong */ }
      return { workspaceId, name: this.store.getWorkspace(workspaceId)?.name ?? null, length };
    });
  }

  projectNote(id: Id, workspaceId: string) {
    const text = readProjectNote(this.files(id).folder, workspaceId);
    if (text === undefined) throw new HostError("not_found", "这份工程笔记已不存在。");
    return { text };
  }

  saveProjectNote(id: Id, workspaceId: string, raw: Record<string, unknown>) {
    if (typeof raw.expected !== "string" && raw.expected !== null) throw new HostError("bad_request", "请先打开工程笔记再保存。");
    // A new note only for a project that exists; an existing one stays editable after its project is removed.
    if (raw.expected === null && !this.store.getWorkspace(workspaceId)) throw new HostError("not_found", "找不到这个工程。");
    writeProjectNote(this.files(id).folder, workspaceId, raw.text, raw.expected);
    this.publish({ type: "bot-files.changed", botId: id });
    return this.projectNotes(id);
  }

  /**
   * An accepted delivery's lessons (Bot 持卡 step 5b, 2026-12-11; plans/bot-card-holder.md 跨工程的经验). The project
   * part is appended to the submitting Bot's note for the card's project, the general part waits in 待确认经验. Called
   * once the acceptance is committed; it runs to the end before the next acceptance, so one Bot's notes are appended in
   * acceptance order. A note that is full or was changed while writing keeps the lesson in 待确认经验 with the reason.
   */
  acceptedLessons(task: Task, result: TaskResult): void {
    if (!pluginEnabled(this.store, "memory") || !canRetainDelivery(this.store.db,task.topicId,result)) return;
    for (const id of deliveryMembers(result)) {
      try { this.acceptMemberLessons(id, task, result); }
      catch (error) { this.log(`delivery lessons ${result.id} for ${id}: ${String(error)}`); }
    }
  }

  private acceptMemberLessons(botId: Id, task: Task, result: TaskResult): void {
    const lessons = result.lessons;
    if (!lessons || !liveBotExists(this.store, botId)) return;
    const source = { taskId: task.id, taskTitle: task.title, resultId: result.id };
    const project = shareableLesson(lessons.project) && this.lessons.automaticProjectLesson(botId, task.workspaceId, lessons.project);
    if (project) {
      let reason: string | undefined;
      try { this.writeProjectLesson(botId, task.workspaceId, task.title, project); }
      catch (error) { reason = error instanceof HostError ? error.message : "写入工程笔记时出错。"; }
      if (reason) this.lessons.add(botId, { kind: "project", text: project, workspaceIds: [task.workspaceId], reason, ...source });
    }
    const personal = lessons.specialties?.find(entry => entry.botId === botId)?.text;
    const general = [lessons.general, personal].filter(shareableLesson).join("\n");
    if (general) this.lessons.add(botId, { kind: "general", text: general, workspaceIds: [task.workspaceId], ...source });
  }

  private lessonPreview(bot: StudioBot, lesson: BotLesson) {
    if (!shareableLesson(lesson.text)) throw new HostError("read_only","这条经验含留存限制或敏感内容，不能写入笔记。");
    const ids = lesson.workspaceIds ?? [];
    if (lesson.kind === "project" && !ids.length) throw new HostError("conflict", "缺少来源工程，请检查原任务。");
    for (const id of ids) if (!isCommon(this.store.getWorkspace(id))) this.work.assertProject(bot.id, id);
    const before = lesson.kind === "project" ? readProjectNote(this.files(bot.id).folder, ids[0]!) ?? null : bot.memory;
    const revision = createHash("sha256").update(JSON.stringify([lesson.id, before])).digest("hex");
    const safe=new Set(visibleText(before??"").split(/\r?\n/u).map(line=>line.trim()));
    const existingNotes=noteRows(before??"").filter(row=>safe.has(row.line.trim()) && shareableLesson(row.line) && row.line.length<=600 && shareableLesson(row.source) && visibleText(row.source)===row.source).slice(-40);
    return { before, revision, existingNotes };
  }

  previewLessons(id: Id): BotLesson[] {
    const bot = this.bot(id);
    return this.lessons.list(id).map(lesson => {
      try {
        const { revision, existingNotes } = this.lessonPreview(bot, lesson);
        return { ...lesson, revision, existingNotes };
      }
      catch { return { ...lesson, text: "", taskTitle: undefined, workspaceIds: undefined, reason: undefined, unavailable: "来源工程不可用或笔记无法读取，请检查权限和文件。" }; }
    });
  }

  settleLesson(id: Id, lessonId: Id, action: string, decision?: BotLessonDecision): BotLesson {
    const bot = this.bot(id);
    return this.lessons.settle(id, lessonId, action, (lesson) => {
      const { before, existingNotes, revision } = this.lessonPreview(bot, lesson);
      if (decision && decision.revision !== revision) throw new HostError("conflict", "笔记已变化，已刷新差异，请重新确认。");
      const resolve = decision?.resolution;
      const selected=resolve==="replace" ? existingNotes.find(row=>row.number===decision?.replaceLine) : undefined;
      if (resolve==="replace" && !selected || decision?.replaceLine!==undefined && !selected)
        throw new HostError("conflict", "请核对并选择要替换的原记录。");
      let text = lesson.text;
      if (lesson.kind === "promote") {
        const clean = decision?.generalText;
        if (typeof clean !== "string" || !clean.trim() || clean.length > 2000 || /[\\/\r\n]|[a-z]:|密码|密钥|令牌|token|api[_ -]?key|https?:/iu.test(clean) ||
          this.store.listWorkspaces().some(w => !w.builtin && w.name && clean.toLowerCase().includes(w.name.toLowerCase())))
          throw new HostError("bad_request", "请单独确认通用内容，移除项目名称、路径、凭据和私有信息。");
        text = clean.trim();
      }
      if (lesson.kind === "project") this.writeProjectLesson(id, lesson.workspaceIds![0]!, lesson.taskTitle ?? "交付经验", text, selected?.number, before);
      else this.writeMemoryLesson(bot, text, selected?.number);
      if (selected) this.store.setKv("bots.lessonHistory:" + id + ":" + lessonId,
        JSON.stringify({ lesson, replaced:selected, revision, resolve, text, at: new Date().toISOString() }));
    });
  }

  private writeProjectLesson(botId: Id, workspaceId: Id, title: string, text: string, replaceLine?: number, expected?: string | null): void {
    // A local lead without a project still has a note in the built-in common workspace.
    if (!isCommon(this.store.getWorkspace(workspaceId))) this.work.assertProject(botId, workspaceId);
    const folder = this.files(botId).folder;
    const before = expected === undefined ? readProjectNote(folder, workspaceId) ?? null : expected;
    const base = reviseNote(before ?? "", replaceLine);
    const { after, added } = appendLines(base, `## 「${clue(title, 80)}」· ${localDay()}`, lessonLines(text));
    if (!added.length && base === (before ?? "")) return;
    if (after.length > BOT_PROJECT_NOTE_MAX) throw new HostError("conflict", "工程笔记已满，请先整理再写入。");
    writeProjectNote(folder, workspaceId, after, before);
    this.publish({ type: "bot-files.changed", botId });
    if (pluginEnabled(this.store, "memory")) this.suggestPromotions(botId, folder, workspaceId, added);
  }

  /** A line now in two or more of the Bot's project notes, and not yet in MEMORY.md, is suggested for 通用经验. */
  private suggestPromotions(botId: Id, folder: string, workspaceId: Id, added: readonly string[]): void {
    const memory = noteKeys(this.bot(botId).memory);
    const others: Array<[Id, Set<string>]> = [];
    for (const id of listProjectNotes(folder)) {
      if (id === workspaceId) continue;
      try { others.push([id, noteKeys(readProjectNote(folder, id) ?? "")]); } catch { /* an unreadable note is only skipped here */ }
    }
    for (const line of added) {
      const key = lessonKey(line);
      const found = others.filter(([, keys]) => keys.has(key)).map(([id]) => id);
      if (found.length && !memory.has(key)) this.lessons.add(botId, { kind: "promote", text: line, workspaceIds: [workspaceId, ...found] });
    }
  }

  saveHomeMemory(sessionId: Id, note: string, evidence: string, replace?: { revision:string; line:number }) {
    const { bot: owner, message } = this.work.caller(sessionId);
    const bot = this.bot(owner.id), session = this.requireSession(sessionId);
    const [turn] = this.store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
    const item = this.store.getItem(message.id);
    // Some runtimes only supply native turn ids for bot letters. The latest delivered direct item and its
    // quoted evidence still bind this call to the person in the active home session.
    if (!homeMemoryScope(this.store,bot,session) || personalChatContact(this.store,sessionId)?.id !== bot.id ||
      !inTurn(session.status) || turn?.type !== "turn" || turn.state !== "running" || item?.type !== "user" ||
      item.raw?.turnId && item.raw.turnId !== turn.turnId)
      throw new HostError("read_only", "只能依据当前主聊天中本人正在处理的原话保存记忆。");
    if (!memoryEvidence(personalMemoryInput(this.store,item),evidence))
      throw new HostError("read_only","本条消息含留存限制，或未核实保存依据，未写入长期记忆。其他工作可照常处理。");
    const error = memoryNoteError(note);
    if (error) throw new HostError("bad_request", error);
    if (replace && noteRevision(bot.memory)!==replace.revision) throw new HostError("conflict","长期记忆已变化，请重新查阅要替换的记录。");
    const exists = !replace && noteKeys(bot.memory).has(lessonKey(note));
    if (!exists) this.writeMemoryLesson(bot, note, replace?.line, true);
    if (!noteKeys(this.bot(bot.id).memory).has(lessonKey(note))) throw new HostError("conflict", "写入后未能核实长期记忆，请打开档案核对。");
    if (!exists) {
      const receipt = this.store.appendItem({ id: newId("i-memory"), sessionId, type: "notice", key: "bot-memory", level: "info",
        message: (replace ? "已更新当前机器人的长期记忆 · " : "已保存到当前机器人的长期记忆 · ") + note, createdAt: new Date().toISOString() });
      this.publish({ type: "item.appended", item: receipt });
    }
    return { saved: true, alreadySaved: exists, note, ...(replace && {replaced:true}) };
  }

  private writeMemoryLesson(current: StudioBot, text: string, replaceLine?: number, explicit = false): void {
    const id = current.id;
    const base = reviseNote(current.memory, replaceLine);
    const { after, added } = appendLines(base, (explicit ? "## 本人指定 · " : "## 待确认经验 · ") + localDay(), lessonLines(text));
    if (!added.length && base === current.memory) return;
    if (after.length > 32_000) throw new HostError("conflict", "MEMORY.md 空间不足，请先整理再写入。");
    updateBotFiles(this.store, id, { ...current, memory: after }, current, () => this.store.transaction(() => {
      this.store.db.prepare("UPDATE studio_bots SET data = json_set(data, '$.memory', ?) WHERE id = ?").run(after, id);
    }));
    this.publish({ type: "bot-files.changed", botId: id });
    this.publish({ type: "bots.changed" });
  }


  private patrolScope(bot: StudioBot) {
    const project = bot.workspaceId ? this.store.getWorkspace(bot.workspaceId) : undefined;
    if (!bot.enabled || bot.preferences?.autonomousWork === false || !pluginEnabled(this.store,"automation") ||
        bot.workspaceId && (!project || !botCanSeeProject(bot,project))) return;
    // Orders may belong to a project other than the default Git directory.
    const visible = this.store.listWorkspaces().filter(w=>botCanSeeProject(bot,w)).map(w=>w.id).sort();
    return peerId(bot.id, JSON.stringify([bot.workspaceId, project?.path, bot.preferences?.workProjectIds, visible]));
  }

  private checkPatrol(request: SavedRequest, session: Session) {
    const bot = this.bot(request.botId);
    if (!request.duty || !request.patrol || request.destination !== "new" || request.sourceSessionId || bot.taskId !== session.taskId ||
        request.sessionId !== session.id || !this.localPeerTask(session.taskId) || session.archivedAt || isRemoteCopy(session) ||
        session.writer !== "workbench" || session.kind !== "main" || request.patrol.scope !== this.patrolScope(bot) ||
        (bot.workspaceId ? session.workspaceId !== bot.workspaceId : !isCommon(this.requireLiveWorkspace(session.workspaceId))))
      throw new HostError("read_only", "巡视会话、项目或自主工作授权已变化。");
  }

  dutyJob(): NonNullable<DutyFeature["botJob"]> {
    return {
      check: (id) => { this.bot(id); },
      memorySupported: (id) => {
        const row = this.botRow(id);
        const profileId = row && (JSON.parse(row.data) as BotInput).profileId;
        return supportsBotMemory(this.profiles.find((profile) => profile.id === profileId && !profile.unavailable)?.runtime);
      },
      run: async (action, run, signal) => {
        if (!botsEnabled(this.store)) return { ok: true, skipped: true, summary: "Bots 已关闭。" };
        const bot = this.findBot(action.botId);
        if (!bot) return { ok: true, skipped: true, summary: "Bot 已删除。" };
        if (!bot.enabled) return { ok: true, skipped: true, summary: "Bot 已停用。" };
        if (action.job === "memory") {
          if (this.memoryRuns.has(bot.id)) return { ok: true, skipped: true, summary: "这个 Bot 正在整理记忆。" };
          this.memoryRuns.add(bot.id);
          try {
            const result = await organizeBotMemory(this.store, bot, run.startedAt, signal, (input) => {
              if (!this.runtime.replyOnly) throw new Error("这个模型渠道暂不支持记忆整理。");
              return this.runtime.replyOnly(input);
            }, () => botsEnabled(this.store) ? this.findBot(bot.id) : undefined);
            if (result.added) {
              this.publish({ type: "bots.changed" });
              this.publish({ type: "bot-files.changed", botId: bot.id });
            }
            return result;
          } finally {
            this.memoryRuns.delete(bot.id);
          }
        }
        return withPluginWork(this.store, "automation", async () => {
          if (bot.preferences?.autonomousWork === false) return { ok: true, skipped: true, summary: "自主工作已关闭。" };
          const work = this.work.board(bot.id);
          if (work.load.running > 0) return { ok: true, skipped: true, summary: "正在执行已交办的任务，本次巡视暂缓。" };
          const id = createHash("sha256").update(`${run.itemId}:${run.startedAt}`).digest("hex");
          // 主动发现待办 (2026-12-10): the 巡视 starts from what the Host already knows is open, and files findings with bot_suggest.
          // A damaged item record costs only the items' lines, not the other clues.
          let items: BotItem[] = [];
          try { items = this.items.list(bot.id); } catch (error) { this.log(`Bot patrol items for ${bot.id} skipped: ${String(error)}`); }
          const scope = this.patrolScope(bot);
          if (!scope) return { ok:true, skipped:true, summary:"默认项目或自主工作授权已变化，本次巡视未启动。" };
          const authorized = () => {
            signal.throwIfAborted();
            const current = this.findBot(bot.id);
            return botsEnabled(this.store) && !!current && this.patrolScope(current) === scope;
          };
          const clues = await patrolClues(this.store, bot, { ...this.suggestions.titles(bot.id), items, work: work.cards }, 20_000 - action.prompt.length - 2, authorized);
          if (!authorized())
            return { ok: true, skipped: true, summary: "默认项目或自主工作授权已变化，本次巡视未启动。" };
          const prompt = action.prompt.trim();
          const request = await this.request(bot.id, { id, destination: "new", text: clues ? `${prompt}\n\n${clues}` : prompt }, false, undefined, undefined, false, undefined, { scope, promptLength:prompt.length });
          if (request.status === "failed" || !request.sessionId) return { ok: false, summary: request.result ?? "未能启动 Bot。" };
          return { ok: true, summary: `已派给「${bot.name}」`, sessionId: request.sessionId, taskId: request.taskId };
        });
      },
    };
  }

  updateSettings(input: Record<string, unknown>, id: Id): Promise<StudioBot> {
    return this.serial(id, async () => {
      const saved = this.save(input, id);
      if (saved.homeSessionId && this.store.getSession(saved.homeSessionId)) await this.f.sessions.syncHomeModel(saved.homeSessionId);
      return saved;
    });
  }

  canCreateFromSession(sessionId: Id): boolean {
    const session = this.store.getSession(sessionId);
    if (!session?.taskId || session.archivedAt || session.kind !== "main" || session.writer !== "workbench" || session.botLeadTerm || isRemoteCopy(session)) return false;
    const task = this.store.getTask(session.taskId);
    return !!task && !task.lead && !task.managerTaskId && !task.holderBot && !isBotTask(this.store, task.id) && this.localPeerTask(task.id);
  }

  async createFromSession(sessionId: Id, args: Record<string, unknown>) {
    const check = () => {
      if (!this.canCreateFromSession(sessionId)) throw new HostError("read_only", "只能在本机独立任务的主会话里新建机器人。");
      assertBotsEnabled(this.store);
    };
    check();
    const session = this.store.getSession(sessionId)!;
    const name = botName(args.name);
    const purpose = boundedText(args.purpose, "职责", 8000);
    const { profileId, model } = typeof args.model === "string"
      ? await this.f.sessions.modelByRef(args.model, { defaultProfileId: session.profileId, pinDefault: true })
      : { profileId: session.profileId, model: undefined };
    const profile = this.requireProfile(profileId);
    if (profile.hidden || profile.unavailable || !supportsBotRuntime(profile.runtime)) throw new HostError("bad_request", "请选择可用的机器人渠道。");
    if (defaultBotPermission(profile.runtime) === "full-access") throw new HostError("bad_request", "该渠道默认允许完全访问，请在机器人设置中手动确认创建。");
    const effort = typeof args.effort === "string" ? await this.f.sessions.effortFor(profileId, model, args.effort) : null;
    const fast = typeof args.fast === "boolean" ? args.fast : null;
    if (fast && !(await this.f.sessions.modelOption(profileId, model))?.fast) throw new HostError("bad_request", "无法确认该型号支持快速模式。");
    const permission = args.permission === "read-only" ? modelExecution("read-only", profile.runtime)?.permission : defaultBotPermission(profile.runtime);
    if (!permission || args.permission !== undefined && args.permission !== "read-only") {
      throw new HostError("bad_request", "当前渠道无法按要求只读执行，请选择支持只读的渠道。");
    }

    // The model lookup can yield. Recheck access and resolve retries in the same synchronous turn as save.
    check();
    const row = this.store.db.prepare("SELECT id FROM studio_bots WHERE name_key = ?").get(name.normalize("NFKC").toLowerCase()) as { id: Id } | undefined;
    const existing = row && this.bot(row.id);
    if (args.currentProject && args.project !== undefined) throw new HostError("bad_request", "当前项目和指定项目只能选一个。");
    const projects = this.store.listWorkspaces().filter(w => !w.archivedAt && !isCommon(w));
    const resolve = (ref: string) => {
      const byId = projects.find(w => w.id === ref);
      const matches = byId ? [byId] : projects.filter(w => w.name === ref);
      if (matches.length !== 1) throw new HostError("bad_request", "项目不存在、已归档或重名，请从 project_context 选择有效项目 ID。");
      const project = matches[0]!;
      if (!botCanSeeProject({ id: existing?.id ?? "" }, project)) throw new HostError("read_only", "项目「" + project.name + "」未授权此机器人，未更改项目名单。");
      return project.id;
    };
    const workspaceId = typeof args.project === "string" ? resolve(args.project) : args.currentProject === true ? session.workspaceId : null;
    if (args.currentProject && !workspaceId) throw new HostError("bad_request", "当前会话没有可用的默认项目。");
    if (args.currentProject && workspaceId && !isCommon(this.requireLiveWorkspace(workspaceId))) resolve(workspaceId);
    const workProjectIds = Array.isArray(args.workProjects) ? [...new Set(args.workProjects.map(resolve))].sort() : undefined;
    if (workspaceId && workProjectIds && !workProjectIds.includes(workspaceId)) throw new HostError("bad_request", "工作范围必须包含默认项目。");
    if (existing && (existing.purpose !== purpose || existing.profileId !== profileId || existing.model !== (model ?? null) ||
        existing.effort !== effort || existing.fast !== fast || existing.workspaceId !== workspaceId || !existing.enabled ||
        !isDeepStrictEqual(existing.preferences?.workProjectIds?.slice().sort(), workProjectIds) ||
        existing.permission !== permission)) {
      throw new HostError("conflict", `已有同名机器人「${existing.name}」（${existing.id}），配置不同，未覆盖。请先核对个人档案。`);
    }
    const preferences = workProjectIds && { ...DEFAULT_BOT_PREFERENCES, workProjectIds };
    const bot = existing ?? this.save({ name, purpose, profileId, model, effort, fast, workspaceId, preferences, memory: "", permission, enabled: true });
    return { status: existing ? "existing" : "created", id: bot.id, name: bot.name, profileId: bot.profileId, channel: profile.label,
      ...(workProjectIds ? { workProjectIds: bot.preferences?.workProjectIds } : {}),
      model: bot.model, effort: bot.effort, fast: bot.fast, permission: bot.permission, workspaceId: bot.workspaceId, enabled: bot.enabled };
  }

  save(input: Record<string, unknown>, id?: Id, onCreated?:(botId:Id)=>void): StudioBot {
    if (!id) assertBotsEnabled(this.store);
    const previous = id ? this.bot(id) : undefined;
    const expected = input.expectedFiles as Partial<Pick<BotInput, "purpose" | "memory">> | null | undefined;
    let fields = input;
    if (previous && Object.hasOwn(input, "changes")) {
      if (!input.changes || typeof input.changes !== "object" || Array.isArray(input.changes)) throw new HostError("bad_request", "Bot 设置改动无效。");
      fields = input.changes as Record<string, unknown>;
      // Check the draft against the current Bot inside updateSettings' queue, before writing either Markdown file.
      if (Object.hasOwn(fields, "skills") && input.expectedSkills !== undefined && !isDeepStrictEqual(input.expectedSkills, {
        profileId: previous.profileId, workspaceId: previous.workspaceId, skills: previous.skills ?? [],
      })) {
        throw new HostError("conflict", "机器人的项目、渠道或技能已变化。请重新打开成长工坊，核对后再保存。");
      }
      for (const [field, name] of [["purpose", "SOUL.md"], ["memory", "MEMORY.md"]] as const) {
        if (Object.hasOwn(fields, field) && expected?.[field] !== previous[field]) {
          // A new section appended while the editor was open is independent of the edited prefix.
          // Replacements and same-line edits still require an explicit conflict resolution.
          if (field === "memory" && typeof expected?.memory === "string" && typeof fields.memory === "string") {
            const base = expected.memory;
            const added = previous.memory.slice(base.length);
            if (previous.memory.startsWith(base) && added.trim() && (!base || base.endsWith("\n") || /^\r?\n/.test(added))) {
              const draft = fields.memory.trimEnd();
              fields = { ...fields, memory: draft.endsWith(added.trimEnd()) ? draft : draft + (draft && !/^\r?\n/.test(added) ? "\n" : "") + added };
              continue;
            }
          }
          throw new HostError("conflict", `${name} 已在其他地方修改。可以复制这次编辑的文字，再放弃未保存的改动。`);
        }
      }
    } else if (expected !== undefined && (!expected || !previous || expected.purpose !== previous.purpose || expected.memory !== previous.memory)) {
      throw new HostError("conflict", "Bot 的职责或长期记忆已变化，请重新打开设置后再保存。");
    }
    const partial = fields !== input;
    const raw = partial ? { ...previous, ...fields } : fields;
    const name = botName(raw.name);
    const profileId = boundedText(raw.profileId, "模型配置", 200);
    const profile = this.requireProfile(profileId);
    if (!supportsBotRuntime(profile.runtime) || profile.unavailable) throw new HostError("bad_request", "请选择可运行 Bot 的 AMO 模型渠道。");
    const sameProfile = previous?.profileId === profileId;
    const model = fields.model === undefined ? (sameProfile ? previous?.model : null) : fields.model === null ? null : boundedText(fields.model, "模型", 256);
    const sameModel = sameProfile && previous?.model === model;
    const effort = fields.effort === undefined ? (sameModel ? previous?.effort : null) : fields.effort === null ? null : boundedText(fields.effort, "推理强度", 50);
    const fast = fields.fast === undefined ? (sameModel ? previous?.fast : null) : fields.fast;
    if (fast != null && (typeof fast !== "boolean" || !supportsFast(profile.runtime))) throw new HostError("bad_request", "请检查模型的快速模式设置。");
    const claudeBaseUrl = profile.provider ? this.options.channels?.claudeProviders[profile.provider]?.baseUrl : undefined;
    if (fields.permission != null) botPermission(fields.permission, profile.runtime, claudeBaseUrl);
    const explicitMode = typeof fields.permission === "string" ? sessionExecutionMode({ permission: fields.permission }) : undefined;
    const requested = fields.executionMode ?? (fields.permission != null ? explicitMode :
      fields.permission === null && sameProfile ? "read-only" : previous?.executionMode) ??
      (!previous && fields.permission == null ? readExecutionPolicy(this.store).defaultMode : undefined);
    if (requested !== undefined && !TASK_EXECUTION_CHOICES.some(m => m !== "inherit" && m === requested))
      throw new HostError("bad_request", "请选择有效的机器人执行权限。");
    const resolved = requested ? modelExecution(requested as "read-only" | "standard" | "full", profile.runtime) : undefined;
    if (requested && !resolved) throw new HostError("read_only", "所选渠道无法落实机器人权限，请换用兼容渠道。");
    const permission = botPermission(resolved?.permission ?? (fields.permission === undefined && sameProfile ? previous?.permission : fields.permission), profile.runtime, claudeBaseUrl);
    const routingGroupId = fields.routingGroupId === undefined ? (previous?.routingGroupId ?? null) : (typeof fields.routingGroupId === "string" && fields.routingGroupId.trim() ? fields.routingGroupId.trim() : null);
    const workspaceId = raw.workspaceId === null ? null : boundedText(raw.workspaceId, "项目", 200);
    if (workspaceId) this.requireLiveWorkspace(workspaceId);
    if (typeof raw.enabled !== "boolean" || typeof raw.memory !== "string" || raw.memory.length > 32_000) {
      throw new HostError("bad_request", "请检查 Bot 的启用状态和记忆长度。");
    }
    const avatar = raw.avatar === undefined ? previous?.avatar ?? null : botAvatar(raw.avatar);
    const skills = raw.skills === undefined ? previous?.skills : botSkillRefs(raw.skills);
    const preferences = botPreferences(raw.preferences, previous?.preferences) ?? (!previous ? { ...DEFAULT_BOT_PREFERENCES } : undefined);
    // A former mode could suppress an old MCP grant. Dropping that mode must never reactivate it.
    if (preferences && previous?.preferences && "homeWorkMode" in previous.preferences && previous.preferences.directWork)
      preferences.directWork = false;
    // A named assignment needs no default. Changing the fallback, channel or permission still requires a fresh grant.
    if (preferences?.directWork && (preferences.workProjectIds?.length === 0 ||
        previous && (previous.workspaceId !== workspaceId || previous.profileId !== profileId || previous.permission !== permission))) {
      preferences.directWork = false;
    }
    const purpose = partial && previous && !Object.hasOwn(fields, "purpose") ? previous.purpose : boundedText(raw.purpose, "职责", 8000);
    const memory = partial && previous && !Object.hasOwn(fields, "memory") ? previous.memory : raw.memory.trim();
    // A chat-only edit must not drop a project's allowlist or a separately chosen assignment limit.
    const assignmentPolicy = fields.assignmentPolicy === undefined
      ? sameProfile && (previous?.permission === permission || previous?.assignmentPolicy?.mode !== "follow") ? previous?.assignmentPolicy : undefined
      : fields.assignmentPolicy as BotInput["assignmentPolicy"];
    if (assignmentPolicy != null && fields.assignmentPolicy !== undefined) {
      if (!["follow", "project", "workspace-write", "read-only"].includes(assignmentPolicy.mode) ||
        !Array.isArray(assignmentPolicy.workspaceIds) || assignmentPolicy.workspaceIds.some(id => typeof id !== "string" || isCommon(this.requireLiveWorkspace(id))))
        throw new HostError("bad_request", "请核对接单权限和授权项目。");
    }
    const data: BotInput = { ...(resolved ? { executionMode: resolved.executionMode as BotInput["executionMode"] } : {}), name, avatar, profileId, model: model ?? null, effort: effort ?? null, fast: fast ?? null, permission, ...(assignmentPolicy ? { assignmentPolicy } : {}), routingGroupId, workspaceId, enabled: raw.enabled, purpose, memory, ...(skills ? { skills } : {}), ...(preferences ? { preferences } : {}) };
    const saved = this.writeBot(data, previous, onCreated);
    this.turnSkills.clear(); // The next turn of every chat reads the skills again.
    return saved;
  }

  sharedSkills() {
    return sharedBotSkills(this.store);
  }

  async saveSharedSkills(raw: unknown) {
    const skills = botSkillRefs(raw, true);
    const previous = new Set(this.sharedSkills().map((skill) => skill.id));
    if (skills.some((skill) => !previous.has(skill.id))) {
      const known = new Set((await readBotSkills(this.store.path, this.options, this.runtime)).skills.map((skill) => skill.id));
      if (skills.some((skill) => !previous.has(skill.id) && !known.has(skill.id))) throw new HostError("bad_request", "共有技能请选择本机公共 Agent 技能。");
    }
    saveSharedBotSkills(this.store, skills);
    this.turnSkills.clear();
    this.publish({ type: "bots.changed" });
    return skills;
  }

  async skillCatalog(raw: Record<string, unknown>) {
    const profile = raw.profileId === undefined ? undefined : this.requireProfile(boundedText(raw.profileId, "模型配置", 200));
    if (profile && !supportsBotRuntime(profile.runtime)) throw new HostError("bad_request", "请选择可运行 Bot 的 AMO 模型渠道。");
    const workspaceId = profile ? this.optionalWorkspace(raw.workspaceId) : null;
    const workspace = profile ? (workspaceId ? this.requireLiveWorkspace(workspaceId) : this.commonWorkspace()) : undefined;
    return readBotSkills(this.store.path, this.options, this.runtime, profile, workspace, { project: !!workspaceId, includeCache: true });
  }

  private workSkill(task: Task | undefined, workspaceId: Id) {
    return task?.holderBot && !task.botId && !task.remote && !task.archivedAt && !task.holderRemoved &&
      task.workspaceId === workspaceId ? botChatSkill("work") : undefined;
  }

  async chatSkillContext(input: Parameters<BotsFeature["runtime"]["startSession"]>[0]) {
    if (!input.taskId || input.resumeFrom) return undefined;
    const term = input.leadSessionId ? new BotLeadStore(this.store).currentTerm(input.taskId) : null;
    const subject = this.contextSubject(input.taskId, term);
    if (!subject) return undefined;
    const workspace = input.cwd ? { ...input.workspace, path: input.cwd } : input.workspace;
    const skills = await this.contextSkills(input.profileId, workspace, subject.skills, true);
    const work = !input.delegatedBy && !input.managedPeer && this.workSkill(this.store.getTask(input.taskId), workspace.id);
    // The other adapters already prepend the executor's persona. DSH and the direct API start with
    // the saved instructions. An appointed lead always carries the identity frozen for this term.
    const needsPersona = !!term || !!work && ["dsh", "deepseek"].includes(this.requireProfile(input.profileId).runtime);
    return { ...skills, prompt: [needsPersona && subject.instructions, work, skills.prompt].filter(Boolean).join("\n\n") };
  }

  // A group chat's first message can reach the runtime before studio_bot_group_chats has been bound.
  // Only the Host's request envelope, never the wording of the message, identifies the room and sender.
  private chatCard(bot: StudioBot, workspace: Workspace, permission: Session["options"]["permission"], home: boolean,
    request?: SavedRequest, session?: Session, item?: Extract<SessionItem, { type: "user" }>) {
    if (request?.duty || request?.planningWorkspace) return;
    const room = request?.group ? this.group(request.group.groupId) : session && this.peerGroup(session.id);
    const post = request?.group && this.groupPost(request.group.groupId, request.group.postId);
    if (room && (room.policy || !room.memberIds.includes(bot.id) || request?.group && !this.visiblePost(room.id, post, bot))) return;
    const relay = !!(request?.peer || request?.sourceSessionId || request?.reportToSource || item?.botLetter || item?.relayFromSessionId || item?.delegationReport);
    const personal = !room && !relay && !!(item?.fromPerson || request?.direct);
    const device = item?.queuedFromDevice || request?.directOrigin === "device";
    const source = room ? post?.author ? { 群内转问: visibleText(post.author.botName) } : post?.origin ? "本人选出的讨论资料" : post ? "本人群消息" : "群内对话"
      : relay ? { 转信: request?.peer ? visibleText(request.peer.senderName) : "其他会话" }
      : personal ? device ? "本人设备消息" : "本人原话"
      : request ? "会话请求" : "本轮来源以消息标记为准";
    // Keep previous assignments in their original personal conversation. A shared room, forwarded letter,
    // or queued message must not turn the caller's private work directory into a group-visible directory.
    const work = session && personal && !device && !item?.communication && !item?.queueCancelled && !item?.answersDecisionId
      ? this.store.db.prepare("SELECT id FROM items WHERE session_id=? AND type='notice' AND id LIKE 'bot-assignment:%' ORDER BY seq DESC LIMIT 5")
        .all(session.id).flatMap(({id}) => {
          const task = this.store.getTask(String(id).slice("bot-assignment:".length));
          const project = task && this.store.getWorkspace(task.workspaceId);
          if (!task || task.archivedAt || task.remote || !project || !botCanSeeProject(bot, project) ||
            !isCommon(workspace) && project.id !== workspace.id) return [];
          return [{ id:task.id, 任务:textPreview(visibleText(task.title), 100), 项目:visibleText(project.name), 看板列:task.column }];
        }) : [];
    const project = post?.origin ? this.store.getWorkspace(post.origin.workspaceId) : !room && workspace;
    const identity = botChatWhoami({ id: bot.id, name: visibleText(bot.name), purpose: textPreview(visibleText(bot.purpose), 360) }, {
      会话: room ? { 群: visibleText(room.name), 身份: room.ownerId === bot.id ? "群主" : "成员", 回复可见范围: "本群" } : home ? "本人主聊天" : "临时私聊",
      当前项目: project && botCanSeeProject(bot, project) ? { id: project.id, 名称: visibleText(project.name) } : undefined,
      会话权限: permission, 主动协作: this.peerEnabled(bot),
    });
    // The native transcript does not contain replies produced in an isolated turn. Restore the adjacent pair
    // only for the same person, conversation and visible workspace, never for a forwarded or device message.
    const recent=session && personal && !device && !item?.communication && !item?.queueCancelled && !item?.answersDecisionId
      ? this.store.db.prepare(`SELECT id FROM items WHERE session_id=? AND seq<? AND
        (type IN ('user','handoff','compaction','turn') OR type='notice' AND (id LIKE 'bot-dialogue:%' OR id LIKE 'bot-assignment:%'))
        ORDER BY seq DESC LIMIT 4`).all(session.id,item?.seq??Number.MAX_SAFE_INTEGER) : [];
    const adjacent=[];
    for (const row of recent) {
      const entry=this.store.getItem(String(row.id));
      if (entry?.type!=="notice" || !entry.botConversation) break;
      const answer=entry.botConversation;
      if (answer.botId!==bot.id || (answer.kind!=="answer" && answer.kind!=="clarify")) break;
      const source=answer.workspaceId && this.store.getWorkspace(answer.workspaceId);
      if (answer.workspaceId && (!source || source.archivedAt || !botCanSeeProject(bot,source))) break;
      adjacent.unshift({本人:textPreview(visibleText(entry.message),800),回复:textPreview(visibleText(answer.kind==="clarify" ? answer.question : answer.reply),1200),
        项目:source ? visibleText(source.name) : undefined});
    }
    const current = BOT_CHAT_TURN + JSON.stringify({ 来源: source, 本会话交办: work.length ? work : undefined,刚才的问答:adjacent.length?adjacent:undefined });
    // The stable private role already identifies an ordinary exchange. Do not append boilerplate to every
    // direct turn or mistake the frozen sender of the first message for the sender of the next.
    const overlay = !!(room || relay || work.length || adjacent.length || device || request && request.directOrigin !== "desktop");
    return { identity, current, overlay, device:!!device };
  }

  /** Refreshable identity for this authenticated conversation only. Excludes ticket, planning and patrol sessions. */
  chatWhoami(sessionId: Id) {
    const card = this.currentChatCard(sessionId);
    return card ? [card.identity, card.current].join("\n") : this.serviceIdentity(sessionId);
  }

  private serviceCard(bot:StudioBot,workspace:Workspace,permission:string|undefined,kind:"工单分析与复核"|"工单专属聊天"|"值守") {
    return botChatWhoami({id:bot.id,name:visibleText(bot.name),purpose:visibleText(bot.purpose)},
      {入口:kind,会话权限:permission,项目:botCanSeeProject(bot,workspace)?visibleText(workspace.name):undefined,可见范围:"限本次委托"});
  }

  // An isolated order or scheduled check can refresh its identity, without personal history or the chat action catalogue.
  private serviceIdentity(sessionId:Id) {
    const s=this.store.getSession(sessionId);
    if (!s?.taskId || s.kind!=="main" || s.parentId || s.startedBy || s.writer!=="workbench" || s.archivedAt || s.holderRetired ||
        isRemoteCopy(s) || !botsEnabled(this.store)) return;
    const task=this.store.getTask(s.taskId);
    const bot=task?.botId && this.findBot(task.botId), workspace=this.store.getWorkspace(s.workspaceId);
    if (!task || task.archivedAt || task.remote || !bot || !bot.enabled || bot.taskId!==task.id || !workspace || workspace.archivedAt) return;
    if (currentOrderChat(this.store,s,bot.id)) return this.serviceCard(bot,workspace,s.options.permission,"工单专属聊天");
    const source=this.store.db.prepare(`SELECT json_extract(data,'$.planningWorkspace') AS project,json_extract(data,'$.duty') AS duty
      FROM studio_bot_requests WHERE session_id=? AND bot_id=? AND json_extract(data,'$.destination')='new'
        AND (json_extract(data,'$.duty')=1 OR json_extract(data,'$.planningWorkspace') IS NOT NULL) LIMIT 1`).get(sessionId,bot.id);
    if (source?.project===s.workspaceId) return this.serviceCard(bot,workspace,s.options.permission,"工单分析与复核");
    if (source?.duty===1) return this.serviceCard(bot,workspace,s.options.permission,"值守");
  }

  private currentChatCard(sessionId: Id, itemIds?: readonly Id[]) {
    const session = this.store.getSession(sessionId);
    if (!session?.taskId || session.kind !== "main" || session.startedBy || session.parentId || session.writer !== "workbench" ||
      session.archivedAt || isRemoteCopy(session) || !supportsBotRuntime(session.runtime) || isOrderSession(this.store,session.id)) return;
    const task = this.store.getTask(session.taskId);
    if (!task?.botId || task.archivedAt || task.remote || !botsEnabled(this.store)) return;
    const bot = this.findBot(task.botId), workspace = this.store.getWorkspace(session.workspaceId);
    if (!bot?.enabled || bot.taskId !== task.id || !workspace || workspace.archivedAt) return;
    if (this.store.db.prepare(`SELECT 1 FROM studio_bot_requests WHERE session_id=? AND json_extract(data,'$.destination')='new'
      AND (json_extract(data,'$.duty')=1 OR json_extract(data,'$.planningWorkspace') IS NOT NULL) LIMIT 1`).get(session.id)) return;
    const latest = itemIds?.at(-1);
    let item = latest ? this.store.getItem(latest) : undefined;
    if (itemIds === undefined && inTurn(session.status)) {
      const [turn] = this.store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
      if (turn?.type === "turn" && turn.state === "running") {
        item = this.store.findItems(session.id, "user", { "raw.turnId": turn.turnId }, { newest: true, limit: 1 })[0];
        if (!item) {
          const [last] = this.store.findItems(session.id, "user", {}, { newest: true, limit: 1 });
          if (last?.type === "user" && !last.delivery && !last.raw?.turnId) item = last;
        }
      }
    }
    const user = item?.type === "user" && item.sessionId === session.id ? item : undefined;
    const requestId = user?.id.startsWith("bot-request:") ? user.id.slice("bot-request:".length)
      : user?.id.startsWith("bot-chat:") ? user.id.slice("bot-chat:".length) : undefined;
    const row = requestId && this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE id=? AND session_id=? AND bot_id=?").get(requestId, session.id, bot.id);
    const request = row ? readRequest(row as unknown as RequestRow) : undefined;
    return this.chatCard(bot, workspace, session.options.permission, bot.homeSessionId === session.id, request, session, user);
  }

  async botTurnContext(sessionId: Id, itemIds: readonly Id[] = [], directText?: string): Promise<readonly string[] | undefined> {
    this.pendingMembers.delete(sessionId);
    this.pendingPractices.delete(sessionId);
    const session = this.store.getSession(sessionId);
    if (!session?.taskId || session.kind === "sub" || !supportsBotRuntime(session.runtime)) return undefined;
    const term = session.botLeadTerm ? activeManagementTerm(this.store, session) : null;
    if (session.botLeadTerm && !term) return undefined;
    const subject = this.contextSubject(session.taskId, term);
    const project = this.store.getWorkspace(session.workspaceId);
    if (!project) return undefined;
    const workspace = session.cwd ? { ...project, path: session.cwd } : project;
    const task = this.store.getTask(session.taskId);
    const refs = task?.capabilityBots?.filter(ref => ref.id !== task.holderBot?.id);
    let parts = task && refs && !task.botId && !task.remote ? await this.capabilityContext(task, refs, session, workspace, subject)
      : subject ? [subject.instructions, (await this.contextSkills(session.profileId, workspace, subject.skills)).prompt] : undefined;
    const chat = parts && task?.botId && this.currentChatCard(sessionId, itemIds);
    const serviceRole=!chat && parts && task?.botId && this.serviceIdentity(sessionId);
    if (chat && parts) parts = [chat.identity, ...(chat.overlay ? [chat.current] : []), botChatSkill(), ...(chat.device ? [botChatSkill("device")] : []), ...parts];
    // The scoped identity already carries the role. Do not repeat personal MEMORY.md in an automated task.
    else if (serviceRole && parts) parts=[serviceRole,botChatSkill("duty"),...parts.slice(1)];
    else if (parts && subject && session.kind === "main" && !session.parentId && !session.startedBy && !session.archivedAt &&
        !session.holderRetired && session.writer === "workbench" && !isRemoteCopy(session)) {
      const work = this.workSkill(task, session.workspaceId);
      if (work) parts.splice(1, 0, work);
    }
    if (subject && task?.botId && isBotHome(this.store,sessionId) && !task.archivedAt && !task.remote &&
        !session.archivedAt && session.writer === "workbench" && !isRemoteCopy(session) && personalChatContact(this.store,sessionId)?.id === task.botId) {
      const owner = this.findBot(task.botId);
      const recent = owner && privateRecall(this.store,owner,session,itemIds,directText);
      if (recent) parts = [...parts ?? [],recent];
    } else if (parts && task && !task.botId && !task.archivedAt && !task.remote && !session.archivedAt && !isRemoteCopy(session) &&
        session.writer === "workbench" && project.id === task.workspaceId && !isCommon(project) && !isOrderWorker(this.store,task.id)) {
      const query = directQuery(this.store,session,itemIds,directText);
      if (query) {
        const owner = term?.botId ?? (!task.lead && taskExecutor(this.store,task.id)?.bot.id);
        const ids = new Set(this.pendingMembers.get(sessionId)?.map(ref=>ref.id));
        if (owner) ids.add(owner);
        // A task can use the participants' engineering notes, never their home chats.
        const allowed = [...ids].filter(id=>{
          const row = this.botRow(id);
          const bot = row && JSON.parse(row.data) as BotInput;
          return bot?.enabled && botCanSeeProject({id,preferences:bot.preferences},project);
        });
        const extra = projectRecall(this.store,project.id,allowed,query,parts);
        if (extra) parts.push(extra);
      }
    }
    const experience = task && !task.botId && task.workspaceId === workspace.id && currentPractices(this.store,task);
    if (!experience) return parts;
    if (experience.live.length) boundedSet(this.pendingPractices, sessionId, experience.live);
    return [...(parts ?? []), experience.message];
  }


  // The preview and every subsequent page use the same live admission rules. Private memory stays out of both.
  private resolveCapability(task: Task, workspace: Workspace, ref: NonNullable<Task["capabilityBots"]>[number]) {
    const row = botsEnabled(this.store) && (!workspace.allowedBotIds || workspace.allowedBotIds.includes(ref.id)) ? this.botRow(ref.id) : undefined;
    const bot = row && JSON.parse(row.data) as BotInput;
    if (!bot?.enabled || (!isCommon(workspace) && !botCanSeeProject({id:ref.id,preferences:bot.preferences},workspace)))
      return { warning:`未加载「${ref.name}」的能力，当前不可用。` };
    let purpose: string;
    try { purpose = readBotPurpose(this.store,ref.id,bot.purpose); }
    catch { return { warning:`无法读取「${bot.name}」的职责，已跳过该能力。` }; }
    if (ref.delegated && assignmentIssue(this.store,task.managerTaskId ?? null,workspace,ref.id,{...bot,purpose}))
      return { warning:`已取消自动协作「${ref.name}」，请核对当前权限。` };
    return { bot, purpose:purpose.trim() };
  }

  private canReadCapability(session: Session, task: Task) {
    return session.taskId === task.id && session.workspaceId === task.workspaceId && session.kind === "main" &&
      session.writer === "workbench" && !session.archivedAt && !session.holderRetired && !isRemoteCopy(session) &&
      !task.botId && !task.archivedAt && !task.remote && !isolatedOrderOwner(this.store,task.id) &&
      (!session.botLeadTerm || !!activeManagementTerm(this.store,session));
  }

  capabilityPage(sessionId: Id, taskId: Id, botId: Id, revision: string, offset: number) {
    const session = this.requireSession(sessionId);
    const denied = new HostError("read_only","只能读取本卡仍在引用的机器人职责。");
    if (session.taskId !== taskId) throw denied;
    const task = this.requireTask(taskId);
    const ref = task.capabilityBots?.find(r => r.id === botId && r.id !== task.holderBot?.id);
    if (!ref || !this.canReadCapability(session,task)) throw denied;
    const workspace = this.requireLiveWorkspace(session.workspaceId);
    const { bot,purpose } = this.resolveCapability(task,workspace,ref);
    if (!bot || purpose === undefined) throw denied;
    if (revision !== peerId(taskId,botId,purpose)) throw new HostError("conflict","职责已变化，请使用本轮最新的职责引用。");
    const page = textPage(purpose,offset);
    recordReferenceRead(this.store,sessionId,"assignment",taskId + "/" + botId,page.text);
    return { botId,name:bot.name,revision,...page };
  }

  // Resolve at dispatch, never in the immutable launch prompt. A removed reference must not reappear on resume.
  private async capabilityContext(task: Task, refs: NonNullable<Task["capabilityBots"]>, session: Session, workspace: Workspace, subject: ReturnType<BotsFeature["contextSubject"]>) {
    const parts = [TASK_CAPABILITY_GUIDANCE];
    const warnings: string[] = [];
    const assigned: BotSkillRef[] = [];
    const canRead = this.canReadCapability(session,task);
    const loaded: NonNullable<Task["capabilityBots"]> = [];
    let notesBudget = 600;
    for (const ref of refs) {
      const resolved = this.resolveCapability(task,workspace,ref);
      if (!resolved.bot) { warnings.push(resolved.warning); continue; }
      const { bot,purpose } = resolved;
      // MEMORY.md may contain private chat summaries. Only use expertise and the note for this session's project.
      const note = notesBudget ? selectProjectNote(projectNoteText(this.store,ref.id,workspace.id) ?? "",notesBudget) : "";
      notesBudget -= note.length;
      const duties = canRead && purpose.length > 480
        ? `${textPreview(purpose,180)}\n采用前用 task_get(${JSON.stringify({ section:"capability",botId:ref.id,revision:peerId(task.id,ref.id,purpose) })}) 按 nextOffset 读完整职责。` : purpose;
      parts.push([`【${bot.name} · ${ref.id}】`, duties, note && `本项目经验（供参考）\n${note}`].filter(Boolean).join("\n"));
      assigned.push(...bot.skills ?? []);
      loaded.push({ id: ref.id, name: bot.name });
    }
    parts.push(...warnings);
    if (!loaded.length) parts.push("当前没有引用任何可用的机器人能力。");
    else if (hasFormalReview(task) || isOrderWorker(this.store, task.id)) parts.push("本次工作由参与机器人共同完成。正式交付用 task_submit_result 提交证据，lessons.project 共享本项目经验，lessons.general 共享通用经验，lessons.specialties 按 botId 分别提炼与各自职责匹配的专业经验。没有经验可省略。");
    else parts.push("这是普通任务，直接在回复中交付成果和验证情况。");
    const skills = loaded.length ? this.configuredSkills([...subject?.skills ?? [], ...assigned]) : subject?.skills ?? [];
    if (subject) parts.unshift(subject.instructions);
    if (skills.length) {
      const { skillList, unavailable } = await this.contextSkills(session.profileId, workspace, skills);
      parts.push(skillList);
      if (unavailable.length) warnings.push(`当前模型渠道或工作目录未加载这些技能：${unavailable.join("、")}。`);
    }
    const message = warnings.join("\n");
    if (!message) this.capabilityWarnings.delete(session.id);
    else if (message !== this.capabilityWarnings.get(session.id)) {
      this.publish({ type: "item.appended", item: this.store.appendItem({ id: newId("i-capability"), sessionId: session.id, type: "notice", level: "warning", message, createdAt: new Date().toISOString() }) });
      boundedSet(this.capabilityWarnings, session.id, message);
    }
    if (loaded.length) boundedSet(this.pendingMembers, session.id, loaded);
    return parts;
  }

  /** A roster edit or a prepared prompt alone is not work. Only credit the snapshot delivered to the runtime. */
  recordParticipation(sessionId: Id): void {
    const members = this.pendingMembers.get(sessionId);
    const practices = this.pendingPractices.get(sessionId);
    if (!members && !practices) return;
    this.pendingPractices.delete(sessionId);
    this.pendingMembers.delete(sessionId);
    const session = this.store.getSession(sessionId);
    if (!session?.taskId || keepsAcceptance(currentMessagePurpose(this.store, sessionId))) return;
    const task = this.store.getTask(session.taskId);
    if (!task || task.archivedAt || session.archivedAt || task.workspaceId !== session.workspaceId) return;
    if (practices && recordPractices(this.store,task,sessionId,practices)) this.publish({type:"task.upserted",task});
    if (!members) return;
    const history = [...task.botParticipation ?? []];
    let changed = false;
    for (const member of members) {
      const i = history.findIndex(row => row.id === member.id && row.workspaceId === session.workspaceId);
      const previous = history[i];
      if (previous && !previous.resultId && previous.name === member.name) continue;
      history[i < 0 ? history.length : i] = { ...member, sessionId, workspaceId: session.workspaceId };
      changed = true;
    }
    if (!changed) return;
    this.store.setKv(TASK_PARTICIPATION_PREFIX + task.id, JSON.stringify(history));
    this.publish({ type: "task.upserted", task: this.store.getTask(task.id)! });
  }

  private contextSubject(taskId: Id, term: BotLeadTerm | null): { instructions: string; skills: readonly BotSkillRef[] } | undefined {
    if (term) {
      // The mandate stays tied to its term. Read the appointed Bot's own memory, including for older terms.
      const memory = this.findBot(term.botId)?.memory;
      const instructions = botInstructions({ name: term.name, purpose: term.snapshot.purpose, memory });
      const workspaceId = this.store.getTask(taskId)?.workspaceId;
      return { instructions: workspaceId ? withProjectNote(this.store, term.botId, workspaceId, instructions) : instructions, skills: term.snapshot.skills ?? [] };
    }
    const task = this.store.getTask(taskId);
    if (task?.lead) return undefined;
    const executor = taskExecutor(this.store, taskId);
    if (executor) return { instructions: task ? withProjectNote(this.store, executor.bot.id, task.workspaceId, executor.prompt) : executor.prompt, skills: executor.skills ?? [] };
    const row = this.store.db.prepare(`SELECT * FROM studio_bots WHERE task_id = ? AND ${activeBot}`).get(taskId) as unknown as BotRow | undefined;
    if (!row) return undefined;
    const bot = this.readBot(row);
    return { instructions: botInstructions(bot), skills: this.configuredSkills(bot.skills) };
  }

  private contextSkills(profileId: Id, workspace: Workspace, assigned: readonly BotSkillRef[], fresh = false): Promise<ReturnType<typeof botSkillPrompt>> {
    if (!assigned.length) return Promise.resolve(botSkillPrompt([], { skills: [] }));
    const profile = this.requireProfile(profileId);
    const key = JSON.stringify([profileId, profile.runtime, workspace.id, workspace.path, assigned.map(({ id, name }) => [id, name])]);
    const cached = this.turnSkills.get(key);
    if (!fresh && cached && Date.now() < cached.expires) return cached.result;
    // Native discovery starts a CLI (Claude Code: a whole process, up to 2 × 20 s) before the message can go out. Turns
    // reuse one resolution until the Bot or the shared skills are saved, or for ten minutes (2026-12-10 review).
    const result = readBotSkills(this.store.path, this.options, this.runtime, profile, workspace, { project: !isCommon(workspace) })
      .then((catalog) => {
        const resolved = botSkillPrompt(assigned, catalog);
        // A failed listing (catalog.note) makes native skills look unloaded. Keep the last complete answer rather than
        // telling the Bot every turn that it lost its skills because one probe timed out.
        if (!catalog.note || !resolved.unavailable.length) boundedSet(this.settledSkills, key, resolved);
        else if (this.settledSkills.has(key)) return this.settledSkills.get(key)!;
        return resolved;
      });
    const entry = { expires: Date.now() + 10 * 60_000, result };
    boundedSet(this.turnSkills, key, entry);
    void result.catch(() => { if (this.turnSkills.get(key) === entry) this.turnSkills.delete(key); });
    return result;
  }

  configuredSkills(skills: BotInput["skills"]) {
    return configuredBotSkills(this.store, skills);
  }

  patch(id: Id, raw: Record<string, unknown>): StudioBot {
    const previous = this.bot(id);
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") throw new HostError("bad_request", "Bot 启用状态无效。");
    const { id: _id, taskId: _taskId, homeSessionId: _homeSessionId, ...data } = previous;
    return this.writeBot({ ...data, name: raw.name === undefined ? previous.name : botName(raw.name), enabled: raw.enabled ?? previous.enabled }, previous);
  }

  invalidateSkillCache() { this.turnSkills.clear(); this.settledSkills.clear(); }

  private writeBot(data: BotInput, previous?: StudioBot, onCreated?:(botId:Id)=>void): StudioBot {
    const nameKey = data.name.normalize("NFKC").toLowerCase();
    const botId = previous?.id ?? randomUUID();
    const used = this.store.db.prepare("SELECT id FROM studio_bots WHERE name_key = ? AND id <> ?").get(nameKey, botId);
    if (used) throw new HostError("conflict", "已有同名 Bot。");
    const renamed = updateBotFiles(this.store, botId, data, previous, () => this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name_key = excluded.name_key, data = excluded.data`).run(botId, nameKey, JSON.stringify(data));
      if (!previous) onCreated?.(botId);
      else if (previous.enabled!==data.enabled || previous.profileId!==data.profileId || previous.model!==data.model || previous.effort!==data.effort ||
        previous.executionMode!==data.executionMode || previous.permission!==data.permission || previous.workspaceId!==data.workspaceId ||
        !isDeepStrictEqual(previous.assignmentPolicy,data.assignmentPolicy)) this.deviceRoleChanged?.(botId);
      return previous?.taskId && previous.name !== data.name ? this.store.updateTask(previous.taskId, { title: data.name }) : undefined;
    }));
    this.f.duty.ensureBotMemory(botId, data.name, !!previous && previous.profileId !== data.profileId);
    if (previous) this.work.scopeChanged({ ...previous, ...data });
    if (renamed) this.publish({ type: "task.upserted", task: renamed });
    this.publish({ type: "bots.changed" });
    return this.bot(botId);
  }

  removalPreview(id: Id): BotRemovalPreview {
    const bot = this.bot(id), leads = new BotLeadStore(this.store);
    const tasks = this.store.listTasks().filter(t => !t.remote && !t.archivedAt && !t.botId);
    const held = tasks.filter(t => t.holderBot?.id === id);
    const switching = tasks.some(t => t.holderSwitch && t.holderSwitch.state !== "failed" &&
      (t.holderBot?.id === id || t.holderSwitch.to?.id === id)) ||
      leads.upgrades().some(op => op.upgrade?.botId === id || held.some(t => t.id === op.taskId));
    const busy = (taskId: Id) => this.f.tasks.hasStartingSession(taskId) || this.store.listSessions({ taskId }).some(s =>
      !s.archivedAt && (this.chatHasWork(s) || this.runtime.hasPendingDispatch?.(s.id) || this.runtime.hasBackgroundWork?.(s.id, s.runtime)));
    const cards = held.map(t => ({ id: t.id, title: t.title, lead: !!t.lead, column: t.column,
      topic: t.topicId ? this.store.getTopic(t.topicId)?.title : undefined, busy: busy(t.id) }))
      .filter(card => card.column !== "done" || card.busy);
    const blocked = hasOpenBotOrders(this.store, id) ? "还有未归档的猩球工单。请先换任或归档工单。" :
      switching ? "有任务正在交接，请等交接结束或先取消交接。" :
      bot.taskId && busy(bot.taskId) ? "这个 Bot 还有运行或排队的消息，请处理完再删除。" :
      cards.some(c => c.busy) ? "有任务正在运行或排队，请先暂停、转交或等待结束。" : undefined;
    // Confirm exactly the assignments the person saw, including a replacement back to the same Bot.
    const revision = createHash("sha256").update(JSON.stringify([id, bot.name, cards,
      held.map(t => [t.id, t.holderGeneration, t.managerTaskId, t.topicId, t.workspaceId])])).digest("hex");
    return { cards, revision, blocked };
  }

  remove(id: Id, revision?: unknown): Promise<{ ok: true }> {
    return this.serial(id, async () => {
      const bot = this.findBot(id);
      if (!bot) return { ok: true };
      const leads = new BotLeadStore(this.store);
      const preview = this.removalPreview(id);
      if (preview.blocked) throw new HostError("conflict", preview.blocked);
      if (revision === undefined && preview.cards.length) throw new HostError("conflict", `「${bot.name}」还负责 ${preview.cards.length} 张任务卡，请先换任或确认保留任务。`);
      if (revision !== undefined && revision !== preview.revision) throw new HostError("conflict", "任务归属或状态已变化，请重新核对后再删除。");
      const affected = this.store.listTasks().filter(t => !t.remote && t.holderBot?.id === id);
      const managers = new Map<Id, string[]>();
      for (const t of affected) {
        if (!t.managerTaskId || t.archivedAt || t.column === "done") continue;
        const titles = managers.get(t.managerTaskId) ?? [];
        titles.push(t.title);
        managers.set(t.managerTaskId, titles);
      }
      const groups = this.groups().filter((group) => group.memberIds.includes(id));
      removeBotFiles(this.store, id, () => this.host.transaction(() => {
        // Keep the identity required by persisted replies and the read-only ownership of its historical chats.
        this.store.db.prepare("UPDATE studio_bots SET name_key = ?, data = ?, home_session_id = NULL WHERE id = ?")
          .run(`\u0000${id}`, JSON.stringify({ name: bot.name, enabled: false, deletedAt: new Date().toISOString() }), id);
        this.store.db.prepare("DELETE FROM studio_bot_group_chats WHERE bot_id = ?").run(id);
        clearDiscussions(this.store,id);
        clearBotMemorySources(this.store, id);
        this.suggestions.clear(id);
        this.items.clear(id);
        this.work.clear(id);
        this.lessons.clear(id);
        this.stats.clear(id);
        this.topicProposals.clear(id);
        for (const task of affected) {
          bumpTaskExecutionEpoch(this.store, task.id);
          const term = task.lead && leads.currentTerm(task.id);
          if (term && term.botId === id && task.column !== "done") leads.setRunState(term.termId, "paused", "原负责人已删除，请更换负责机器人。");
          this.publish({ type: "task.upserted", task: this.store.getTask(task.id)! });
        }
        for (const [manager, titles] of managers) {
          const sessionId = leads.currentTerm(manager)?.sessionId ?? this.store.listSessions({ taskId: manager })
            .find(s => s.kind === "main" && !s.parentId && !s.archivedAt && !s.holderRetired)?.id;
          if (!sessionId || this.store.getSession(sessionId)?.archivedAt) continue;
          this.publish({ type: "item.appended", item: this.store.appendItem({ id: newId("i-holder"), sessionId, type: "notice",
            level: "warning", message: `下属任务的原负责人已删除，交付记录已保留。请核对验收或安排接手：${titles.join("、")}。`, createdAt: new Date().toISOString() }) });
        }
        const update = this.store.db.prepare("UPDATE studio_bot_groups SET data = ? WHERE id = ?");
        for (const group of groups) {
          const next: BotGroup = { ...group, memberIds: group.memberIds.filter((member) => member !== id) };
          update.run(JSON.stringify(this.withGroupOwner(next)), group.id);
        }
      }));
      this.f.duty.removeBotMemory(id);
      this.publish({ type: "bots.changed" });
      if (groups.length) this.publish({ type: "bot-groups.changed" });
      return { ok: true };
    });
  }

  private chatHasWork(session: Session): boolean {
    return !session.archivedAt && (inTurn(session.status) || session.goal?.status === "active" || this.f.sessions.inbox.isDispatching(session.id) ||
      (["held", "waiting"] as const).some((delivery) => this.store.findItems(session.id, "user", { delivery }, { limit: 1 }).length > 0));
  }

  chats(id: Id): Session[] {
    const { taskId } = this.bot(id);
    return taskId ? this.store.listSessions({ taskId }).filter((s) => !s.parentId && s.kind === "main") : [];
  }

  groups(): BotGroup[] {
    const rows = this.store.db.prepare("SELECT data FROM studio_bot_groups ORDER BY name_key").all() as unknown as { data: string }[];
    return rows.map(({ data }) => this.withGroupOwner(JSON.parse(data) as BotGroup));
  }

  /** Match the chat's history window without loading transcripts or advancing outstanding requests. */
  groupsWithActivity() {
    const recent = this.store.db.prepare(`SELECT id, created_at, json_extract(data, '$.targetIds') AS targets,
      json_extract(data, '$.author.botId') AS author FROM studio_bot_group_posts
      WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`);
    const replies = this.store.db.prepare(`SELECT max(json_extract(data, '$.settledAt')) AS latest FROM studio_bot_requests
      WHERE id IN (SELECT value FROM json_each(?)) AND json_extract(data, '$.status') = 'completed'
      AND length(trim(json_extract(data, '$.result'))) > 0`);
    return this.groups().map(group => {
      const posts = recent.all(group.id) as unknown as { id: Id; created_at: string; targets: string; author: string | null }[];
      const ids = posts.flatMap(post => (JSON.parse(post.targets) as Id[]).map(botId => groupAskId(group.id, post.id, botId)));
      const { latest } = replies.get(JSON.stringify(ids)) as { latest: string | null };
      const sent = posts.find(post => post.author)?.created_at;
      const latestMessageAt = latest && (!sent || latest > sent) ? latest : sent;
      return latestMessageAt ? { ...group, latestMessageAt } : group;
    });
  }

  group(id: Id): BotGroup {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_groups WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new HostError("not_found", "找不到这个 Bot 团队。");
    return this.withGroupOwner(JSON.parse(row.data) as BotGroup);
  }

  saveGroup(raw: Record<string, unknown>, id?: Id): BotGroup {
    assertBotsEnabled(this.store);
    const previous = id ? this.group(id) : undefined;
    const memberIds = this.botIds(raw.memberIds);
    const members = memberIds.map(memberId => this.bot(memberId));
    const group: BotGroup = { id: previous?.id ?? randomUUID(), name: boundedText(raw.name, "团队名称", 40), memberIds };
    if(raw.policy!==undefined) group.policy=parseGroupPolicy(this.host,raw.policy);
    else if(previous?.policy) group.policy=previous.policy;
    else if (!previous && raw.startWithPlan === true && !JSON.parse(this.store.getKv(DISABLED_FEATURES_KEY)?.value ?? "[]").includes("botGroupWork") &&
      availableTeam(this.host, members).length) {
      // A shared default is unambiguous only when every member is already attached to it.
      const id = members[0]?.workspaceId;
      const project = id && this.store.getWorkspace(id);
      group.policy = project && !project.builtin && members.every(b => b.workspaceId === id && botCanSeeProject(b, project))
        ? { mode:"plan", workspaceId:project.id } : { mode:"plan" };
    }
    if (previous?.ownerId) group.ownerId = previous.ownerId;
    return this.writeGroup(this.withGroupOwner(group, raw.ownerId));
  }

  patchGroup(id: Id, raw: Record<string, unknown>): BotGroup {
    assertBotsEnabled(this.store);
    const group = this.group(id);
    if (raw.name !== undefined) group.name = boundedText(raw.name, "团队名称", 40);
    if(raw.policy===null) delete group.policy;
    else if(raw.policy!==undefined) group.policy=parseGroupPolicy(this.host,raw.policy);
    if (raw.memberIds !== undefined) {
      group.memberIds = this.botIds(raw.memberIds);
      for (const memberId of group.memberIds) this.bot(memberId);
    }
    return this.writeGroup(this.withGroupOwner(group, raw.ownerId));
  }

  private withGroupOwner(group: BotGroup, requested?: unknown): BotGroup {
    // Older clients could clear the owner. Preserve a valid incumbent, including on member reorder.
    if (requested !== undefined && requested !== null && requested !== "") {
      if (typeof requested !== "string" || !group.memberIds.includes(requested)) throw new HostError("bad_request", "群主必须是团队成员。");
      group.ownerId = requested;
    } else if (!group.ownerId || !group.memberIds.includes(group.ownerId)) {
      const first = group.memberIds[0];
      if (first) group.ownerId = first;
      else delete group.ownerId; // A group can outlive its last member to preserve historical replies.
    }
    return group;
  }

  private writeGroup(group: BotGroup): BotGroup {
    if (/[\r\n]/u.test(group.name)) throw new HostError("bad_request", "团队名称不能包含换行。");
    const key = group.name.normalize("NFKC").toLowerCase();
    if (this.store.db.prepare("SELECT id FROM studio_bot_groups WHERE name_key = ? AND id <> ?").get(key, group.id)) throw new HostError("conflict", "已有同名团队。");
    this.store.transaction(()=>{
      const prior=this.store.db.prepare("SELECT data FROM studio_bot_groups WHERE id=?").get(group.id);
      if(group.policy && prior && !(JSON.parse(String(prior.data)) as BotGroup).policy){
        // A legacy chat has tools. Do not replay its queue or referral chain after a switch back to ordinary chat.
        const active=this.store.db.prepare("SELECT session_id FROM studio_bot_group_chats WHERE group_id=?").all(group.id);
        if(active.some(row=>{ const session=row.session_id && this.store.getSession(String(row.session_id)); return session&&this.chatHasWork(session); }))
          throw new HostError("conflict","仍有旧群消息在处理或排队，请先停止或等待完成再启用项目协作。");
        this.store.db.prepare(`UPDATE studio_bot_requests SET data=json_set(data,'$.mentionsDispatched',json('true'))
          WHERE json_extract(data,'$.group.groupId')=? AND json_extract(data,'$.peerMentions')=1 AND json_extract(data,'$.mentionsDispatched') IS NULL`).run(group.id);
        this.store.db.prepare(`UPDATE studio_bot_group_posts SET dispatched=1,data=json_set(data,'$.closedForDispatch',json('true'))
          WHERE group_id=? AND json_extract(data,'$.coordination') IS NULL AND json_extract(data,'$.scope') IS NULL`).run(group.id);
      }
      this.store.db.prepare(`INSERT INTO studio_bot_groups (id, name_key, data) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data = excluded.data, name_key = excluded.name_key`).run(group.id, key, JSON.stringify(group));
    });
    this.publish({ type: "bot-groups.changed" });
    return group;
  }

  removeGroup(id: Id): Promise<{ ok: true }> {
    return this.serial(`group:${id}`, async () => {
      if (this.coordinations.busy(id)) throw new HostError("conflict", "请先停止正在进行的群聊讨论。");
      const chats = this.store.db.prepare("SELECT session_id FROM studio_bot_group_chats WHERE group_id = ?").all(id) as { session_id: Id | null }[];
      if (chats.some(({ session_id }) => {
        const session = session_id ? this.store.getSession(session_id) : undefined;
        return session && this.chatHasWork(session);
      })) throw new HostError("conflict", "这个团队还有运行或排队的消息，请处理完再删除。");
      const records=this.store.chatReceipts([],[],[],id);
      const deleted = this.store.transaction(() => {
        this.store.deleteKv(GROUP_WORK_PREFIX + id);
        for (const {key} of records) this.store.deleteKv(String(key));
        this.store.db.prepare("DELETE FROM studio_bot_group_chats WHERE group_id = ?").run(id);
        this.store.db.prepare("DELETE FROM studio_bot_group_posts WHERE group_id = ?").run(id);
        return this.store.db.prepare("DELETE FROM studio_bot_groups WHERE id = ?").run(id).changes;
      });
      if (deleted) this.publish({ type: "bot-groups.changed" });
      const images=records.flatMap(r=>typeof r.imageId==="string"?[r.imageId]:[]);
      if (images.length) await this.f.data.cleanLater(images).catch(error=>this.log("群内操作截图清理未完成 "+String(error)));
      return { ok: true };
    });
  }

  private botIds(value: unknown, minimum = 1): Id[] {
    if (!Array.isArray(value) || value.length < minimum || value.length > 30 || value.some((id: unknown) => typeof id !== "string" || !/^[\w-]{1,80}$/u.test(id))) {
      throw new HostError("bad_request", `请选择 ${minimum} 至 30 个 Bot。`);
    }
    return [...new Set<string>(value)];
  }

  posts(groupId: Id): BotGroupPost[] {
    this.group(groupId);
    const rows = this.store.db.prepare("SELECT data, dispatched FROM studio_bot_group_posts WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100").all(groupId) as unknown as PostRow[];
    const posts = rows.map(({ data, dispatched }) => this.readPost(groupId, JSON.parse(data) as SavedPost, !!dispatched));
    // The timeline renders each discussion as one item. A page boundary must not separate a summary from its user request.
    const visible = new Set(posts.map(post => post.id));
    const missing = posts.flatMap(post => post.coordination && !visible.has(post.coordination.rootId) ? [post.coordination.rootId] : []);
    if (missing.length) {
      const earlier = this.store.db.prepare(`SELECT id, data FROM studio_bot_group_posts WHERE group_id = ?
        AND json_extract(data, '$.coordination.rootId') IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, rowid DESC`)
        .all(groupId, JSON.stringify(missing)) as unknown as { id: Id; data: string }[];
      for (const row of earlier) if (!visible.has(row.id)) posts.push(this.readPost(groupId, JSON.parse(row.data) as SavedPost, true));
    }
    return posts;
  }

  workSource(groupId: Id, postId: Id): BotGroupPost {
    const post = this.groupPost(groupId, postId);
    if (!post) throw new HostError("conflict", "找不到本群中的原消息，请重新选择。");
    return this.readPost(groupId, post, true);
  }

  private readPost(groupId: Id, post: SavedPost, dispatchComplete: boolean): BotGroupPost {
    const replies = post.targetIds.flatMap((id) => {
      const request = this.getRequest(groupAskId(groupId, post.id, id));
      return request ? [this.status(request)] : [];
    });
    const { peer, sourceSessionId: _source, automaticMention, origin, coordinationPending: _pending, closedForDispatch:_closed, autoRequest: _auto, ...display } = post;
    if (_auto && display.coordination) display.coordination={...display.coordination,requestedIds:_auto.targets};
    return { ...display, ...(_auto && !post.coordination ? { acknowledgement: true as const } : {}),
      ...(peer ? { kind: automaticMention ? "mention" : peer.kind } : {}), replies, dispatchComplete,
      ...(origin ? { discussion:{kind:origin.kind, version:origin.version, image:origin.image} } : {}) };
  }

  discussionOrigin(groupId: Id, postId: Id) { return this.groupPost(groupId, postId)?.origin; }

  post(groupId: Id, raw: Record<string, unknown>, source?: () => DiscussionOrigin, device?: DeviceGroupTurn): Promise<BotGroupPost> {
    return this.serial(`group:${groupId}`, async () => {
      device?.check();
      const group = this.group(groupId);
      const id = boundedText(raw.id, "消息编号", 80);
      if (!/^[\w-]+$/u.test(id)) throw new HostError("bad_request", "消息编号有误。");
      const text = boundedText(raw.text, "消息", 20_000);
      const targetIds = this.botIds(raw.targetIds, 0).sort();
      if (device && (!targetIds.length || raw.organize!=="discuss" || source)) throw new HostError("bad_request","请从设备上明确选择这次讨论的成员。");
      const old = this.store.db.prepare("SELECT group_id, data, dispatched FROM studio_bot_group_posts WHERE id = ?").get(id) as PostRow | undefined;
      const previous = old ? JSON.parse(old.data) as SavedPost : undefined;
      if (device && previous && !device.owns(previous.id))throw new HostError("conflict","原群消息不属于本次设备授权，请刷新重试。");
      if(source && group.policy) throw new HostError("read_only","项目协作群只接受独立文本讨论，请在群中核对要分享的摘要。");
      const scope=groupScope(this.host,this,group,raw.scope,targetIds,text);
      const ids = raw.attachments === undefined ? [] : raw.attachments;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length)
        throw new HostError("bad_request", "请提供不重复的图片编号。");
      if (ids.length && (source || scope?.invite && !scope.invite.direct)) throw new HostError("bad_request", "转发或邀请讨论时不能追加图片。");
      if (previous && !isDeepStrictEqual(previous.images?.map(image => image.id) ?? [], ids))
        throw new HostError("conflict", "本次发送的图片已变化。");
      const images = this.f.attachments.messageImages(ids);
      if (images.some(image => !image.mime.startsWith("image/") || !existsSync(image.path)))
        throw new HostError("bad_request", "图片不可用，请重新添加。");
      const media = images.length ? { images: images.map(({ id, path }) => ({ id, path })) } : {};
      if(scope?.batch&&id!==scope.batch.id+"-"+scope.batch.index || previous&&!isDeepStrictEqual(previous.scope?.batch,scope?.batch))
        throw new HostError("conflict","本次发送的消息分组已变化。");
      if(previous && (!!previous.scope!==!!scope || previous.scope?.workspaceId!==scope?.workspaceId || !isDeepStrictEqual(previous.scope?.invite,scope?.invite))) throw new HostError("conflict","消息项目或受邀人发生变化。");
      if (raw.natural !== undefined && raw.organize === undefined) throw new HostError("bad_request","请从项目群发送消息。");
      if (raw.organize !== undefined) {
        assertBotsEnabled(this.store);
        const mode = raw.organize;
        if (source || scope?.invite || raw.coordination !== undefined || (mode !== "discuss" && mode !== "collaborate" && mode !== "relay"))
          throw new HostError("bad_request", "请从群内直接发起自动讨论。");
        // Compare the requested recipients, not the roster chosen after the first delivery.
        const natural = raw.natural as GroupPostInput["natural"];
        if (natural !== undefined && (!natural || !scope?.workspaceId || scope.batch || !group.policy || natural.mode !== group.policy.mode ||
          mode !== "discuss" || (natural.topicId !== null && typeof natural.topicId !== "string") ||
          natural.defaultWorkspaceId !== undefined && natural.defaultWorkspaceId !== (group.policy.workspaceId ?? null)))
          throw new HostError("conflict","项目或开工规则已变化，请核对后重新发送。");
        const automatic=!device && natural?.autoDispatch===true;
        if (automatic && (natural.mode!=="direct" || natural.defaultWorkspaceId===undefined))
          throw new HostError("conflict","请核对本群的默认项目和自动开工规则。");
        const autoRequest = { mode, targets: targetIds, ...(device ? {device:true as const}:{}), ...(natural ? {natural:{mode:natural.mode,topicId:natural.topicId,
          ...(automatic ? {autoDispatch:true as const,defaultWorkspaceId:natural.defaultWorkspaceId} : {})}} : {}) };
        if (previous) {
          if (old?.group_id !== groupId || previous.text !== text || !isDeepStrictEqual(previous.autoRequest, autoRequest))
            throw new HostError("conflict", "消息编号已用于另一条群消息。");
          return this.readPost(groupId, previous, true);
        }
        if (natural && (latestGroupTopic(this.posts(groupId))?.id ?? null) !== natural.topicId)
          throw new HostError("conflict","群里已有新话题，请核对消息后再发。");
        const choice = chooseChair(this.host, group, group.memberIds.map(member => this.bot(member)), scope, targetIds);
        const record = { id, text, ...media, createdAt: new Date().toISOString(), scope, autoRequest, targetIds: choice.targetIds };
        const { targetIds: _targets, ...chair } = choice;
        const coordination: NonNullable<BotGroupPost["coordination"]> = { ...chair, mode, automatic: true, organized: true, rootId: id, stage: "input",requestedIds:targetIds,
          ...(device ? {device:true as const}:{}),
          ...(scope && group.policy ? {defaultWorkspaceId:group.policy.workspaceId ?? null} : {}),
          ...(natural ? {rule:natural.mode, priorId:natural.topicId} : {}) };
        const root = { ...record, coordination };
        this.coordinations.start(groupId, root, images, automatic, device);
        return this.readPost(groupId, root, true);
      }
      if (previous?.autoRequest) throw new HostError("conflict", "消息编号已用于自动讨论。");
      const coordination = parseCoordination(raw.coordination ?? (scope && targetIds.length ? {mode:"discuss",hostId:targetIds[0]} : undefined), id, targetIds);
      if (scope?.invite?.direct && (coordination?.mode !== "discuss" || coordination.automatic))
        throw new HostError("bad_request", "跨团队提及仅限本次讨论。");
      if (scope?.invite?.direct && coordination && targetIds.length === 1) {
        // One named guest answers once, without a separate opinion and summary.
        coordination.organized = true;
        coordination.directReply = true;
      }
      if (coordination && source) throw new HostError("bad_request", "请从普通群消息发起协作讨论。");
      if (previous && (previous.coordination?.mode !== coordination?.mode || previous.coordination?.hostId !== coordination?.hostId || previous.coordination?.automatic !== coordination?.automatic ||
        (previous.coordination && previous.coordination.stage !== "input"))) throw new HostError("conflict", "这条群消息的协作方式或汇总成员已变化。");
      const origin = source?.();
      if (previous && previous.origin?.fingerprint !== origin?.fingerprint) throw new HostError("conflict","群消息的来源或版本已变化。");
      if (previous && (previous.author || old?.group_id !== groupId || previous.text !== text || JSON.stringify(previous.targetIds) !== JSON.stringify(targetIds))) throw new HostError("conflict", "消息编号已用于另一条群消息。");
      if (previous && old?.dispatched) return this.readPost(groupId, previous, true);
      const record = previous ?? { id, text, ...media, targetIds, createdAt: new Date().toISOString(), origin, scope };
      if (coordination) {
        if (previous) throw new HostError("conflict", "已有讨论未完成派发。");
        const root = { ...record, coordination };
        this.coordinations.start(groupId, root, images);
        return this.readPost(groupId, root, true);
      }
      if (!previous) {
        assertBotsEnabled(this.store);
        if (targetIds.some((target) => !group.memberIds.includes(target) || !acceptsBotMessages(this.findBot(target)))) throw new HostError("bad_request", "请选择已启用的团队成员。");
        this.insertGroupPost(groupId, record);
      }
      await this.dispatchPost(group, record);
      return this.readPost(groupId, record, true);
    });
  }

  revokeGuest(groupId:Id, postId:Id) {
    const post=this.groupPost(groupId,postId);
    if(!post?.scope?.invite) throw new HostError("not_found","找不到这次临时邀请。");
    this.coordinations.stop(groupId,postId);
    this.store.db.prepare("UPDATE studio_bot_group_posts SET data=json_set(data,'$.scope.revoked',json('true')) WHERE group_id=? AND id=?").run(groupId,postId);
    this.publish({type:"bot-group-posts.changed",groupId});
    return {ok:true as const};
  }

  recordDirectWork(groupId:Id,id:Id,text:string,workspaceId:Id,rule:"direct"|"plan"="direct") {
    // The appointment and its timeline anchor are one transaction, with no separate message dispatch.
    if(!this.store.db.isTransaction || this.group(groupId).policy?.mode!==rule || !/^[\w-]{1,80}$/u.test(id))
      throw new HostError("conflict","请重新核对直接交办设置。");
    const post:SavedPost={id,text,targetIds:[],createdAt:new Date().toISOString(),scope:{workspaceId}};
    this.store.db.prepare("INSERT INTO studio_bot_group_posts (id, group_id, created_at, data, dispatched) VALUES (?, ?, ?, ?, 1)")
      .run(id,groupId,post.createdAt,JSON.stringify(post));
  }

  private insertGroupPost(groupId: Id, post: SavedPost): void {
    this.store.db.prepare("INSERT INTO studio_bot_group_posts (id, group_id, created_at, data) VALUES (?, ?, ?, ?)").run(post.id, groupId, post.createdAt, JSON.stringify(post));
    this.publish({ type: "bot-group-posts.changed", groupId });
  }

  private askableMembers(group: BotGroup, senderId: Id, source: SavedPost) {
    return group.memberIds.filter(id => id !== senderId).flatMap(botId => {
      const bot = this.findBot(botId);
      return bot && acceptsBotMessages(bot) && bot.preferences?.allowGroupAsk !== false && this.visiblePost(group.id,source,bot) ? [{ botId, name: bot.name }] : [];
    });
  }

  // Explicit forwarding and autonomous collaboration have different opt-outs. Do not use the personal peer directory here.
  groupRecipients(sessionId: Id, requestId: Id) {
    assertBotsEnabled(this.store);
    const request = this.getRequest(requestId);
    if (!request?.group || request.sessionId !== sessionId) throw new HostError("read_only", "找不到本会话的团队请求。");
    this.checkGroupAccess(sessionId, request);
    const item = this.store.getItem(inboxId(requestId));
    const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
    const post = this.groupPost(request.group.groupId, request.group.postId);
    if (!post || post.author || item?.type !== "user" || item.sessionId !== sessionId || item.delivery || !item.raw?.itemId ||
        turn?.type !== "turn" || turn.state !== "running" || turn.turnId !== item.raw.turnId || !inTurn(this.requireSession(sessionId).status))
      throw new HostError("read_only", "只能在处理当前用户群消息时查转问成员。");
    return this.askableMembers(this.group(request.group.groupId), request.botId,post);
  }

  async askGroupMember(sessionId: Id, requestId: Id, botId: Id, rawText: string, kind?: BotPeerKind): Promise<BotGroupPost> {
    const request = this.getRequest(requestId);
    if (!request?.group || request.sessionId !== sessionId) throw new HostError("bad_request", "找不到本会话的团队请求。");
    const { groupId, postId } = request.group;
    const text = boundedText(rawText, "问题", 20_000);
    return this.serial(`group:${groupId}`, async () => {
      assertBotsEnabled(this.store);
      const group = this.group(groupId);
      const session = this.requireSession(sessionId);
      const message = this.store.getItem(inboxId(requestId));
      const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
      if (session.archivedAt || !inTurn(session.status) || message?.type !== "user" || message.delivery !== undefined || !message.raw?.itemId
        || turn?.type !== "turn" || turn.state !== "running" || turn.turnId !== message.raw.turnId) {
        throw new HostError("bad_request", "只能在处理当前团队消息时向成员提问。");
      }
      const sourcePost = this.groupPost(groupId, postId);
      if(group.policy) throw new HostError("read_only","项目协作期间仅允许独立文本讨论。");
      if (!sourcePost || sourcePost.author && !kind) throw new HostError("bad_request", "请直接回复这条 Bot 提问。收到用户的新消息后可以继续转问。");
      if (botId === request.botId || !group.memberIds.includes(botId) || !group.memberIds.includes(request.botId)
        || !acceptsBotMessages(this.findBot(botId)) || !this.findBot(request.botId)?.enabled) {
        throw new HostError("bad_request", "请选择这个群里另一位已启用的成员。");
      }
      if (!kind && this.findBot(botId)?.preferences?.allowGroupAsk === false) throw new HostError("read_only", "这个 Bot 不接收其他 Bot 的提问。");
      if (!this.visiblePost(groupId,sourcePost,this.bot(request.botId)) || !this.visiblePost(groupId,sourcePost,this.bot(botId)))
        throw new HostError("read_only","这条群消息的来源项目不再对双方可见。");
      const rootPostId = sourcePost.rootPostId ?? sourcePost.id;
      const questionId = kind ? peerId("group-peer", groupId, rootPostId, request.botId, botId, kind)
        : peerId("bot-group-question", requestId, botId);
      const old = this.store.db.prepare("SELECT group_id, data, dispatched FROM studio_bot_group_posts WHERE id = ?").get(questionId) as PostRow | undefined;
      const previous = old && JSON.parse(old.data) as SavedPost;
      if (old && (!previous?.author || previous.author.botId !== request.botId || old.group_id !== groupId || previous.text !== text || previous.peer?.kind !== kind)) {
        throw new HostError("conflict", "这条消息已经向该成员提过问。");
      }
      if (kind) {
        const actor = this.peerActor(sessionId);
        if (actor.bot.id !== request.botId || !this.peerEnabled(this.bot(botId))) throw new HostError("read_only", "双方都需要允许主动协作。");
        if (!previous && this.groupPeerPosts(groupId, rootPostId).length >= 12) throw new HostError("conflict", "本条群消息的协作已达到上限，请汇总后交由用户继续。");
      }
      const post: SavedPost = previous ?? { id: questionId, text, rootPostId, targetIds: [botId], createdAt: new Date().toISOString(),
        author: { botId: request.botId, botName: request.botName },
        ...(kind ? { sourceSessionId: sessionId, peer: { kind, senderBotId: request.botId, senderName: request.botName, rootRequestId: rootPostId, parentRequestId: requestId } } : {}) };
      if (!previous) this.insertGroupPost(groupId, post);
      if (!old?.dispatched) await this.dispatchPost(group, post);
      return this.readPost(groupId, post, true);
    });
  }

  private groupPost(groupId: Id, postId: Id): SavedPost | undefined {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_group_posts WHERE group_id = ? AND id = ?").get(groupId, postId) as { data: string } | undefined;
    return row && JSON.parse(row.data) as SavedPost;
  }

  private groupPeerPosts(groupId: Id, rootPostId: Id): SavedPost[] {
    const rows = this.store.db.prepare(`SELECT data FROM studio_bot_group_posts
      WHERE group_id = ? AND json_extract(data, '$.rootPostId') = ?`).all(groupId, rootPostId) as unknown as { data: string }[];
    return rows.map(({ data }) => JSON.parse(data) as SavedPost);
  }

  private async dispatchPost(group: BotGroup, record: SavedPost): Promise<void> {
    // A pending legacy @ extracted from reply prose has no tool-selected recipient. Keep its history only.
    if (record.automaticMention) {
      this.store.db.prepare("UPDATE studio_bot_group_posts SET dispatched=1 WHERE id=? AND group_id=?").run(record.id, group.id);
      return;
    }
    if (record.targetIds.length && (this.group(group.id).policy || this.groupPost(group.id,record.id)?.closedForDispatch)) throw new HostError("read_only","群已改用独立文本讨论，请重新发送。");
    await Promise.all(record.targetIds.map(async (botId) => {
      const id = groupAskId(group.id, record.id, botId);
      if (!this.group(group.id).memberIds.includes(botId)) return;
      const prior = this.getRequest(id);
      const bot = this.findBot(botId);
      if (!bot || !acceptsBotMessages(bot) || !botsEnabled(this.store) || (record.author && !record.peer && !record.automaticMention && bot.preferences?.allowGroupAsk === false && !prior)) return;
      const chat = this.store.db.prepare("SELECT session_id FROM studio_bot_group_chats WHERE group_id = ? AND bot_id = ?").get(group.id, botId) as { session_id: Id | null } | undefined;
      const session = chat?.session_id ? this.store.getSession(chat.session_id) : undefined;
      const destination: BotDestination = prior?.destination ?? (session && !session.archivedAt ? { sessionId: session.id } : "new");
      let result: BotRequest;
      try {
        const attachments = record.origin?.image ? [record.origin.image] : record.images?.map(image => image.id);
        result = await this.request(botId, { id, text: prior?.text ?? record.text, destination, attachments, ...(record.sourceSessionId ? { sourceSessionId: record.sourceSessionId } : {}) },
          !!record.peer && !record.automaticMention, { groupId: group.id, postId: record.id }, undefined, false, record.peer);
      } catch (error) {
        // A Bot can be paused or removed while its earlier dispatch holds its lock.
        if (!acceptsBotMessages(this.findBot(botId)) || !botsEnabled(this.store)) return;
        throw error;
      }
      if (!this.findBot(botId)) return;
      if (result.sessionId && result.status !== "failed") {
        this.store.db.prepare(`INSERT INTO studio_bot_group_chats (group_id, bot_id, session_id) VALUES (?, ?, ?)
          ON CONFLICT(group_id, bot_id) DO UPDATE SET session_id = excluded.session_id`).run(group.id, botId, result.sessionId);
      }
    }));
    if (this.host.stopping) return;
    this.store.db.prepare("UPDATE studio_bot_group_posts SET dispatched = 1 WHERE id = ?").run(record.id);
    this.publish({ type: "bot-group-posts.changed", groupId: group.id });
  }

  approveGroupCommit(groupId:Id,postId:Id,token:unknown,allow:unknown) {
    this.coordinations.approveCommit(groupId,postId,token,allow);
  }

  stopCoordination(groupId: Id, postId: Id) {
    const post = this.groupPost(groupId, postId);
    if (!post?.coordination) throw new HostError("not_found", "找不到这次协作讨论。");
    this.coordinations.stop(groupId, post.coordination.rootId);
  }

  stopCoordinations() { this.coordinations.shutdown(); this.work.stopResolutions(); this.operations.stop(); this.completion.stop(); }

  stopGroupReply(groupId: Id, postId: Id, botId: Id): Promise<{ ok: true }> {
    return this.serial(botId, async () => {
      const post = this.store.db.prepare("SELECT data FROM studio_bot_group_posts WHERE group_id = ? AND id = ?").get(groupId, postId) as { data: string } | undefined;
      if (!post) throw new HostError("not_found", "找不到这条群聊消息。");
      const request = this.getRequest(groupAskId(groupId, postId, botId));
      if (!request || request.botId !== botId || !(JSON.parse(post.data) as SavedPost).targetIds.includes(botId)) throw new HostError("not_found", "这条 Bot 回复还没有开始。");
      const reply = this.status(request);
      if (reply.status !== "queued" && reply.status !== "running" && reply.status !== "waiting") return { ok: true };
      if ((JSON.parse(post.data) as SavedPost).coordination) {
        this.stopCoordination(groupId, postId);
        return { ok: true };
      }
      const item = this.store.getItem(inboxId(reply.id));
      if (item?.type === "user" && item.sessionId === reply.sessionId) {
        const turnId = item.raw?.itemId ? item.raw.turnId : undefined;
        if (item.delivery === "held") this.f.sessions.inbox.cancelBotRequest(item.sessionId, item.id);
        else if (item.delivery === undefined && turnId) await this.wrap(() => this.runtime.interrupt(item.sessionId, { expectedTurnId: turnId }));
        else throw new HostError("conflict", "回复正在启动，请稍后再试。");
      } else {
        this.settled({ ...reply, status: "stopped" });
      }
      this.publish({ type: "bot-group-posts.changed", groupId });
      return { ok: true };
    });
  }

  home(id: Id, reset = false, expectedHomeSessionId?: unknown): Promise<Session> {
    return this.serial(id, () => {
      const bot = this.bot(id);
      if (reset && expectedHomeSessionId !== undefined && expectedHomeSessionId !== bot.homeSessionId) {
        throw new HostError("conflict", "主聊天已切换，请重新打开主聊天。");
      }
      return this.openHome(bot, reset);
    });
  }

  ticketChat(id: Id, title: string, ticket: { sessionId: Id; workspaceId: Id; instructions: string }, validate: () => void): Promise<Session> {
    return this.serial(id, async () => {
      validate();
      const existing = this.store.getSession(ticket.sessionId);
      if (existing) return existing;
      const bot = this.bot(id);
      assertBotsEnabled(this.store);
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      return this.startChat(bot, title, { ticket: { ...ticket, validate } });
    });
  }

  mention(botId: Id, raw: Record<string, unknown>) {
    return this.mentionMany({ ...raw, recipients: [{ botId, destination: raw.destination }] });
  }

  mentionMany(raw: Record<string, unknown>) {
    const id = boundedText(raw.id, "提及编号", 80);
    if (!/^[\w-]+$/u.test(id)) throw new HostError("bad_request", "提及编号有误。");
    const recipients = this.mentionRecipients(raw.recipients);
    return this.serial(`mention:${id}`, () => this.queueMention(recipients, id, raw));
  }

  private mentionRecipients(value: unknown) {
    if (!Array.isArray(value) || !value.length) throw new HostError("bad_request", "请选择 Bot。");
    const recipients = value.map((r: unknown) => {
      if (!r || typeof r !== "object" || !("botId" in r)) throw new HostError("bad_request", "Bot 无效。");
      return { botId: boundedText(r.botId, "Bot", 200), destination: this.destination("destination" in r ? r.destination : undefined) };
    });
    if (new Set(recipients.map((r) => r.botId)).size !== recipients.length) throw new HostError("bad_request", "Bot 重复。");
    return recipients;
  }

  prepareTodoMention(value: unknown, message: unknown, record: (sessionId: Id) => void) {
    assertBotsEnabled(this.store);
    const recipients = this.mentionRecipients(value);
    const text = boundedText(message, "消息", 20_000);
    if (recipients.some(r => !acceptsBotMessages(this.bot(r.botId)))) throw new HostError("bad_request", "提及的机器人不可用，请重新选择。");
    return async (sourceSessionId: Id, images: readonly Id[], check: () => void) => {
      await this.queueMention(recipients, randomUUID(), { sourceSessionId, text }, { images, beforeSend: () => { check(); record(sourceSessionId); } });
    };
  }

  private async queueMention(recipients: { botId: Id; destination: BotDestination }[], id: Id, raw: Record<string, unknown>, opening?: { images: readonly Id[]; beforeSend(): void }) {
    assertBotsEnabled(this.store);
    const bots = recipients.map((r) => this.bot(r.botId));
    const source = this.requireSession(boundedText(raw.sourceSessionId, "发起会话", 200));
    if (bots.some((bot) => !acceptsBotMessages(bot)) || isRemoteCopy(source) || source.kind === "sub" || isBotTask(this.store, source.taskId) || source.archivedAt || source.writer === "terminal-handoff") {
      throw new HostError("bad_request", "当前会话不能代为派发 Bot 请求。");
    }
    const text = boundedText(raw.text, "消息", 20_000);
    const attachments=opening?.images ? [...opening.images] : raw.attachments??[];
    if (!Array.isArray(attachments) || attachments.length>10 || new Set(attachments).size!==attachments.length || attachments.some(id=>typeof id!=="string" || !id.trim()))
      throw new HostError("bad_request","请核对附件，单条消息最多可发 10 张图片。");
    const binding = { kind: "mention" as const, ...recipients[0]!, text, ...(recipients.length > 1 ? { others: recipients.slice(1) } : {}), ...(attachments.length ? {attachments} : {}) };
    const itemId = `bot-mention:${id}`;
    const previous = this.store.getItem(itemId);
    if (previous && (previous.sessionId !== source.id || previous.type !== "user" || JSON.stringify(previous.botLetter) !== JSON.stringify(binding))) throw new HostError("conflict", "提及编号已用于另一条消息。");
    if (attachments.length || splitFileRefItems(text).refs.length) {
      const project=this.requireLiveWorkspace(source.workspaceId);
      if (!isCommon(project) && bots.some(bot=>!botCanSeeProject(bot,project))) throw new HostError("read_only","收件人无权查看材料所在的项目，未发送。");
      this.validateChatMaterials(project,binding,source);
    }
    const title = text.split(/\r?\n/, 1)[0]!.slice(0, 100);
    if (!source.title && !previous) await this.f.sessions.renameSession(source.id, title);
    const targets = bots.map((bot, i) => `「${bot.name}」的 mentionId 为 ${bots.length === 1 ? id : `${id}:${i + 1}`}`).join("；");
    const message = `${text}\n\n【AMO Bot 提及】${targets}。若本人要求多位机器人接力交付，用 bot_collaborate 按顺序直接派卡，勿并发询问或自行执行。用户仅要求联系时，分别调用 bot_ask，text 写清给该 Bot 的问题和必要背景。仅讨论 Bot 时直接回答。派发完本次需要联系的所有 Bot 后结束本轮，各自的回信会陆续送达。`;
    const images = attachments.length ? this.f.attachments.messageImages(attachments).map(({ id, path }) => ({ id, path })) : undefined;
    opening?.beforeSend();
    this.f.sessions.inbox.resume(source.id);
    await this.f.sessions.inbox.put(source.id, message, undefined, itemId, { fromPerson: true, purpose: "work", botLetter: binding, images, queuedSkillText: opening ? text : undefined });
    return { ok: true as const };
  }

  async ask(sourceId: Id, mentionId: Id, text: string) {
    const match = /^([\w-]{1,80})(?::([1-9]\d*))?$/u.exec(mentionId);
    if (!match) throw new HostError("bad_request", "提及编号有误。");
    const item = this.store.getItem(`bot-mention:${match[1]}`);
    if (item?.type !== "user" || item.sessionId !== sourceId || !item.fromPerson || item.delivery === "expired" || item.delivery === "unsent") throw new HostError("bad_request", "找不到本会话的 Bot 提及。");
    const binding = item.botLetter;
    if (binding?.kind !== "mention") throw new HostError("bad_request", "消息未绑定 Bot。");
    const recipient = binding.others ? [binding, ...binding.others][Number(match[2]) - 1] : !match[2] ? binding : undefined;
    if (!recipient) throw new HostError("bad_request", "请选择这条消息里对应 Bot 的提及编号。");
    const id = createHash("sha256").update(`agent-mention:${mentionId}`).digest("hex");
    // Only the person can bind materials. A paraphrase supplied by bot_ask conveys no additional files.
    const attachments=binding.attachments;
    if (item.queueCancelled || attachments && !isDeepStrictEqual(attachments,item.images?.map(image=>image.id))) throw new HostError("conflict","原提及或图片已变化，请重新发送。");
    const question=withFileRefs(splitFileRefItems(text).text,splitFileRefItems(binding.text).refs);
    return this.request(recipient.botId, { id, text:question, attachments, sourceSessionId: sourceId, destination: recipient.destination }, true);
  }

  localPeerTask(taskId: Id | null): boolean {
    const task = taskId && this.store.getTask(taskId);
    if (!task || task.archivedAt || task.remote) return false;
    return !this.store.db.prepare(`SELECT 1 FROM kv, json_each(CASE WHEN json_valid(kv.value) THEN kv.value ELSE '[]' END) AS grant
      WHERE kv.key = 'remote.grants' AND json_extract(grant.value, '$.taskId') = ?`).get(task.id);
  }

  peerEnabled(bot: StudioBot): boolean {
    return acceptsBotMessages(bot) && bot.preferences?.allowPeerCollaboration !== false && (!bot.taskId || this.localPeerTask(bot.taskId));
  }

  private peerActor(sessionId: Id): { session: Session; bot: StudioBot } {
    assertBotsEnabled(this.store);
    const session = this.requireSession(sessionId);
    if (session.archivedAt || session.writer !== "workbench" || session.kind !== "main" || isRemoteCopy(session) || !this.localPeerTask(session.taskId)) {
      throw new HostError("read_only", "请在本机的有效 Bot 会话中协作。");
    }
    const row = this.store.db.prepare(`SELECT id FROM studio_bots WHERE task_id = ? AND ${activeBot}`).get(session.taskId) as { id: Id } | undefined;
    const botId = row?.id ?? activeManagementTerm(this.store, session)?.botId;
    const bot = botId && this.findBot(botId);
    if (!bot || !this.peerEnabled(bot)) throw new HostError("read_only", "请先为当前 Bot 开启主动协作。");
    return { session, bot };
  }

  private peerTurn(session: Session) {
    const [turn] = this.store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
    if (!inTurn(session.status) || turn?.type !== "turn" || turn.state !== "running") throw new HostError("read_only", "Bot 只能在当前运行回合发起协作。");
    const first = this.store.findItems(session.id, "user", { "raw.turnId": turn.turnId }, { limit: 1 })[0];
    if (first?.type === "user" && first.queuedFromDevice) throw new HostError("read_only", "此回合由其他设备发起，请在本机操作。");
    return { turn, first };
  }

  private peerGroup(sessionId: Id): BotGroup | undefined {
    const row = this.store.db.prepare("SELECT group_id FROM studio_bot_group_chats WHERE session_id = ?").get(sessionId) as { group_id: Id } | undefined;
    return row && this.group(row.group_id);
  }

  imageAvailable(id: Id) {
    try {
      const a = this.f.attachments.messageImages([id])[0];
      return !!a && a.mime.startsWith("image/") && existsSync(a.path);
    } catch { return false; }
  }

  /** The durable queue must resolve both conversations again, including after a restart. */
  chatReplyOrigin(sessionId: Id, requestId: Id, botId?: Id) {
    assertBotsEnabled(this.store);
    const denied = new HostError("conflict", "原消息、项目权限或收件人已变化，未发送。请回到原聊天核对。");
    const owner = personalChatContact(this.store, sessionId);
    const saved = this.getRequest(requestId);
    if (!owner || botId && owner.id !== botId || !saved || saved.sourceSessionId !== sessionId || saved.group ||
        saved.planningWorkspace || saved.direct || saved.duty) throw denied;
    const row = this.peerProgress(this.appointmentRequest(requestId));
    if (row.status !== "completed" || !row.sessionId || !row.result || personalChatContact(this.store, row.sessionId)?.id !== row.botId) throw denied;
    const bot = this.bot(owner.id), who = this.bot(row.botId);
    const source = this.requireSession(sessionId), original = this.requireSession(row.sessionId);
    const project = this.requireLiveWorkspace(source.workspaceId);
    for (const [actor, session] of [[bot, source], [who, original]] as const) {
      if (!actor.enabled || !actor.taskId || actor.taskId !== session.taskId || !this.localPeerTask(actor.taskId) ||
        session.archivedAt || session.holderRetired || session.writer !== "workbench" || !isCommon(project) && !botCanSeeProject(actor, project)) throw denied;
    }
    const stamp = assignmentFingerprint([sessionId, owner.id, project.id, project.path, row.id, row.botId, original.id, row.text, row.result]);
    return { row, original, project, stamp };
  }

  validateChatMaterials(project:Workspace, input:{text:string;attachments?:string[]}, session:Pick<Session,"profileId"|"options">) {
    return validateMaterials(project,input,this.requireProfile(session.profileId),session.options.model,id=>this.imageAvailable(id));
  }

  private checkChatReply(request: SavedRequest, session: Session) {
    if (!request.inReplyTo) return;
    const { stamp, project } = this.chatReplyOrigin(request.sourceSessionId!, request.inReplyTo);
    const bot = this.bot(request.botId);
    if (request.replyStamp !== stamp || request.sessionId !== session.id || personalChatContact(this.store, session.id)?.id !== bot.id ||
        !acceptsBotMessages(bot) || !this.localPeerTask(session.taskId) || session.writer !== "workbench" || session.archivedAt || session.holderRetired ||
        (request.destination === "home" ? bot.homeSessionId !== session.id : request.destination === "new" || request.destination.sessionId !== session.id) ||
        !isCommon(project) && !botCanSeeProject(bot, project)) throw new HostError("conflict", "收件人或原聊天已变化，未发送。");
    this.validateChatMaterials(project,request,session);
  }

  /** A peer grant must still be valid when the durable inbox actually starts the receiving turn. */
  validatePeerMessage(item: SessionItem): void {
    if (item.type !== "user") return;
    const peerRequestId = item.botLetter?.kind !== "mention" && item.botLetter?.peerRequestId;
    const id = peerRequestId || (item.id.startsWith("bot-request:") && item.id.slice("bot-request:".length));
    if (!id) return;
    const request = this.getRequest(id);
    if (!peerRequestId && !request?.group && !request?.inReplyTo && !request?.patrol) return;
    try {
      if (request?.patrol) this.checkPatrol(request, this.requireSession(item.sessionId));
      if (request?.inReplyTo) this.checkChatReply(request, this.requireSession(item.sessionId));
      if (request?.group && item.id === inboxId(request.id)) {
        this.checkGroupAccess(item.sessionId, request);
        // A queued preview can outlive the grant for an older discussion in the same room.
        if (!item.raw?.itemId || item.delivery) {
          const bot = this.bot(request.botId);
          for (const key of request.groupContext?.references ?? [])
            if (!this.groupReference(request.group.groupId,key,bot)) throw new Error();
        }
      }
      if (!peerRequestId) return;
      if (!request?.peer || !request.sessionId || !request.sourceSessionId) throw new Error();
      if (item.sessionId !== (item.botLetter?.kind === "request" ? request.sessionId : request.sourceSessionId)) throw new Error();
      const from = this.peerActor(request.sourceSessionId).bot;
      const to = this.peerActor(request.sessionId).bot;
      if (from.id !== request.peer.senderBotId || to.id !== request.botId) throw new Error();
      if (request.group) {
        const group = this.group(request.group.groupId);
        const post = this.groupPost(group.id,request.group.postId);
        if (group.policy || !group.memberIds.includes(from.id) || !group.memberIds.includes(to.id) ||
            !this.visiblePost(group.id,post,from) || !this.visiblePost(group.id,post,to)) throw new Error();
      }
    } catch {
      const reason = "Bot 协作授权或会话已变更，此消息已失效。";
      this.f.sessions.inbox.expire(item.id, reason);
      throw new HostError("read_only", reason);
    }
  }

  private visiblePost(groupId: Id, post: SavedPost | undefined, bot: StudioBot) {
    if (!post || post.closedForDispatch || post.scope) return false;
    const rootId = post.rootPostId ?? post.coordination?.rootId;
    const root = rootId && rootId !== post.id ? this.groupPost(groupId,rootId) : post;
    if (!root || root.closedForDispatch || root.scope) return false;
    const origin = post.origin ?? root.origin;
    if (!origin) return true;
    const project = this.store.getWorkspace(origin.workspaceId);
    return !!project && !project.archivedAt && (isCommon(project) || botCanSeeProject(bot,project));
  }

  private groupReference(groupId: Id, key: string, bot: StudioBot) {
    const reply = key.startsWith("r:") ? this.getRequest(key.slice(2)) : undefined;
    const postId = key.startsWith("p:") ? key.slice(2) : reply?.group?.groupId === groupId ? reply.group.postId : undefined;
    const post = postId && this.groupPost(groupId,postId);
    if (!post || !this.visiblePost(groupId,post,bot)) return;
    if (!reply) return { text:post.text };
    const current = this.status(reply);
    if (current.status === "completed") return { text:this.replyText(current) ?? "" };
  }

  private checkGroupAccess(sessionId: Id, request: SavedRequest) {
    const session = this.requireSession(sessionId), bot = this.bot(request.botId);
    const group = request.group && this.group(request.group.groupId);
    if(group?.policy || request.group&&this.groupPost(request.group.groupId,request.group.postId)?.closedForDispatch)
      throw new HostError("read_only","群已切换项目协作，旧消息已失效。");
    if (request.group && !this.visiblePost(request.group.groupId,this.groupPost(request.group.groupId,request.group.postId),bot))
      throw new HostError("read_only","原群消息的项目授权已变化。");
    if (!group?.memberIds.includes(bot.id) || !acceptsBotMessages(bot) || bot.taskId !== session.taskId ||
        session.id !== request.sessionId || session.archivedAt || session.writer !== "workbench" || !this.localPeerTask(session.taskId)) {
      throw new HostError("read_only", "本会话已不能读取该群消息。");
    }
  }

  /** Resolve only references attached to an input that reached this local session, never an arbitrary chat ID. */
  readMessage(sessionId: Id, itemId: Id, offset = 0, limit = 6000, part?: number) {
    const page = this.messagePage(sessionId, itemId, offset, limit, part);
    const group = part && itemId.startsWith("bot-request:") && this.getRequest(itemId.slice("bot-request:".length))?.group;
    recordReferenceRead(this.store, sessionId, group ? "group" : "bot", part ? itemId + "/" + part : itemId, page.text);
    return page;
  }

  private messagePage(sessionId: Id, itemId: Id, offset: number, limit: number, part?: number) {
    assertBotsEnabled(this.store);
    const session = this.requireSession(sessionId), item = this.store.getItem(itemId);
    const denied = new HostError("read_only", "只能读取已送达本会话的机器人协作消息。");
    if (session.archivedAt || session.writer !== "workbench" || session.kind !== "main" || !this.localPeerTask(session.taskId) ||
        item?.type !== "user" || item.sessionId !== session.id || item.delivery) throw denied;
    this.validatePeerMessage(item);
    if (item.id.startsWith("bot-request:")) {
      const request = this.getRequest(item.id.slice("bot-request:".length));
      if (!request || request.sessionId !== sessionId || !item.raw?.itemId) throw denied;
      if (request.patrol) {
        if (part === undefined) return textPage(request.text, offset, limit);
        const section = patrolIndex(request.text.slice(request.patrol.promptLength + 2),itemId)?.sections[part-1];
        if (!section) throw denied;
        return textPage(section,offset,limit);
      }
      if (!request.reportToSource && !request.group) throw denied;
      const owner = this.bot(request.botId);
      if (!acceptsBotMessages(owner) || owner.taskId !== session.taskId) throw denied;
      if (part === undefined) return textPage(request.text, offset, limit);
      const key = request.groupContext?.references[part - 1];
      if (!request.group || !key || !Number.isSafeInteger(part) || part < 1) throw denied;
      const source = this.groupReference(request.group.groupId,key,owner);
      if (!source) throw denied;
      return textPage(source.text,offset,limit);
    }
    if (part !== undefined || item.botLetter?.kind !== "reply" || item.botLetter.recordOnly || !item.botLetter.peerRequestId ||
        !(itemId.startsWith("bot-reply:") || itemId.startsWith("bot-peer-reply:"))) throw denied;
    return textPage(item.botLetter.text, offset, limit);
  }

  peerCandidates(sessionId: Id, forWorkItem = false) {
    const { session, bot } = this.peerActor(sessionId);
    const group = this.peerGroup(session.id);
    const tasks = !group ? this.store.listTasks().filter(t => !t.archivedAt && !t.remote && !t.botId && (t.holderBot || t.capabilityBots?.length)) : [];
    const loads = botWorkLoads(tasks, this.store.sessionsForTasks(tasks.map(t => t.id)));
    return this.botRows().map((row) => this.readBot(row, true)).filter((candidate) =>
      candidate.id !== bot.id && this.peerEnabled(candidate) && (!group || group.memberIds.includes(candidate.id))
      && this.profiles.some((profile) => profile.id === candidate.profileId && !profile.unavailable && (!forWorkItem || supportsReadOnlyBotRuntime(profile.runtime))))
      .map((candidate) => ({ id: candidate.id, name: candidate.name, purpose: textPreview(candidate.purpose, 240), workspaceId: candidate.workspaceId,
        ...(!group ? { skills: candidate.skills?.map(s => s.name) ?? [], load: loads.get(candidate.id) ?? { running: 0, waiting: 0, pending: 0 } } : {}),
        chats: group || !candidate.taskId ? [] : this.chats(candidate.id).filter((chat) => this.peerChatUsable(chat, candidate)).map((chat) => ({ id: chat.id, title: chat.title })) }));
  }

  authorizeWorkItemHandoff(sessionId: Id, targetId: Id) {
    const { session } = this.peerActor(sessionId);
    this.peerTurn(session);
    if (!this.peerCandidates(sessionId, true).some((candidate) => candidate.id === targetId)) {
      throw new HostError("read_only", "请选择允许主动协作且能担任主控的另一位 Bot。");
    }
  }

  private peerChatUsable(session: Session, bot: StudioBot): boolean {
    return session.taskId === bot.taskId && !session.archivedAt && session.kind === "main" && session.writer === "workbench"
      && !isRemoteCopy(session) && !this.peerGroup(session.id);
  }

  async contactPeer(sessionId: Id, raw: { botId: Id; kind: BotPeerKind; text: string; destination?: BotDestination }) {
    // 2026-12-11 (plans/bot-card-holder.md): Bots only ask each other. Work another Bot must deliver goes on a card its lead dispatches.
    if (raw.kind !== "question") throw new HostError("bad_request", "Bot 之间只能提问。要别的 Bot 交付工作，请由主控派卡给它。");
    const { session, bot } = this.peerActor(sessionId);
    const { turn, first } = this.peerTurn(session);
    const target = this.bot(raw.botId);
    if (target.id === bot.id || !this.peerEnabled(target)) throw new HostError("read_only", "请选择另一位允许主动协作的本机 Bot。");
    const group = this.peerGroup(session.id);
    if (group) {
      // Group mail always stays in its room, with the source request and member IDs verified by the Host.
      if (raw.destination !== undefined || first?.type !== "user" || !first.id.startsWith("bot-request:")) throw new HostError("bad_request", "请在当前群消息中选择同群 Bot。");
      const post = await this.askGroupMember(session.id, first.id.slice("bot-request:".length), target.id, raw.text, raw.kind);
      return post.replies[0];
    }
    const destination = this.destination(raw.destination);
    if (typeof destination === "object" && !this.peerChatUsable(this.requireSession(destination.sessionId), target)) {
      throw new HostError("bad_request", "请选择接收 Bot 的本机单聊。");
    }
    const previousId = first?.type === "user" && first.botLetter?.kind !== "mention" ? first.botLetter?.peerRequestId : undefined;
    const previous = previousId ? this.getRequest(previousId) : undefined;
    const rootRequestId = previous?.peer?.rootRequestId ?? peerId("peer-root", session.id, turn.turnId);
    const id = peerId("peer", rootRequestId, bot.id, target.id, raw.kind);
    return this.serial(`peer-root:${rootRequestId}`, () => {
      const used = this.store.db.prepare("SELECT count(*) AS count FROM studio_bot_requests WHERE json_extract(data, '$.peer.rootRequestId') = ?").get(rootRequestId) as { count: number };
      if (used.count >= 12 && !this.getRequest(id)) throw new HostError("conflict", "本条协作已达到转交上限，请汇总后交由用户继续。");
      return this.request(target.id, { id, text: raw.text, sourceSessionId: session.id, destination }, true, undefined, undefined, false,
        { kind: raw.kind, senderBotId: bot.id, senderName: bot.name, rootRequestId, ...(previous ? { parentRequestId: previous.id } : {}) });
    });
  }

  async replyToPeer(sessionId: Id, requestId: Id, stage: BotPeerReplyStage, rawText: string, operationId: Id, needsReply = false) {
    const { session, bot } = this.peerActor(sessionId);
    this.peerTurn(session);
    const request = this.getRequest(requestId);
    if (!request?.peer || !request.reportToSource || request.sessionId !== session.id || request.botId !== bot.id || !request.sourceSessionId
      || request.status === "failed" || request.status === "stopped") {
      throw new HostError("not_found", "找不到发到当前会话的 Bot 协作请求。");
    }
    const source = this.peerActor(request.sourceSessionId);
    if (source.bot.id !== request.peer.senderBotId) throw new HostError("conflict", "原发送 Bot 的会话已变更。");
    const text = boundedText(rawText, "回报内容", 20_000);
    if (needsReply && stage !== "progress") throw new HostError("bad_request", "只有进度回报可以要求对方立即处理。");
    const itemId = `bot-peer-reply:${peerId(request.id, stage, stage === "progress" ? operationId : stage)}`;
    const heading = `${bot.name} · ${stage === "accepted" ? "已接单" : stage === "completed" ? "已回报结果" : "进度回报"}`;
    return this.serial(`peer-reply:${request.id}`, async () => {
      // The serial queue can outlive a membership change. A display-only receipt skips normal inbox dispatch.
      const original = this.store.getItem(inboxId(request.id));
      if (original?.type !== "user" || original.sessionId !== sessionId || original.delivery || !original.raw?.itemId) {
        throw new HostError("read_only", "只能回报已经送达当前会话的协作请求。");
      }
      this.validatePeerMessage(original);
      const saved = this.store.getItem(itemId);
      const silent = stage !== "completed" && !needsReply;
      if (saved?.type === "user" && saved.botLetter?.kind === "reply" && (saved.botLetter.text !== text ||
          (stage === "progress" && !!saved.botLetter.recordOnly !== silent))) {
        throw new HostError("conflict", "此回报已送达，请新增一条进度。");
      }
      if (!saved && stage !== "completed" && this.store.getItem(`bot-peer-reply:${peerId(request.id, "completed", "completed")}`)) {
        throw new HostError("conflict", "这次协作已回报结果。");
      }
      const botLetter = { kind: "reply" as const, heading, text, peerRequestId: request.id, peerStage: stage };
      if (!saved) {
        if (silent) this.f.sessions.inbox.recordBotProgress(source.session.id, itemId, botLetter);
        else {
          const header = `【Bot 协作回报】${heading}${needsReply ? "（需要你处理）" : ""}\n请求编号：${request.id}\n\n`;
          const excerpt = botExcerpt(text, itemId, 300);
          await this.f.sessions.inbox.put(source.session.id, header + excerpt, undefined, itemId,
            { afterTurn: true, purpose: "notification", botLetter, communication: { kind: "bot", content: text, payloadChars: excerpt === text ? text.length : 300, originalChars: header.length + text.length } });
        }
      }
      if (!saved) this.publish({ type: "bots.changed" });
      const recorded = saved?.type === "user" && saved.botLetter?.kind === "reply" ? !!saved.botLetter.recordOnly : silent;
      return { requestId, stage, status: recorded ? "recorded" as const : "queued" as const };
    });
  }

  requirePlanningBot(id: Id): StudioBot {
    assertBotsEnabled(this.store);
    const bot = this.bot(id);
    const runtime = this.requireProfile(bot.profileId).runtime;
    // A planning session is launched and rechecked as read-only independently of the Bot's ordinary work.
    if (!bot.enabled || !supportsReadOnlyBotRuntime(runtime)) {
      throw new HostError("bad_request", "请选择已启用且支持隔离只读会话的机器人。");
    }
    return bot;
  }

  planningStatus(id: Id): BotRequest | undefined {
    const request = this.getRequest(id);
    return request && this.status(request);
  }

  async newChat(id: Id, raw: Record<string, unknown>, origin: "desktop" | DeviceBotBinding = "desktop"): Promise<Session> {
    const sent = await this.request(id, { id: raw.id, text: raw.text, attachments: raw.attachments, destination: "new" }, false, undefined, undefined, origin);
    if (sent.sessionId && this.store.getItem(chatMessageId(sent.id))) return this.requireSession(sent.sessionId);
    throw new HostError("conflict", sent.result ?? "这条消息未能开启聊天，请重试。");
  }

  async request(id: Id, raw: Record<string, unknown>, reportToSource = false, group?: GroupRequest, planningWorkspace?: Id, origin: false | Exclude<DirectOrigin,"device"> | DeviceBotBinding = false, peer?: BotPeerRequest, duty: boolean | PatrolRef = false, reply?: { requestId: Id; stamp: string; validate(): void }): Promise<BotRequest> {
    const deviceBinding=typeof origin==="object" ? origin : undefined;
    const direct=typeof origin==="object" ? "device" : origin;
    const requestId = boundedText(raw.id, "请求编号", 80);
    if (!/^[\w-]+$/u.test(requestId)) throw new HostError("bad_request", "请求编号有误。");
    return this.serial(id, async () => {
      const bot = this.bot(id);
      const text = boundedText(raw.text, "消息", 20_000);
      reply?.validate();
      const attachments = raw.attachments === undefined ? [] : raw.attachments;
      if (!Array.isArray(attachments) || attachments.some((attachment) => typeof attachment !== "string")) {
        throw new HostError("bad_request", "附件必须是图片编号列表。");
      }
      const source = raw.sourceSessionId === undefined ? null : this.requireSession(boundedText(raw.sourceSessionId, "发起会话", 200));
      if (source && (source.archivedAt || isRemoteCopy(source))) throw new HostError("bad_request", "请选择可用的本机会话。");
      const destination = this.destination(raw.destination);
      const previous = this.getRequest(requestId);
      if (previous) {
        if (previous.botId !== bot.id || previous.inReplyTo !== reply?.requestId || previous.replyStamp !== reply?.stamp || previous.sourceSessionId !== (source?.id ?? null) || previous.text !== text || JSON.stringify(previous.destination) !== JSON.stringify(destination) || previous.planningWorkspace !== planningWorkspace || (previous.direct === true) !== !!direct || (previous.duty === true) !== !!duty
          || (previous.directOrigin && previous.directOrigin !== direct) || !isDeepStrictEqual(previous.deviceBinding,deviceBinding)
          || !isDeepStrictEqual(previous.patrol, typeof duty === "object" ? duty : undefined)
          || JSON.stringify(previous.attachments ?? []) !== JSON.stringify(attachments)
          || JSON.stringify(previous.group) !== JSON.stringify(group) || JSON.stringify(previous.peer) !== JSON.stringify(peer)) {
          throw new HostError("conflict", "请求编号已用于另一条 Bot 消息。");
        }
        // A renderer can lose the response halfway through a batch. Only requeue an undelivered
        // person-to-Bot request, never repeat a turn or reopen an agent relay or a scheduled job.
        const personRetry = !group && !peer && !planningWorkspace && !duty && !reportToSource && !previous.reportToSource;
        if ((direct || personRetry) && previous.status === "failed" && !this.store.getItem(direct ? chatMessageId(requestId) : inboxId(requestId))) {
          const retry: SavedRequest = { ...previous, status: "queued", settledAt: undefined, result: undefined };
          this.store.db.prepare("UPDATE studio_bot_requests SET data = ?, delivered = 0 WHERE id = ?").run(JSON.stringify(retry), requestId);
          return this.deliver(retry);
        }
        return this.deliver(previous);
      }
      assertBotsEnabled(this.store);
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      if (!direct && !planningWorkspace && !duty && !acceptsBotMessages(bot)) throw new HostError("conflict", "这个 Bot 已关闭接收消息。");
      if (source?.taskId && source.taskId === bot.taskId) throw new HostError("bad_request", "请在当前 Bot 会话直接发送消息。");
      const queued: SavedRequest = { id: requestId, ...(reply ? { inReplyTo: reply.requestId, replyStamp: reply.stamp } : {}), botId: id, botName: bot.name, sourceSessionId: source?.id ?? null, destination, sessionId: null, text, createdAt: new Date().toISOString(), status: "queued", ...(reportToSource ? { reportToSource: true } : {}), ...(group ? { group } : {}), ...(peer ? { peer } : {}), ...(planningWorkspace ? { planningWorkspace } : {}), ...(duty ? { duty: true } : {}), ...(direct ? { direct: true } : {}), ...(attachments.length ? { attachments } : {}) };
      if (direct) queued.directOrigin = direct;
      if (deviceBinding) queued.deviceBinding=deviceBinding;
      if (typeof duty === "object") queued.patrol = duty;
      this.store.db.prepare("INSERT INTO studio_bot_requests (id, bot_id, source_session_id, created_at, data) VALUES (?, ?, ?, ?, ?)").run(requestId, id, queued.sourceSessionId, queued.createdAt, JSON.stringify(queued));
      if (peer) this.publish({ type: "bots.changed" });
      return this.deliver(queued);
    });
  }

  async worker(id: Id, target?: WorkerTarget, operationInput?: unknown) {
    return this.serial(`worker:${id}`, async () => {
      const leads = new BotLeadStore(this.store);
      const operationId = operationInput === undefined ? botWorkerOperationId(id) : boundedText(operationInput, "operationId", 200);
      const fingerprint = leadFingerprint({ action: "worker", requestId: id });
      const operation = !target ? leads.beginOperation(operationId, fingerprint) : null;
      const prior = operation?.receipt ?? (!target ? leads.requestAcceptance(id) : null);
      if (prior && prior.action !== "worker") throw new HostError("conflict", "该请求已由机器人主控承接，请打开原任务。", { reason: "source-already-accepted", receipt: prior });
      const record = this.getRequest(id);
      if (!record || record.direct) throw new HostError("not_found", "找不到 Bot 请求。");
      if (record.planningWorkspace && !target) throw new HostError("conflict", "这条 Plane 请求由 Studio 创建执行任务，请从原单进入。");
      const previous = this.store.db.prepare("SELECT task_id FROM studio_bot_workers WHERE request_id = ?").get(id) as { task_id: Id } | undefined;
      const previousTask = previous && this.requireTask(previous.task_id);
      const previousSession = previousTask && (target ? orderWorkerSession(this.store, previousTask.id, target.workspaceId)
        : this.store.listSessions({ taskId: previousTask.id }).find((session) => !session.parentId));
      if (previousTask && (previousSession || !target)) {
        if (!target && prior && !operation?.receipt) leads.finishOperation(operationId, prior);
        return { task: previousTask, session: previousSession ?? null, ...(prior ? { receipt: prior } : {}) };
      }
      assertBotsEnabled(this.store);
      const request = this.status(record);
      if (request.status !== "completed" || !request.result) throw new HostError("conflict", "Bot 提供结论后再创建执行任务。");
      const bot = this.bot(request.botId);
      if (target && !bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      const source = request.sourceSessionId ? this.store.getSession(request.sourceSessionId) : undefined;
      const workspaceId = target?.workspaceId ?? source?.workspaceId ?? bot.workspaceId;
      const workspace = workspaceId ? this.requireLiveWorkspace(workspaceId) : null;
      if (!workspace || isCommon(workspace)) throw new HostError("bad_request", "请在 Git 项目中发起审核，或设置 Bot 的默认 Git 项目。");
      const title = target?.title ?? `处理${bot.name}的结论 · ${request.text}`.slice(0, 80);
      const description = target?.text ?? `【原请求】\n${request.text}\n\n【Bot 结论】\n${request.result}`;
      const collaboration: CommunicationSpec = { kind: target ? "assignment" : "handoff" };
      const firstSession: NewSessionInput = {
        profileId: bot.profileId, options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: this.requireProfile(bot.profileId).runtime === "claude" ? "acceptEdits" : "workspace-write" },
        text: target?.text ?? `在这个独立 worktree 核实并处理 Bot 的结论，保留验证证据。\n${handoffReference(description, request.id)}`,
      };
      if (previousTask) {
        if (previousTask.archivedAt || previousTask.workspaceId !== workspace.id) throw new HostError("conflict", "已创建的执行任务不可用，请检查任务和项目。");
        const worktree = await createForkWorktree(workspace.path, workspace.path, undefined, target?.commit, {
          store: this.store,
          settings: resolveProjectWorktreeSettings(this.store, workspace.id),
          promptHint: title,
        });
        try {
          // serial() already keeps the Store open until this retry has committed or rolled back.
          if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未启动重试会话。");
          rememberDirectWorktree(this.store, worktree, workspace, previousTask.id, "task");
          const session = await this.f.tasks.startSession({ taskId: previousTask.id, topicId: null, collaboration }, workspace, firstSession, worktree.cwd);
          return { task: this.requireTask(previousTask.id), session };
        } catch (error) {
          if (!this.store.listSessions({ taskId: previousTask.id }).some((session) => session.cwd === worktree.cwd)) {
            throw await rollbackDirectCheckout(this.store, worktree, error);
          }
          throw error;
        }
      }
      const register = (task: Task) => {
        if (!target) {
          const winner = leads.requestAcceptance(id);
          if (winner) throw new HostError("conflict", "该请求已有承接任务，请打开原任务。", { reason: "source-already-accepted", receipt: winner });
          const receipt = { operationId, action: "worker" as const, taskId: task.id, topicId: task.topicId };
          leads.finishOperation(operationId, receipt);
          leads.claimAcceptance(botRequestSourceKey(id), operationId);
        }
        this.store.db.prepare("INSERT INTO studio_bot_workers (request_id, task_id) VALUES (?, ?)").run(id, task.id);
        const entry = contactFromRequest(this.store, id);
        if (entry && !target) rememberContact(this.store, task.id, entry);
        target?.link(task);
      };
      const result = await this.f.tasks.createTask({ title, workspaceId: workspace.id, topicId: target?.topicId, worktree: { commit: target?.commit, sparse: false }, description: description.slice(0, TASK_DESCRIPTION_MAX), firstSession, [assignmentContext]: collaboration }, register);
      const receipt = !target ? leads.operation(operationId)?.receipt : null;
      if (receipt?.action === "worker") this.publish({ type: "bots.changed" });
      return { ...result, ...(receipt?.action === "worker" ? { receipt } : {}) };
    });
  }

  /** Only the active native turn can redirect a conversation. Held messages do not own it yet. */
  focusConversations() {
    const rows = this.store.db.prepare(`SELECT r.* FROM studio_bot_requests r JOIN sessions s ON s.id=r.session_id
      WHERE r.delivered=1 AND s.archived_at IS NULL AND s.status IN ('running','awaiting-approval','awaiting-answer','awaiting-review')
      AND json_extract(r.data,'$.status')='queued' AND (r.source_session_id IS NOT NULL OR json_extract(r.data,'$.group') IS NOT NULL)`).all() as unknown as RequestRow[];
    return rows.flatMap(row => {
      const request = this.fromRequestRow(row);
      if (!request.sessionId || !["running","waiting"].includes(this.status(request).status)) return [];
      return [{ sessionId: request.sessionId, source: request.sourceSessionId ?? undefined, groupId: request.group?.groupId, postId: request.group?.postId }];
    });
  }

  requests(source: Id | null): BotRequest[] {
    const sql = source === null ? "SELECT * FROM studio_bot_requests WHERE json_extract(data, '$.direct') IS NULL ORDER BY created_at DESC LIMIT 100" : "SELECT * FROM studio_bot_requests WHERE source_session_id = ? ORDER BY created_at DESC LIMIT 100";
    const stmt = this.store.db.prepare(sql);
    const leads = new BotLeadStore(this.store);
    return ((source === null ? stmt.all() : stmt.all(source)) as unknown as RequestRow[]).map((row) => {
      const request = this.peerProgress(this.status(this.fromRequestRow(row)));
      const acceptance = leads.requestAcceptance(request.id);
      return acceptance ? { ...request, acceptance } : request;
    });
  }

  /** Only follow recorded requests from this conversation. A chat's hosting task is never its assignment. */
  responsibilityInteractions(kind: string, id: Id, sessionId: Id | null, visible: ReadonlySet<Id>) {
    const session = sessionId && this.store.getSession(sessionId);
    const source = session && session.taskId && this.store.getTask(session.taskId);
    const group = kind === "group" && this.groups().find(g => g.id === id);
    if (!group && (!session || !source || source.archivedAt || source.remote || session.archivedAt || session.holderRetired ||
      session.runtime === "remote" || session.writer !== "workbench" || (kind === "bot" ? personalChatContact(this.store, session.id)?.id !== id ||
        !this.localPeerTask(source.id) : kind !== "task" || source.id !== id || !!source.botId))) return [];
    const leads = new BotLeadStore(this.store);
    const list = (sql: string, key: string) => (this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE " + sql + " ORDER BY created_at DESC LIMIT 100")
      .all(key) as unknown as RequestRow[]).map(row => this.fromRequestRow(row));
    const rows = group ? list("json_extract(data,'$.group.groupId')=? AND json_extract(data,'$.peer') IS NOT NULL", id)
      : list("source_session_id=? AND json_extract(data,'$.group') IS NULL", sessionId!);
    const byId = new Map<Id, SavedRequest>();
    for (const r of rows) if (!r.duty && !r.direct && !r.planningWorkspace) byId.set(r.id, r);
    if (!group) {
      // The next request may have a different source session. Require both the parent id and the original peer thread.
      const roots = [...new Set([...byId.values()].flatMap(r => r.peer ? [r.peer.rootRequestId] : []))];
      if (roots.length) {
        const more = list("json_extract(data,'$.peer.rootRequestId') IN (SELECT value FROM json_each(?)) AND json_extract(data,'$.group') IS NULL", JSON.stringify(roots));
        for (const r of more.reverse()) {
          const parent = r.peer?.parentRequestId && byId.get(r.peer.parentRequestId);
          if (parent && parent.peer?.rootRequestId === r.peer?.rootRequestId && parent.sessionId && parent.sessionId === r.sourceSessionId &&
            parent.botId === r.peer?.senderBotId && !r.duty && !r.planningWorkspace) byId.set(r.id, r);
        }
      }
    }
    const actor = (botId: Id, name: string) => ({ id: botId, name, avatar: this.findBot(botId)?.avatar });
    const worker = this.store.db.prepare("SELECT task_id FROM studio_bot_workers WHERE request_id=?");
    return [...byId.values()].flatMap(r => {
      if (group && (!r.peer || !group.memberIds.includes(r.peer.senderBotId) || !group.memberIds.includes(r.botId))) return [];
      const row = this.peerProgress(this.status(r));
      const task = leads.requestAcceptance(row.id)?.taskId ?? (worker.get(row.id) as { task_id: Id } | undefined)?.task_id;
      const chat = !group && row.sessionId && this.store.getSession(row.sessionId);
      const parent = row.peer?.parentRequestId && byId.get(row.peer.parentRequestId);
      const sender = row.peer ? actor(row.peer.senderBotId, row.peer.senderName) :
        kind === "bot" ? actor(id, this.findBot(id)?.name ?? "原机器人") : undefined;
      return [{ id: row.id, groupId: group ? group.id : undefined, createdAt: row.createdAt, text: row.text, recipient: actor(row.botId, row.botName), sender,
        parentId: parent && parent.sessionId && parent.sessionId === row.sourceSessionId && parent.botId === sender?.id ? parent.id : undefined,
        workId: task && visible.has(task) ? task : undefined,
        conversation: chat && !chat.archivedAt && !chat.holderRetired && chat.runtime !== "remote" && chat.taskId && this.store.getTask(chat.taskId)?.botId === row.botId
          ? { taskId: chat.taskId, sessionId: chat.id } : undefined,
        result: row.result, requestState: row.status, status: row.status === "completed" && row.result ? "已回复" : row.status === "failed" ? "失败" :
          row.status === "stopped" ? "已停止" : row.peerStage === "accepted" ? "已接手" : row.peerStage === "progress" ? "进行中" : "待回复" }];
    });
  }

  recentChatReplies(sessionId: Id, offset: number, limit: number) {
    const { bot } = this.work.caller(sessionId);
    const session = this.requireSession(sessionId);
    const workspace = this.requireLiveWorkspace(session.workspaceId);
    if (!bot.enabled || !isCommon(workspace) && !botCanSeeProject(bot, workspace))
      throw new HostError("read_only", "当前会话已失去原项目访问权限。");
    const rows = this.requests(sessionId).filter((r: SavedRequest) => !r.group && !r.direct && !r.planningWorkspace && !r.duty && !r.reportToSource && !r.peer);
    const latest = rows[0];
    // sendBotRequests gives each explicit recipient the same operation UUID with a numeric suffix.
    const batch = latest && /^([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})-\d+$/iu.exec(latest.id)?.[1];
    const replies = rows.filter(r => batch ? r.id.startsWith(batch + "-") && /^\d+$/u.test(r.id.slice(batch.length + 1)) : r.id === latest?.id)
      .reverse().map(r => {
        const peer = this.findBot(r.botId);
        const chat = r.sessionId && this.store.getSession(r.sessionId);
        if (!peer?.enabled || !peer.taskId || !this.localPeerTask(peer.taskId) || !isCommon(workspace) && !botCanSeeProject(peer, workspace) ||
            chat && (chat.archivedAt || chat.runtime === "remote" || chat.holderRetired || chat.taskId !== peer.taskId) || !chat && r.status === "completed")
          throw new HostError("read_only", "原请求的机器人、会话或项目范围已变化，请核对原消息。");
        return { requestId: r.id, name: r.botName, question: r.text, status: r.status, reply: r.status === "completed" ? this.replyText(r) : undefined };
      });
    const page = textPage(JSON.stringify(replies), offset, limit);
    if (latest) recordReferenceRead(this.store, sessionId, "bot", latest.id, page.text);
    return { ...page, batch: batch ?? latest?.id, count: replies.length };
  }

  private peerProgress(request: BotRequest): BotRequest {
    if (!request.peer || !request.sourceSessionId || !request.reportToSource || request.status !== "completed") return request;
    const reply = this.store.findItems(request.sourceSessionId, "user", { "botLetter.peerRequestId": request.id }, { newest: true, limit: 20 })
      .find((item) => item.type === "user" && item.botLetter?.kind === "reply" && item.botLetter.peerStage && item.delivery !== "expired" && item.delivery !== "unsent");
    const letter = reply?.type === "user" && reply.botLetter?.kind === "reply" ? reply.botLetter : undefined;
    if (!letter?.peerStage) return request;
    // The receiving model turn can finish while the work it acknowledged is still open.
    return { ...request, peerStage: letter.peerStage, result: letter.text, status: letter.peerStage === "completed" ? "completed" : "waiting" };
  }

  workerHandoff(taskId: Id, requestId: Id): string | undefined {
    if (!this.store.db.prepare("SELECT 1 FROM studio_bot_workers WHERE task_id = ? AND request_id = ?").get(taskId, requestId)) return undefined;
    const request = this.getRequest(requestId);
    return request?.result ? `【原请求】\n${request.text}\n\n【Bot 结论】\n${this.replyText(request)}` : undefined;
  }

  receivedReply(sessionId: Id, requestId: Id): string | undefined {
    const request = this.getRequest(requestId);
    return request?.sourceSessionId === sessionId && request.reportToSource ? this.replyText(request) : undefined;
  }

  private replyText(request: BotRequest): string | undefined {
    // The Bot list keeps a 4000-character excerpt. The native turn still owns the complete reply.
    if (!request.sessionId || request.status !== "completed" || request.result?.length !== 4000) return request.result;
    const input = this.store.getItem(inboxId(request.id));
    if (input?.sessionId !== request.sessionId || !input.raw?.turnId) return request.result;
    const [reply] = this.store.findItems(request.sessionId, "agent", { "raw.turnId": input.raw.turnId }, { newest: true, limit: 1 });
    return reply?.type === "agent" ? reply.markdown : request.result;
  }

  appointmentRequest(id: Id): BotRequest {
    const request = this.getRequest(id);
    if (!request || request.direct) throw new HostError("not_found", "找不到 Bot 请求。");
    if (request.planningWorkspace) throw new HostError("conflict", "请从 猩球原单确认带队方式。");
    const current = this.status(request);
    return { ...current, result: this.replyText(current) };
  }

  recover(): void {
    this.coordinations.recover();
    this.work.recover();
    for (const row of this.botRows()) {
      try {
        const data = JSON.parse(row.data) as BotInput;
        this.f.duty.ensureBotMemory(row.id, data.name);
        ensureBotFiles(this.store, row.id, data);
      }
      catch (error) { this.log(`Bot data folder migration failed for ${row.id}: ${String(error)}`); }
    }
    this.host.observe((event) => {
      if (event.type === "bots.changed" || event.type === "bot-groups.changed" || event.type === "settings.updated" ||
        event.type==="workspace.upserted" || event.type==="workspace.removed") this.coordinations.checkMembers();
      if (event.type === "task.upserted") this.work.onTask(event.task.id, event.task.managerTaskId);
      else if (event.type === "task.note.added") this.work.onTask(event.note.taskId);
      else if (event.type === "checklist.upserted") this.work.onTask(event.item.taskId);
      else if (event.type === "decision.upserted" && event.decision.taskId) this.work.onTask(event.decision.taskId);
      else if (event.type === "session.upserted" && event.session.taskId) this.work.onTask(event.session.taskId);
      else if (event.type === "workspace.upserted") this.work.projectChanged(event.workspace);
      else if (event.type === "workspace.removed" || event.type === "topic.upserted" ||
          event.type === "bots.changed" || event.type === "bot-lead.changed" || event.type === "settings.updated" || event.type === "data.purged") this.work.schedule();
      if (event.type === "item.appended" || event.type === "item.updated") {
        const item = event.item;
        this.completion.settled(item);
        this.notifyForItem(item);
        if (item.type === "user" && !item.delivery && item.raw?.itemId && item.id.startsWith("bot-request:")) {
          const request = this.getRequest(item.id.slice("bot-request:".length));
          if (request?.group && request.sessionId === item.sessionId) this.rememberOrdinaryPost(request);
        }
      }
      if (event.type !== "session.upserted") return;
      this.completion.changed(event.session);
      const rows = this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE session_id = ? AND json_extract(data, '$.status') = 'queued'").all(event.session.id) as unknown as RequestRow[];
      for (const row of rows) this.status(readRequest(row));
    });
    const outstanding = this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE json_extract(data, '$.reportToSource') = 1 AND json_extract(data, '$.reported') IS NULL").all() as unknown as RequestRow[];
    for (const row of outstanding) {
      const request = this.status(this.fromRequestRow(row));
      if (["completed", "failed", "stopped"].includes(request.status)) this.report(request);
    }
    const rows = this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE delivered = 0 AND json_extract(data, '$.status') = 'queued'").all() as unknown as RequestRow[];
    for (const row of rows) {
      const request = readRequest(row);
      if (this.store.getItem(inboxId(request.id))) continue;
      void this.serial(request.botId, () => this.deliver(request)).catch((err: unknown) => this.log(`Bot request recovery failed: ${String(err)}`));
    }
    const posts = this.store.db.prepare("SELECT group_id, data FROM studio_bot_group_posts WHERE dispatched = 0 ORDER BY created_at").all() as unknown as { group_id: Id; data: string }[];
    for (const row of posts) {
      const post = JSON.parse(row.data) as SavedPost;
      void this.serial(`group:${row.group_id}`, () => this.dispatchPost(this.group(row.group_id), post)).catch((err: unknown) => this.log(`Bot group recovery failed: ${String(err)}`));
    }
  }

  private notifyForItem(item: SessionItem) {
    const notice = item.type === "approval" && item.state === "pending" ? "approval"
      : item.type === "turn" && item.state === "completed" ? "completed"
        : item.type === "turn" && item.state === "failed" ? "failed" : undefined;
    if (!notice || this.notified.has(item.id)) return;
    const session = this.store.getSession(item.sessionId);
    if (!session?.taskId || session.archivedAt) return;
    const row = this.store.db.prepare(`SELECT id, data FROM studio_bots WHERE task_id = ? AND ${activeBot}`).get(session.taskId) as { id: Id; data: string } | undefined;
    if (!row) return;
    this.notified.add(item.id);
    if (this.notified.size > 512) this.notified.delete(this.notified.values().next().value!);
    const bot = JSON.parse(row.data) as BotInput;
    if (!(bot.preferences ?? DEFAULT_BOT_PREFERENCES).notifications[notice]) return;
    this.host.emit("event", { type: "bot.notification", botId: row.id, botName: bot.name, notice, seq: this.store.lastEventSeq() });
  }

  private getRequest(id: Id): SavedRequest | undefined {
    const row = this.store.db.prepare("SELECT * FROM studio_bot_requests WHERE id = ?").get(id) as unknown as RequestRow | undefined;
    return row ? this.fromRequestRow(row) : undefined;
  }

  private fromRequestRow(row: RequestRow): SavedRequest {
    const request = readRequest(row);
    if (row.delivered && !row.session_id && request.status === "queued") return this.settled({ ...request, status: "stopped", result: "Bot 聊天已删除。" });
    return request;
  }

  private serial<T>(id: Id, action: () => Promise<T>): Promise<T> {
    const previous = this.pendingOperations.get(id) ?? Promise.resolve();
    const result = this.host.trackWorkflow(() => previous.catch(() => {}).then(() => {
      if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭。");
      return action();
    }));
    const release = () => { if (this.pendingOperations.get(id) === result) this.pendingOperations.delete(id); };
    this.pendingOperations.set(id, result);
    void result.then(release, release);
    return result;
  }

  private destination(raw: unknown): BotDestination {
    if (raw === undefined || raw === "home") return "home";
    if (raw === "new") return "new";
    if (raw && typeof raw === "object" && "sessionId" in raw) return { sessionId: boundedText(raw.sessionId, "目标会话", 200) };
    throw new HostError("bad_request", "请选择主聊天、已有聊天或新建聊天。");
  }

  private async openHome(bot: StudioBot, reset: boolean): Promise<Session> {
    assertBotsEnabled(this.store);
    if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
    const before = bot.homeSessionId ? this.store.getSession(bot.homeSessionId) : undefined;
    if (before && !before.archivedAt && !reset) return this.f.sessions.syncHomeModel(before.id);
    if (before && this.chatHasWork(before)) {
      throw new HostError("conflict", "主聊天仍有待处理消息，完成后再新建主聊天。");
    }
    const session = await this.startChat(bot, "主聊天", { home: true });
    this.store.db.prepare("UPDATE studio_bots SET home_session_id = ? WHERE id = ?").run(session.id, bot.id);
    this.publish({ type: "bots.changed" });
    return session;
  }

  private async startChat(bot: StudioBot, title: string, { home = false, source, request, ticket }: {
    home?: boolean; source?: Session; request?: SavedRequest;
    ticket?: { sessionId: Id; workspaceId: Id; instructions: string; validate(): void };
  } = {}): Promise<Session> {
    const planningWorkspace = request?.planningWorkspace;
    const workspaceId = planningWorkspace ?? ticket?.workspaceId ?? bot.workspaceId;
    const workspace = workspaceId ? this.requireLiveWorkspace(workspaceId) : this.commonWorkspace();
    const task = bot.taskId ? this.requireTask(bot.taskId) : this.f.tasks.createTaskRecord({ title: bot.name, workspaceId: bot.workspaceId, column: "doing" }, (created) => {
      this.store.db.prepare("UPDATE studio_bots SET task_id = ? WHERE id = ?").run(created.id, bot.id);
    });
    if (!bot.taskId) this.publish({ type: "bots.changed" });
    if (task.archivedAt) throw new HostError("conflict", "请先恢复 Bot 的任务。");
    const selected = source ? this.requireLiveWorkspace(source.workspaceId) : workspace;
    // A Plane analysis always reads the chosen project, including when this Bot normally uses wider permissions in its own chat.
    const runtime = this.requireProfile(bot.profileId).runtime;
    if (planningWorkspace && !supportsReadOnlyBotRuntime(runtime)) throw new HostError("bad_request", "请选择支持只读权限的模型渠道。");
    const permission = planningWorkspace ? defaultBotPermission(runtime) : bot.permission ?? undefined;
    const options = await this.f.tasks.withDefaults(bot.profileId, { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission });
    const identity = !ticket && this.chatCard(bot, selected, options.permission, home, request)?.identity;
    const kind=ticket ? "工单专属聊天" : planningWorkspace ? "工单分析与复核" : request?.duty ? "值守" : undefined;
    const serviceRole=kind && this.serviceCard(bot,selected,options.permission,kind);
    // Codex receives the initial role before there is a user item. Acknowledge it after launch so the first
    // private follow-up does not carry an artificial "your task has changed" suffix in the person's text.
    const plan = identity && runtime === "codex" && readExecutionPlanMode(this.store);
    const developerInstructions = [identity || serviceRole,identity && botChatSkill(),serviceRole && botChatSkill("duty"),
      !serviceRole && botInstructions(bot), plan && planGuidance(runtime, plan)].filter(Boolean).join("\n\n");
    const session = await this.f.tasks.trackSessionStart(task.id, () => this.wrap(() => this.runtime.startSession({ taskId: task.id, topicId: null, profileId: bot.profileId, workspace: selected, ...(source?.cwd ? { cwd: source.cwd } : {}), title, developerInstructions, options,
      ...(ticket ? { chatSessionId: ticket.sessionId, supplementalInstructions: ticket.instructions, beforeStart: ticket.validate } : {}),
    })));
    if (plan && plan === readExecutionPlanMode(this.store)) recordRole(this.host, session.id);
    return session;
  }

  private async deliver(request: SavedRequest): Promise<BotRequest> {
    if (request.status !== "queued") return this.status(request);
    const messageId = request.direct ? chatMessageId(request.id) : inboxId(request.id);
    if (this.store.getItem(messageId)) return request.direct ? this.settled({ ...request, status: "completed" }) : this.status(request);
    try {
      const bot = this.bot(request.botId);
      if (request.directOrigin==="device") {
        if (!request.deviceBinding || !this.deviceInput) throw new HostError("read_only","原配对信息已失效，请从设备重新发送。");
        this.deviceInput(request.deviceBinding,bot.id);
      }
      assertBotsEnabled(this.store);
      if (request.group && this.groupPost(request.group.groupId, request.group.postId)?.automaticMention)
        throw new HostError("conflict", "旧版自动提及没有明确的协作请求，已停止转发。");
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      const source = request.sourceSessionId ? this.store.getSession(request.sourceSessionId) : undefined;
      if (!request.direct && !request.planningWorkspace && !request.duty && !acceptsBotMessages(bot)) throw new HostError("conflict", "这个 Bot 已关闭接收消息。");
      if (request.sourceSessionId && (!source || source.archivedAt)) throw new HostError("conflict", "发起会话已不可用。");
      const peer = request.peer;
      if (peer && (!source || this.peerActor(source.id).bot.id !== peer.senderBotId || !this.peerEnabled(bot))) {
        throw new HostError("read_only", "协作双方的本机授权已变更。");
      }
      const images = request.attachments?.length ? this.f.attachments.messageImages(request.attachments) : undefined;
      const selected = request.destination;
      const workSource = peer && bot.workspaceId !== source?.workspaceId ? undefined : source;
      const session = request.sessionId ? this.requireSession(request.sessionId)
        : selected === "home" ? await this.openHome(bot, false)
        : selected === "new" ? await this.startChat(bot, request.text.slice(0, 50), { source: request.group ? undefined : workSource, request })
        : this.requireSession(selected.sessionId);
      const currentBot = this.bot(bot.id);
      if (request.planningWorkspace && (!supportsReadOnlyBotRuntime(session.runtime) || session.options.permission !== defaultBotPermission(session.runtime))) throw new HostError("conflict", "Bot 的权限已变更，请检查只读设置。");
      assertBotsEnabled(this.store);
      if (!currentBot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      if (request.duty && currentBot.preferences?.autonomousWork === false) throw new HostError("conflict", "自主工作已关闭。");
      if (!request.direct && !request.planningWorkspace && !request.duty && !acceptsBotMessages(currentBot)) throw new HostError("conflict", "这个 Bot 已关闭接收消息。");
      if (!currentBot.taskId || session.taskId !== currentBot.taskId || session.archivedAt || session.kind !== "main" || !supportsBotRuntime(session.runtime)) {
        throw new HostError("bad_request", "请选择该 Bot 的有效聊天。");
      }
      if (peer && (!this.peerEnabled(currentBot) || !this.localPeerTask(session.taskId) || (!request.group && !this.peerChatUsable(session, currentBot)))) {
        throw new HostError("read_only", "接收 Bot 的会话已不可用于主动协作。");
      }
      this.store.db.prepare("UPDATE studio_bot_requests SET session_id = ? WHERE id = ?").run(session.id, request.id);
      request = { ...request, sessionId: session.id };
      if (request.patrol) this.checkPatrol(request, session);
      this.checkChatReply(request, session);
      if (!request.direct && !request.group && !request.peer && !request.duty && !request.planningWorkspace && !request.inReplyTo &&
          (request.attachments?.length || splitFileRefItems(request.text).refs.length)) {
        const project=this.requireLiveWorkspace(source?.workspaceId ?? session.workspaceId);
        if (!isCommon(project) && !botCanSeeProject(currentBot,project)) throw new HostError("read_only","收件人无权查看材料所在的项目，未发送。");
        this.validateChatMaterials(project,request,session);
      }
      if (request.direct) {
        // Only the desktop route can vouch for the first message, including after a retry or restart.
        const queuedFromDevice=request.deviceBinding && this.deviceInput?.(request.deviceBinding,bot.id,session.id);
        if(request.directOrigin==="device" && !queuedFromDevice)throw new HostError("read_only","配对授权已变化，请刷新后重新发送。");
        await this.f.sessions.inbox.put(session.id, request.text, undefined, messageId, { fromPerson: true, desktopInput: request.directOrigin === "desktop" ? true : undefined, queuedFromDevice, afterTurn: true, images });
        return this.settled({ ...request, status: "completed" });
      }
      const cwd = !peer && source && (source.cwd ?? this.store.getWorkspace(source.workspaceId)?.path);
      const peerHeader = peer && request.reportToSource && `【Bot 协作${peer.kind === "handoff" ? "交接" : "提问"}】来自 ${peer.senderName}。请求编号 ${request.id}。直接回答即可。`;
      const group = request.group && this.groupInput(request, request.group, session);
      if (group) {
        request = { ...request, groupContext: group.context };
        this.store.db.prepare("UPDATE studio_bot_requests SET data = ? WHERE id = ?").run(JSON.stringify(request), request.id);
      }
      const header = request.patrol && request.text.slice(0, request.patrol.promptLength + 2);
      const index = header && patrolIndex(request.text.slice(header.length), messageId)?.index;
      const question = header && index && header.length + index.length < request.text.length ? header + index :
        !group && request.reportToSource && !splitFileRefItems(request.text).refs.length ? botExcerpt(request.text, messageId, 200) : request.text;
      const input = group ? [group.text, peerHeader].filter(Boolean).join("\n\n") : peerHeader ? `${peerHeader}\n\n${question}` : `【本次请求】\n${question}`;
      // The runtime supplies the live persona and skills. A frozen copy here also replays stale memory after a queued edit.
      const text = [`你是 ${bot.name}。`, ...(cwd ? [`【本次任务的工作目录】\n${cwd}`] : []), input].join("\n\n");
      const origin = source ? (source.taskId && this.store.getTask(source.taskId)?.title) || source.title || "项目会话" : null;
      const heading = peer ? `${peer.senderName} · ${peer.kind === "handoff" ? "交接" : "提问"}` : `来自「${origin}」的请求`;
      const letter = origin ? `【Bot 来信】${heading}\n\n${text}` : text;
      // Requests need their own turns so stopping or attributing a reply affects only that request.
      await this.f.sessions.inbox.put(session.id, letter, undefined, messageId,
        { afterTurn: true, images, communication: { kind: group ? "group" : request.reportToSource ? "inquiry" : "bot", content: request.text,
            payloadChars: group ? group.historyChars : request.patrol || question === request.text ? question.length : 200,
            originalChars: letter.length + (group ? group.omitted : request.text.length - question.length) },
          ...(origin ? { botLetter: { kind: "request", heading, text: request.text, ...(peer ? { peerRequestId: request.id } : {}) } } : {}) });
      this.store.db.prepare("UPDATE studio_bot_requests SET delivered = 1 WHERE id = ?").run(request.id);
      return this.status(request);
    } catch (error) {
      if (this.host.stopping && !this.store.getItem(messageId)) return request;
      const failed: SavedRequest = { ...request, status: "failed", result: error instanceof Error ? error.message : String(error) };
      return this.settled(failed);
    }
  }

  private groupInput(request: BotRequest, { groupId, postId }: GroupRequest, session: Session) {
    const group = this.group(groupId);
    const post = this.groupPost(groupId, postId);
    if(group.policy || post?.closedForDispatch)throw new HostError("read_only","群已切换项目协作，旧消息已失效。");
    if (!post || !group.memberIds.includes(request.botId)) throw new HostError("conflict", "团队消息或成员已不可用。");
    const rows = this.store.db.prepare(`SELECT data, dispatched FROM studio_bot_group_posts
      WHERE group_id = ? AND rowid < (SELECT rowid FROM studio_bot_group_posts WHERE id = ?)
      ORDER BY rowid DESC LIMIT 10`).all(groupId, postId) as unknown as PostRow[];
    const actor = this.bot(request.botId);
    const posts = rows.flatMap(({data,dispatched}) => {
      const prior = JSON.parse(data) as SavedPost;
      return this.visiblePost(groupId,prior,actor) ? [this.readPost(groupId,prior,!!dispatched)] : [];
    });
    const epoch = communicationEpoch(this.store, session);
    const seen = new Set<string>();
    for (const previous of posts) {
      const own = previous.replies.find(r => r.sessionId === session.id && r.botId === request.botId) as SavedRequest | undefined;
      if (!own || own.groupContext?.epoch !== epoch) continue;
      const receipt = this.store.getItem(inboxId(own.id));
      // Queued rows can inherit a running turnId. Only a runtime-confirmed item proves the room input was consumed.
      if (receipt?.type !== "user" || receipt.sessionId !== session.id || receipt.delivery || !receipt.raw?.itemId || !receipt.raw.turnId) continue;
      seen.add("p:" + previous.id);
      if (own.status === "completed") seen.add("r:" + own.id);
      for (const key of own.groupContext.references) seen.add(key);
    }
    const history = groupHistory(posts, seen, inboxId(request.id));
    const members = !post.author && group.memberIds.length > 1 ? this.askableMembers(group, request.botId,post) : [];
    const routing = members.length ? [
      `【接收转问的成员】${JSON.stringify(members)}`,
      `本人要求转问且本轮有相应工具时，使用本条 requestId ${request.id}。`,
    ].filter(Boolean).join("\n") : "";
    const collaboration = actor.preferences?.allowPeerCollaboration !== false
      ? "按本轮可用工具协作。回复中提及成员不会发信。"
      : "主动协作已关闭。";
    const offered = post.author ? botExcerpt(post.text, inboxId(request.id), 200) : post.text;
    const text = [`【团队 ${group.name}】你的答复会显示在本群。`, collaboration, routing, history.text,
      `【${post.author ? `来自 ${post.author.botName} 的群内提问` : "本条用户消息"}】\n${offered}`,
    ].filter(Boolean).join("\n\n");
    return { text, context: { epoch, references: history.references }, historyChars: history.text.length,
      omitted: history.omitted + post.text.length - offered.length };
  }

  private status(request: BotRequest): BotRequest {
    if (request.status !== "queued" || !request.sessionId) return request;
    const session = this.store.getSession(request.sessionId);
    const message = this.store.getItem(inboxId(request.id));
    if (!session || message?.type !== "user") return request;
    if (session.taskId) request = { ...request, taskId: session.taskId };
    if (message.delivery === "expired" || message.delivery === "unsent") return this.settled({ ...request, status: "stopped" });
    if (message.delivery === "held" || message.delivery === "waiting") return request;
    // Inbox rows inherit the turn showing in the transcript as they are queued. Only the Codex echo binds the request to its actual turn.
    const turnId = message.raw?.itemId ? message.raw.turnId : undefined;
    if (!turnId) return session.archivedAt ? this.settled({ ...request, status: "stopped" }) : request;
    const [turn] = this.store.findItems(session.id, "turn", { turnId }, { newest: true, limit: 1 });
    if (turn?.type !== "turn") return request;
    if (turn.state === "running") return { ...request, status: session.status === "awaiting-answer" || session.status === "awaiting-approval" ? "waiting" : "running" };
    if (turn.state === "interrupted") return this.settled({ ...request, status: "stopped" });
    if (turn.state === "failed") return this.settled({ ...request, status: "failed", result: turn.error });
    const reply = this.store.listItems(session.id, turn.seq).filter((i) => i.type === "agent" && i.raw?.turnId === turnId).at(-1);
    return this.settled({ ...request, status: "completed", result: reply?.type === "agent" ? reply.markdown.slice(0, 4000) : undefined });
  }

  private rememberOrdinaryPost(request: SavedRequest) {
    if (!request.group) return;
    const {groupId,postId} = request.group;
    const post = this.groupPost(groupId,postId);
    if (!post || post.author || post.origin || post.scope || post.coordination || post.closedForDispatch) return;
    const group = this.group(groupId);
    if (group.policy) return;
    // Ordinary group requests may remain queued after another member has answered.
    // Only the receiving turn's actual echo counts, never the dispatch flag.
    const answered = request.status === "completed" && request.result;
    const recipients = (answered ? post.targetIds : [request.botId]).filter(id=>{
      if (!group.memberIds.includes(id) || !acceptsBotMessages(this.findBot(id))) return false;
      const item = this.store.getItem(inboxId(groupAskId(groupId,postId,id)));
      return item?.type === "user" && !item.delivery && !!item.raw?.itemId;
    });
    if (!recipients.length) return;
    if (answered) {
      rememberDiscussion(this.store,groupId,post,recipients,{id:request.id,name:request.botName,text:answered,at:request.settledAt ?? request.createdAt});
      return;
    }
    rememberDiscussion(this.store,groupId,post,recipients);
    // An earlier speaker may have finished while this recipient was waiting in the inbox.
    for (const id of post.targetIds) {
      if (id === request.botId) continue;
      const prior = this.getRequest(groupAskId(groupId,postId,id));
      if (prior?.status === "completed" && prior.result) rememberDiscussion(this.store,groupId,post,recipients,
        {id:prior.id,name:prior.botName,text:prior.result,at:prior.settledAt ?? prior.createdAt});
    }
  }

  private settled(request: SavedRequest): SavedRequest {
    request = { ...request, settledAt: request.settledAt ?? new Date().toISOString() };
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE studio_bot_requests SET data = ?, delivered = 1 WHERE id = ?").run(JSON.stringify(request), request.id);
      if (request.group && request.status === "completed") this.rememberOrdinaryPost(request);
    });
    if (request.peer) this.publish({ type: "bots.changed" });
    if (request.group && request.status === "completed") this.publish({ type: "bot-group-posts.changed", groupId: request.group.groupId });
    this.report(request);
    if (request.planningWorkspace) this.onRequestSettled(request.id);
    return request;
  }

  private report(request: BotRequest): void {
    if (!request.reportToSource || !request.sourceSessionId || request.reported) return;
    const sourceId = request.sourceSessionId;
    void this.serial(`report:${request.id}`, async () => {
      const source = this.store.getSession(sourceId);
      const peer = request.peer;
      const itemId = `bot-reply:${request.id}`;
      let allowed = !peer;
      if (peer) {
        try { allowed = this.peerActor(sourceId).bot.id === peer.senderBotId; }
        catch { /* The sender has disabled peer collaboration, changed owner or shared this session. */ }
      }
      const peerReported = peer && source && request.status === "completed" &&
        this.store.findItems(source.id, "user", { "botLetter.peerRequestId": request.id }, { limit: 20 })
          .some((item) => item.type === "user" && item.botLetter?.kind === "reply" && !!item.botLetter.peerStage);
      if (allowed && !peerReported && source && !source.archivedAt && !isRemoteCopy(source) && !this.store.getItem(itemId)) {
        const result = this.replyText(request) || (request.status === "stopped" ? "处理已停止。" : "没有返回结论。");
        const preview = businessPreview(result, peer ? 300 : 180);
        const payload = JSON.stringify({ requestId: request.id, bot: request.botName, question: textPreview(request.text, peer ? 80 : 180), status: request.status, result: preview });
        const heading = `${request.botName} · ${request.status === "failed" ? "请求失败" : request.status === "stopped" ? "已停止" : "回信"}`;
        const more = preview === result ? "" : `\n共 ${result.length} 字符，采纳前请用 ${peer ? "bot_read_message" : "task_read_reply"}({itemId:"${itemId}"}) 核对原文。`;
        await this.f.sessions.inbox.put(sourceId, `【Bot 回信】${payload}${more}\n请结合用户要求核对反馈并继续答复。`, undefined, itemId,
          { purpose: peer ? "notification" : "work", ...(peer ? { afterTurn: true } : {}), communication: { kind: "bot", content: result, payloadChars: preview.length,
            originalChars: `【Bot 回信】${payload}\n请结合用户要求核对反馈并继续答复。`.length + JSON.stringify(result).length - JSON.stringify(preview).length },
            botLetter: { kind: "reply", heading, text: result, ...(peer ? { peerRequestId: request.id } : {}) } });
      }
      if (!peer && request.status === "completed" && request.sessionId && this.store.getItem(itemId)?.sessionId === sourceId) {
        // Recovery can deliver an old reply after a new conversation has already finished.
        const message = this.store.getItem(inboxId(request.id));
        const [turn] = this.store.findItems(request.sessionId, "turn", {}, { newest: true, limit: 1 });
        if (turn?.type === "turn" && turn.state === "completed" && message?.raw?.turnId === turn.turnId) {
          this.store.db.prepare("UPDATE sessions SET reply_reported = 1 WHERE id = ? AND status IN ('idle', 'completed')").run(request.sessionId);
          const session = this.store.getSession(request.sessionId);
          if (session?.previousAttentionAt !== undefined) this.publish({ type: "session.upserted", session });
        }
      }
      this.store.db.prepare("UPDATE studio_bot_requests SET data = json_set(data, '$.reported', json('true')) WHERE id = ?").run(request.id);
      if (source?.taskId) this.f.tasks.onPendingWorkSettled(source.taskId);
    }).catch((err: unknown) => this.log(`Bot reply delivery failed: ${String(err)}`));
  }
}
