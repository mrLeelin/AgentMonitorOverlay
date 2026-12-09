import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_BOT_PREFERENCES, GORILLA_SOURCE_PREFIX, TASK_DESCRIPTION_MAX, defaultBotPermission, inTurn, isCommon, type BotDestination, type BotGroup, type BotGroupPost, type BotInput, type BotPreferences, type BotRequest, type BotSidebarData, type Id, type NewSessionInput, type Session, type SessionItem, type StudioBot, type Task } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { boundedText, handoffReference, HostError, isRemoteCopy, textPreview } from "../../core/shared.js";
import type { DutyFeature } from "../duty/service.js";
import { createForkWorktree } from "../sessions/fork-worktree.js";
import { rememberDirectWorktree } from "../worktrees/registry.js";
import { resolveProjectWorktreeSettings } from "../worktrees/settings.js";
import { planeBotWorkerSession } from "../../store/plane-bot.js";
import { BotLeadStore, botRequestSourceKey, botWorkerOperationId, leadFingerprint } from "../../store/bot-leads.js";
import { BotWebhookBridge } from "./webhooks.js";
import { assertBotsEnabled, botsEnabled, botInstructions, botPermission, isBotTask, taskExecutor } from "./data.js";
import { botMascotId, supportsBotMemory, supportsBotRuntime, supportsReadOnlyBotRuntime } from "@amo-studio/protocol";
import { botSkillPrompt, botSkillRefs, configuredBotSkills, readBotSkills, saveSharedBotSkills, sharedBotSkills } from "./skills.js";
import { BOT_MEMORY_SUMMARY, ensureBotFiles, listBotNotes, readBotFiles, readBotNote, removeBotFiles, updateBotFiles, writeBotNote } from "./files.js";
import { clearBotMemorySources, organizeBotMemory } from "./memory.js";

interface BotRow {
  id: Id;
  data: string;
  task_id: Id | null;
  home_session_id: Id | null;
}

type GroupRequest = { groupId: Id; postId: Id };
type SavedRequest = BotRequest & { group?: GroupRequest; planningWorkspace?: Id; direct?: true; attachments?: Id[] };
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
// The DSH runtime adds its Bot persona to direct messages. Requests carry their own.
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
type SavedPost = Pick<BotGroupPost, "id" | "text" | "targetIds" | "createdAt" | "author">;
type PostRow = { group_id: Id; data: string; dispatched: number };
const groupAskId = (group: Id, post: Id, bot: Id) => createHash("sha256").update(JSON.stringify([group, post, bot])).digest("hex");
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
      || (data.allowPlaneIntake !== undefined && typeof data.allowPlaneIntake !== "boolean")
      || !data.notifications || typeof data.notifications.approval !== "boolean" || typeof data.notifications.completed !== "boolean" || typeof data.notifications.failed !== "boolean") {
    throw new HostError("bad_request", "请检查 Bot 的接收、访问、自动化和通知设置。");
  }
  const allowPlaneIntake = data.allowPlaneIntake ?? previous?.allowPlaneIntake;
  const planeConcurrency = data.planeConcurrency === undefined ? previous?.planeConcurrency : data.planeConcurrency;
  if (planeConcurrency !== undefined && (!Number.isSafeInteger(planeConcurrency) || planeConcurrency < 1)) {
    throw new HostError("bad_request", "同时执行工单数必须是正整数。");
  }
  return { allowGroupAsk: data.allowGroupAsk, ...(allowPlaneIntake !== undefined ? { allowPlaneIntake } : {}),
    ...(planeConcurrency !== undefined ? { planeConcurrency } : {}), inactiveDays: data.inactiveDays, notifications: {
    approval: data.notifications.approval, completed: data.notifications.completed, failed: data.notifications.failed,
  } };
}

export class BotsFeature extends Feature<"tasks" | "sessions" | "duty"> {
  private readonly memoryRuns = new Set<Id>();
  private readonly operations = new Map<Id, Promise<unknown>>();
  private readonly notified = new Set<Id>();
  private hookBridge?: BotWebhookBridge;
  onRequestSettled: (id: Id) => void = () => {};
  get webhooks(): BotWebhookBridge {
    return this.hookBridge ??= new BotWebhookBridge(this.teamLink, this.store, (botId, id, text) => this.request(botId, { id, text, destination: "new" }));
  }

  list(): StudioBot[] {
    return this.botRows().map((row) => this.readBot(row, true));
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
    if (!botId) return { previews, workers };
    const taskId = this.botRow(botId)?.task_id;
    const chats = !taskId ? [] : this.store.db.prepare(`SELECT s.id, (
      SELECT substr(CASE WHEN i.type = 'agent' THEN json_extract(i.body, '$.markdown') ELSE json_extract(i.body, '$.text') END, 1, 180)
      FROM items i WHERE i.session_id = s.id AND (i.type = 'agent' AND length(json_extract(i.body, '$.markdown')) > 0
        OR i.type = 'user' AND coalesce(json_extract(i.body, '$.queueCancelled'), 0) = 0)
      ORDER BY i.seq DESC LIMIT 1
    ) AS preview FROM sessions s
      WHERE s.task_id = ? AND s.kind = 'main' AND s.parent_id IS NULL ORDER BY s.updated_at DESC LIMIT 100`).all(taskId) as { id: Id; preview: string | null }[];
    const chatPreviews = Object.fromEntries(chats.flatMap(({ id, preview }) => preview ? [[id, preview.replace(/\s+/gu, " ").trim()]] : []));
    return { previews, workers, chatPreviews };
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

  listWebhooks(id: Id) { this.bot(id); return this.webhooks.list(id); }
  addWebhook(id: Id, allowResult: boolean) { this.bot(id); return this.webhooks.add(id, allowResult); }
  removeWebhook(id: Id, hookId: Id) { this.bot(id); return this.webhooks.remove(id, hookId); }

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
        const id = createHash("sha256").update(`${run.itemId}:${run.startedAt}`).digest("hex");
        const request = await this.request(bot.id, { id, destination: "new", text: action.prompt });
        if (request.status === "failed" || !request.sessionId) return { ok: false, summary: request.result ?? "未能启动 Bot。" };
        return { ok: true, summary: `已派给「${bot.name}」`, sessionId: request.sessionId, taskId: request.taskId };
      },
    };
  }

  save(input: Record<string, unknown>, id?: Id): StudioBot {
    if (!id) assertBotsEnabled(this.store);
    const previous = id ? this.bot(id) : undefined;
    const expected = input.expectedFiles as Partial<Pick<BotInput, "purpose" | "memory">> | null | undefined;
    let fields = input;
    if (previous && Object.hasOwn(input, "changes")) {
      if (!input.changes || typeof input.changes !== "object" || Array.isArray(input.changes)) throw new HostError("bad_request", "Bot 设置改动无效。");
      fields = input.changes as Record<string, unknown>;
      for (const [field, name] of [["purpose", "SOUL.md"], ["memory", "MEMORY.md"]] as const) {
        if (Object.hasOwn(fields, field) && expected?.[field] !== previous[field]) {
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
    if (fast != null && (typeof fast !== "boolean" || (profile.runtime !== "codex" && profile.runtime !== "claude"))) throw new HostError("bad_request", "请检查模型的快速模式设置。");
    const claudeBaseUrl = profile.provider ? this.options.channels?.claudeProviders[profile.provider]?.baseUrl : undefined;
    const permission = botPermission(fields.permission === undefined && sameProfile ? previous?.permission : fields.permission, profile.runtime, claudeBaseUrl);
    const routingGroupId = fields.routingGroupId === undefined ? (previous?.routingGroupId ?? null) : (typeof fields.routingGroupId === "string" && fields.routingGroupId.trim() ? fields.routingGroupId.trim() : null);
    const workspaceId = raw.workspaceId === null ? null : boundedText(raw.workspaceId, "项目", 200);
    if (workspaceId) this.requireLiveWorkspace(workspaceId);
    if (typeof raw.enabled !== "boolean" || typeof raw.memory !== "string" || raw.memory.length > 32_000) {
      throw new HostError("bad_request", "请检查 Bot 的启用状态和记忆长度。");
    }
    const avatar = raw.avatar === undefined ? previous?.avatar ?? null : botAvatar(raw.avatar);
    const skills = raw.skills === undefined ? previous?.skills : botSkillRefs(raw.skills);
    const preferences = botPreferences(raw.preferences, previous?.preferences);
    const purpose = partial && previous && !Object.hasOwn(fields, "purpose") ? previous.purpose : boundedText(raw.purpose, "职责", 8000);
    const memory = partial && previous && !Object.hasOwn(fields, "memory") ? previous.memory : raw.memory.trim();
    const data: BotInput = { name, avatar, profileId, model: model ?? null, effort: effort ?? null, fast: fast ?? null, permission, routingGroupId, workspaceId, enabled: raw.enabled, purpose, memory, ...(skills ? { skills } : {}), ...(preferences ? { preferences } : {}) };
    return this.writeBot(data, previous);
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

  async chatSkillContext(input: Parameters<BotsFeature["runtime"]["startSession"]>[0]) {
    if (!input.taskId || input.resumeFrom) return undefined;
    const term = input.leadSessionId ? new BotLeadStore(this.store).currentTerm(input.taskId) : null;
    const executor = taskExecutor(this.store, input.taskId);
    const row = term || executor ? null : this.store.db.prepare("SELECT data FROM studio_bots WHERE task_id = ?").get(input.taskId) as { data: string } | undefined;
    const assigned = term ? term.snapshot.skills ?? [] : executor?.skills ?? (row ? this.configuredSkills((JSON.parse(row.data) as BotInput).skills) : []);
    if (!assigned.length) return undefined;
    const profile = this.requireProfile(input.profileId);
    const workspace = input.cwd ? { ...input.workspace, path: input.cwd } : input.workspace;
    const catalog = await readBotSkills(this.store.path, this.options, this.runtime, profile, workspace, { project: !isCommon(workspace) });
    return botSkillPrompt(assigned, catalog);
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

  private writeBot(data: BotInput, previous?: StudioBot): StudioBot {
    const nameKey = data.name.normalize("NFKC").toLowerCase();
    const botId = previous?.id ?? randomUUID();
    const used = this.store.db.prepare("SELECT id FROM studio_bots WHERE name_key = ? AND id <> ?").get(nameKey, botId);
    if (used) throw new HostError("conflict", "已有同名 Bot。");
    const renamed = updateBotFiles(this.store, botId, data, previous, () => this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name_key = excluded.name_key, data = excluded.data`).run(botId, nameKey, JSON.stringify(data));
      return previous?.taskId && previous.name !== data.name ? this.store.updateTask(previous.taskId, { title: data.name }) : undefined;
    }));
    this.f.duty.ensureBotMemory(botId, data.name, !!previous && previous.profileId !== data.profileId);
    if (renamed) this.publish({ type: "task.upserted", task: renamed });
    this.publish({ type: "bots.changed" });
    return this.bot(botId);
  }

  remove(id: Id): Promise<{ ok: true }> {
    return this.serial(id, async () => {
      const bot = this.findBot(id);
      if (!bot) return { ok: true };
      const leads = new BotLeadStore(this.store);
      const taskIds = new Set([
        ...leads.currentTerms().filter((term) => term.botId === id).map((term) => term.taskId),
        ...leads.upgrades().filter((entry) => entry.upgrade?.botId === id && entry.taskId).map((entry) => entry.taskId!),
      ]);
      const appointments = [...taskIds].map((taskId) => this.store.getTask(taskId)).filter((task): task is Task => !!task && !task.archivedAt && !(task.topicId && this.store.getTopic(task.topicId)?.archivedAt));
      if (appointments.length) throw new HostError("conflict", `「${bot.name}」还负责 ${appointments.map((task) => `「${task.title}」`).join("、")}。请先到任务卡换任、取消交接或归档。`);
      // Normal topic archival archives tasks/topics without setting plane_bot_jobs.archived_at (so topics can be unarchived).
      if (this.store.db.prepare(`SELECT 1 FROM plane_bot_jobs j
        LEFT JOIN tasks t ON t.id = COALESCE(j.root_task_id, j.task_id)
        LEFT JOIN topics tp ON tp.id = COALESCE(t.topic_id, j.topic_id)
        WHERE j.bot_id = ? AND j.source GLOB ? AND j.archived_at IS NULL AND j.declined_at IS NULL
          AND ((j.root_task_id IS NULL AND j.task_id IS NULL) OR (t.id IS NOT NULL AND t.archived_at IS NULL AND (tp.id IS NULL OR tp.archived_at IS NULL)))
        LIMIT 1`).get(id, GORILLA_SOURCE_PREFIX + "*")) {
        throw new HostError("conflict", `「${bot.name}」还有未归档的猩球工单。请先换任或归档工单。`);
      }
      const sessions = bot.taskId ? this.store.listSessions({ taskId: bot.taskId }) : [];
      if (sessions.some((session) => this.chatHasWork(session))) throw new HostError("conflict", "这个 Bot 还有运行或排队的消息，请处理完再删除。");
      const groups = this.groups().filter((group) => group.memberIds.includes(id));
      removeBotFiles(this.store, id, () => this.store.transaction(() => {
        // Keep the identity required by persisted replies and the read-only ownership of its historical chats.
        this.store.db.prepare("UPDATE studio_bots SET name_key = ?, data = ?, home_session_id = NULL WHERE id = ?")
          .run(`\u0000${id}`, JSON.stringify({ name: bot.name, enabled: false, deletedAt: new Date().toISOString() }), id);
        this.store.db.prepare("DELETE FROM studio_bot_group_chats WHERE bot_id = ?").run(id);
        clearBotMemorySources(this.store, id);
        const update = this.store.db.prepare("UPDATE studio_bot_groups SET data = ? WHERE id = ?");
        for (const group of groups) update.run(JSON.stringify({ ...group, memberIds: group.memberIds.filter((member) => member !== id) }), group.id);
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
    return rows.map(({ data }) => JSON.parse(data) as BotGroup);
  }

  private group(id: Id): BotGroup {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_groups WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new HostError("not_found", "找不到这个 Bot 群组。");
    return JSON.parse(row.data) as BotGroup;
  }

  saveGroup(raw: Record<string, unknown>, id?: Id): BotGroup {
    assertBotsEnabled(this.store);
    const previous = id ? this.group(id) : undefined;
    const memberIds = this.botIds(raw.memberIds);
    for (const memberId of memberIds) this.bot(memberId);
    return this.writeGroup({ id: previous?.id ?? randomUUID(), name: boundedText(raw.name, "群组名称", 40), memberIds });
  }

  patchGroup(id: Id, raw: Record<string, unknown>): BotGroup {
    assertBotsEnabled(this.store);
    const group = this.group(id);
    if (raw.name !== undefined) group.name = boundedText(raw.name, "群组名称", 40);
    if (raw.memberIds !== undefined) {
      group.memberIds = this.botIds(raw.memberIds);
      for (const memberId of group.memberIds) this.bot(memberId);
    }
    return this.writeGroup(group);
  }

  private writeGroup(group: BotGroup): BotGroup {
    if (/[\r\n]/u.test(group.name)) throw new HostError("bad_request", "群组名不能包含换行。");
    const key = group.name.normalize("NFKC").toLowerCase();
    if (this.store.db.prepare("SELECT id FROM studio_bot_groups WHERE name_key = ? AND id <> ?").get(key, group.id)) throw new HostError("conflict", "已有同名群组。");
    this.store.db.prepare(`INSERT INTO studio_bot_groups (id, name_key, data) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, name_key = excluded.name_key`).run(group.id, key, JSON.stringify(group));
    this.publish({ type: "bot-groups.changed" });
    return group;
  }

  removeGroup(id: Id): Promise<{ ok: true }> {
    return this.serial(`group:${id}`, async () => {
      const chats = this.store.db.prepare("SELECT session_id FROM studio_bot_group_chats WHERE group_id = ?").all(id) as { session_id: Id | null }[];
      if (chats.some(({ session_id }) => {
        const session = session_id ? this.store.getSession(session_id) : undefined;
        return session && this.chatHasWork(session);
      })) throw new HostError("conflict", "这个群组还有运行或排队的消息，请处理完再删除。");
      const deleted = this.store.transaction(() => {
        this.store.db.prepare("DELETE FROM studio_bot_group_chats WHERE group_id = ?").run(id);
        this.store.db.prepare("DELETE FROM studio_bot_group_posts WHERE group_id = ?").run(id);
        return this.store.db.prepare("DELETE FROM studio_bot_groups WHERE id = ?").run(id).changes;
      });
      if (deleted) this.publish({ type: "bot-groups.changed" });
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
    return rows.map(({ data, dispatched }) => this.readPost(groupId, JSON.parse(data) as SavedPost, !!dispatched));
  }

  private readPost(groupId: Id, post: SavedPost, dispatchComplete: boolean): BotGroupPost {
    const replies = post.targetIds.flatMap((id) => {
      const request = this.getRequest(groupAskId(groupId, post.id, id));
      return request ? [this.status(request)] : [];
    });
    return { ...post, replies, dispatchComplete };
  }

  post(groupId: Id, raw: Record<string, unknown>): Promise<BotGroupPost> {
    return this.serial(`group:${groupId}`, async () => {
      const group = this.group(groupId);
      const id = boundedText(raw.id, "消息编号", 80);
      if (!/^[\w-]+$/u.test(id)) throw new HostError("bad_request", "消息编号有误。");
      const text = boundedText(raw.text, "消息", 20_000);
      const targetIds = this.botIds(raw.targetIds, 0).sort();
      const old = this.store.db.prepare("SELECT group_id, data, dispatched FROM studio_bot_group_posts WHERE id = ?").get(id) as PostRow | undefined;
      const previous = old ? JSON.parse(old.data) as SavedPost : undefined;
      if (previous && (previous.author || old?.group_id !== groupId || previous.text !== text || JSON.stringify(previous.targetIds) !== JSON.stringify(targetIds))) throw new HostError("conflict", "消息编号已用于另一条群消息。");
      if (previous && old?.dispatched) return this.readPost(groupId, previous, true);
      const record = previous ?? { id, text, targetIds, createdAt: new Date().toISOString() };
      if (!previous) {
        assertBotsEnabled(this.store);
        if (targetIds.some((target) => !group.memberIds.includes(target) || !this.findBot(target)?.enabled)) throw new HostError("bad_request", "请选择已启用的群组成员。");
        this.insertGroupPost(groupId, record);
      }
      await this.dispatchPost(group, record);
      return this.readPost(groupId, record, true);
    });
  }

  private insertGroupPost(groupId: Id, post: SavedPost): void {
    this.store.db.prepare("INSERT INTO studio_bot_group_posts (id, group_id, created_at, data) VALUES (?, ?, ?, ?)").run(post.id, groupId, post.createdAt, JSON.stringify(post));
    this.publish({ type: "bot-group-posts.changed", groupId });
  }

  async askGroupMember(sessionId: Id, requestId: Id, botId: Id, rawText: string): Promise<BotGroupPost> {
    const request = this.getRequest(requestId);
    if (!request?.group || request.sessionId !== sessionId) throw new HostError("bad_request", "找不到本会话的群组请求。");
    const { groupId, postId } = request.group;
    const questionId = createHash("sha256").update(JSON.stringify(["bot-group-question", requestId, botId])).digest("hex");
    const text = boundedText(rawText, "问题", 20_000);
    return this.serial(`group:${groupId}`, async () => {
      assertBotsEnabled(this.store);
      const group = this.group(groupId);
      const session = this.requireSession(sessionId);
      const message = this.store.getItem(inboxId(requestId));
      const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
      if (session.archivedAt || !inTurn(session.status) || message?.type !== "user" || message.delivery !== undefined || !message.raw?.itemId
        || turn?.type !== "turn" || turn.state !== "running" || turn.turnId !== message.raw.turnId) {
        throw new HostError("bad_request", "只能在处理当前群组消息时向成员提问。");
      }
      const sourcePost = this.groupPost(groupId, postId);
      if (!sourcePost || sourcePost.author) throw new HostError("bad_request", "请直接回复这条 Bot 提问。收到用户的新消息后可以继续转问。");
      if (botId === request.botId || !group.memberIds.includes(botId) || !group.memberIds.includes(request.botId)
        || !this.findBot(botId)?.enabled || !this.findBot(request.botId)?.enabled) {
        throw new HostError("bad_request", "请选择这个群里另一位已启用的成员。");
      }
      if (this.findBot(botId)?.preferences?.allowGroupAsk === false) throw new HostError("read_only", "这个 Bot 不接收其他 Bot 的提问。");
      const old = this.store.db.prepare("SELECT group_id, data, dispatched FROM studio_bot_group_posts WHERE id = ?").get(questionId) as PostRow | undefined;
      const previous = old && JSON.parse(old.data) as SavedPost;
      if (old && (!previous?.author || previous.author.botId !== request.botId || old.group_id !== groupId || previous.text !== text)) {
        throw new HostError("conflict", "这条消息已经向该成员提过问。");
      }
      const post = previous ?? { id: questionId, text, targetIds: [botId], createdAt: new Date().toISOString(), author: { botId: request.botId, botName: request.botName } };
      if (!previous) this.insertGroupPost(groupId, post);
      if (!old?.dispatched) await this.dispatchPost(group, post);
      return this.readPost(groupId, post, true);
    });
  }

  private groupPost(groupId: Id, postId: Id): SavedPost | undefined {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_group_posts WHERE group_id = ? AND id = ?").get(groupId, postId) as { data: string } | undefined;
    return row && JSON.parse(row.data) as SavedPost;
  }

  private async dispatchPost(group: BotGroup, record: SavedPost): Promise<void> {
    await Promise.all(record.targetIds.map(async (botId) => {
      const id = groupAskId(group.id, record.id, botId);
      if (!this.group(group.id).memberIds.includes(botId)) return;
      const prior = this.getRequest(id);
      const bot = this.findBot(botId);
      if (!bot?.enabled || !botsEnabled(this.store) || (record.author && bot.preferences?.allowGroupAsk === false && !prior)) return;
      const chat = this.store.db.prepare("SELECT session_id FROM studio_bot_group_chats WHERE group_id = ? AND bot_id = ?").get(group.id, botId) as { session_id: Id | null } | undefined;
      const session = chat?.session_id ? this.store.getSession(chat.session_id) : undefined;
      const destination: BotDestination = prior?.destination ?? (session && !session.archivedAt ? { sessionId: session.id } : "new");
      let result: BotRequest;
      try {
        result = await this.request(botId, { id, text: prior?.text ?? record.text, destination }, false, { groupId: group.id, postId: record.id });
      } catch (error) {
        // A Bot can be paused or removed while its earlier dispatch holds its lock.
        if (!this.findBot(botId)?.enabled || !botsEnabled(this.store)) return;
        throw error;
      }
      if (!this.findBot(botId)) return;
      if (result.sessionId && result.status !== "failed") {
        this.store.db.prepare(`INSERT INTO studio_bot_group_chats (group_id, bot_id, session_id) VALUES (?, ?, ?)
          ON CONFLICT(group_id, bot_id) DO UPDATE SET session_id = excluded.session_id`).run(group.id, botId, result.sessionId);
      }
    }));
    this.store.db.prepare("UPDATE studio_bot_group_posts SET dispatched = 1 WHERE id = ?").run(record.id);
    this.publish({ type: "bot-group-posts.changed", groupId: group.id });
  }

  stopGroupReply(groupId: Id, postId: Id, botId: Id): Promise<{ ok: true }> {
    return this.serial(botId, async () => {
      const post = this.store.db.prepare("SELECT data FROM studio_bot_group_posts WHERE group_id = ? AND id = ?").get(groupId, postId) as { data: string } | undefined;
      if (!post) throw new HostError("not_found", "找不到这条群聊消息。");
      const request = this.getRequest(groupAskId(groupId, postId, botId));
      if (!request || request.botId !== botId || !(JSON.parse(post.data) as SavedPost).targetIds.includes(botId)) throw new HostError("not_found", "这条 Bot 回复还没有开始。");
      const reply = this.status(request);
      if (reply.status !== "queued" && reply.status !== "running" && reply.status !== "waiting") return { ok: true };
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

  home(id: Id, reset = false): Promise<Session> {
    return this.serial(id, () => this.openHome(this.bot(id), reset));
  }

  ticketChat(id: Id, title: string, ticket: { sessionId: Id; workspaceId: Id; instructions: string }, validate: () => void): Promise<Session> {
    return this.serial(id, async () => {
      validate();
      const existing = this.store.getSession(ticket.sessionId);
      if (existing) return existing;
      const bot = this.bot(id);
      assertBotsEnabled(this.store);
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      return this.startChat(bot, title, undefined, undefined, { ...ticket, validate });
    });
  }

  mention(botId: Id, raw: Record<string, unknown>) {
    return this.mentionMany({ ...raw, recipients: [{ botId, destination: raw.destination }] });
  }

  mentionMany(raw: Record<string, unknown>) {
    const id = boundedText(raw.id, "提及编号", 80);
    if (!/^[\w-]+$/u.test(id)) throw new HostError("bad_request", "提及编号有误。");
    if (!Array.isArray(raw.recipients) || !raw.recipients.length) throw new HostError("bad_request", "请选择 Bot。");
    const recipients = raw.recipients.map((r: unknown) => {
      if (!r || typeof r !== "object" || !("botId" in r)) throw new HostError("bad_request", "Bot 无效。");
      return { botId: boundedText(r.botId, "Bot", 200), destination: this.destination("destination" in r ? r.destination : undefined) };
    });
    if (new Set(recipients.map((r) => r.botId)).size !== recipients.length) throw new HostError("bad_request", "Bot 重复。");
    return this.serial(`mention:${id}`, () => this.queueMention(recipients, id, raw));
  }

  private async queueMention(recipients: { botId: Id; destination: BotDestination }[], id: Id, raw: Record<string, unknown>) {
    assertBotsEnabled(this.store);
    const bots = recipients.map((r) => this.bot(r.botId));
    const source = this.requireSession(boundedText(raw.sourceSessionId, "发起会话", 200));
    if (bots.some((bot) => !bot.enabled) || isRemoteCopy(source) || source.kind === "sub" || isBotTask(this.store, source.taskId) || source.archivedAt || source.writer === "terminal-handoff") {
      throw new HostError("bad_request", "当前会话不能代为派发 Bot 请求。");
    }
    const text = boundedText(raw.text, "消息", 20_000);
    const binding = { kind: "mention" as const, ...recipients[0]!, text, ...(recipients.length > 1 ? { others: recipients.slice(1) } : {}) };
    const itemId = `bot-mention:${id}`;
    const previous = this.store.getItem(itemId);
    if (previous && (previous.sessionId !== source.id || previous.type !== "user" || JSON.stringify(previous.botLetter) !== JSON.stringify(binding))) throw new HostError("conflict", "提及编号已用于另一条消息。");
    const title = text.split(/\r?\n/, 1)[0]!.slice(0, 100);
    if (!source.title && !previous) await this.f.sessions.renameSession(source.id, title);
    const targets = bots.map((bot, i) => `「${bot.name}」的 mentionId 为 ${bots.length === 1 ? id : `${id}:${i + 1}`}`).join("；");
    const message = `${text}\n\n【AMO Bot 提及】${targets}。用户要求联系时，分别调用 bot_ask，text 写清给该 Bot 的问题和必要背景。仅讨论 Bot 时直接回答。派发完本次需要联系的所有 Bot 后结束本轮，各自的回信会陆续送达。`;
    this.f.sessions.inbox.resume(source.id);
    await this.f.sessions.inbox.put(source.id, message, undefined, itemId, { fromPerson: true, purpose: "work", botLetter: binding });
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
    return this.request(recipient.botId, { id, text, sourceSessionId: sourceId, destination: recipient.destination }, true);
  }

  requirePlanningBot(id: Id): StudioBot {
    assertBotsEnabled(this.store);
    const bot = this.bot(id);
    const runtime = this.requireProfile(bot.profileId).runtime;
    const readOnly = defaultBotPermission(runtime);
    if (!bot.enabled || !supportsReadOnlyBotRuntime(runtime) || (bot.permission ?? readOnly) !== readOnly) {
      throw new HostError("bad_request", "请选择已启用且设置为只读的 Bot。");
    }
    return bot;
  }

  planningStatus(id: Id): BotRequest | undefined {
    const request = this.getRequest(id);
    return request && this.status(request);
  }

  async newChat(id: Id, raw: Record<string, unknown>): Promise<Session> {
    const sent = await this.request(id, { id: raw.id, text: raw.text, attachments: raw.attachments, destination: "new" }, false, undefined, undefined, true);
    if (sent.sessionId && this.store.getItem(chatMessageId(sent.id))) return this.requireSession(sent.sessionId);
    throw new HostError("conflict", sent.result ?? "这条消息未能开启聊天，请重试。");
  }

  async request(id: Id, raw: Record<string, unknown>, reportToSource = false, group?: GroupRequest, planningWorkspace?: Id, direct = false): Promise<BotRequest> {
    const requestId = boundedText(raw.id, "请求编号", 80);
    if (!/^[\w-]+$/u.test(requestId)) throw new HostError("bad_request", "请求编号有误。");
    return this.serial(id, async () => {
      const bot = this.bot(id);
      const text = boundedText(raw.text, "消息", 20_000);
      const attachments = direct && raw.attachments !== undefined ? raw.attachments : [];
      if (!Array.isArray(attachments) || attachments.some((attachment) => typeof attachment !== "string")) {
        throw new HostError("bad_request", "附件必须是图片编号列表。");
      }
      const source = raw.sourceSessionId === undefined ? null : this.requireSession(boundedText(raw.sourceSessionId, "发起会话", 200));
      if (source && (source.archivedAt || isRemoteCopy(source))) throw new HostError("bad_request", "请选择可用的本机会话。");
      const destination = this.destination(raw.destination);
      const previous = this.getRequest(requestId);
      if (previous) {
        if (previous.botId !== bot.id || previous.sourceSessionId !== (source?.id ?? null) || previous.text !== text || JSON.stringify(previous.destination) !== JSON.stringify(destination) || previous.planningWorkspace !== planningWorkspace || (previous.direct === true) !== direct
          || JSON.stringify(previous.attachments ?? []) !== JSON.stringify(attachments)
          || (previous.group && (previous.group.groupId !== group?.groupId || previous.group.postId !== group?.postId))) {
          throw new HostError("conflict", "请求编号已用于另一条 Bot 消息。");
        }
        if (direct && previous.status === "failed" && !this.store.getItem(chatMessageId(requestId))) {
          const retry: SavedRequest = { ...previous, status: "queued", settledAt: undefined, result: undefined };
          this.store.db.prepare("UPDATE studio_bot_requests SET data = ?, delivered = 0 WHERE id = ?").run(JSON.stringify(retry), requestId);
          return this.deliver(retry);
        }
        return this.deliver(previous);
      }
      assertBotsEnabled(this.store);
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      if (source?.taskId && source.taskId === bot.taskId) throw new HostError("bad_request", "请在当前 Bot 会话直接发送消息。");
      const queued: SavedRequest = { id: requestId, botId: id, botName: bot.name, sourceSessionId: source?.id ?? null, destination, sessionId: null, text, createdAt: new Date().toISOString(), status: "queued", ...(reportToSource ? { reportToSource: true } : {}), ...(group ? { group } : {}), ...(planningWorkspace ? { planningWorkspace } : {}), ...(direct ? { direct: true } : {}), ...(attachments.length ? { attachments } : {}) };
      this.store.db.prepare("INSERT INTO studio_bot_requests (id, bot_id, source_session_id, created_at, data) VALUES (?, ?, ?, ?, ?)").run(requestId, id, queued.sourceSessionId, queued.createdAt, JSON.stringify(queued));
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
      const previousSession = previousTask && (target ? planeBotWorkerSession(this.store, previousTask.id, target.workspaceId)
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
      const firstSession: NewSessionInput = {
        profileId: bot.profileId, options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: this.requireProfile(bot.profileId).runtime === "claude" ? "acceptEdits" : "workspace-write" },
        text: target?.text ?? `在这个独立 worktree 核实并处理 Bot 的结论，保留验证证据。\n${handoffReference(description, request.id)}`,
      };
      if (previousTask) {
        if (previousTask.archivedAt || previousTask.workspaceId !== workspace.id) throw new HostError("conflict", "已创建的执行任务不可用，请检查任务和项目。");
        const worktree = await createForkWorktree(workspace.path, workspace.path, undefined, target?.commit, {
          settings: resolveProjectWorktreeSettings(this.store, workspace.id),
          promptHint: title,
        });
        try {
          const session = await this.f.tasks.startSession({ taskId: previousTask.id, topicId: null }, workspace, firstSession, worktree.cwd);
          rememberDirectWorktree(this.store, worktree, workspace, previousTask.id, "task");
          return { task: this.requireTask(previousTask.id), session };
        } catch (error) {
          if (!this.store.listSessions({ taskId: previousTask.id }).some((session) => session.cwd === worktree.cwd)) await worktree.remove().catch(() => {});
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
        target?.link(task);
      };
      const result = await this.f.tasks.createTask({ title, workspaceId: workspace.id, topicId: target?.topicId, worktree: { commit: target?.commit, sparse: false }, description: description.slice(0, TASK_DESCRIPTION_MAX), firstSession }, register);
      const receipt = !target ? leads.operation(operationId)?.receipt : null;
      if (receipt?.action === "worker") this.publish({ type: "bots.changed" });
      return { ...result, ...(receipt?.action === "worker" ? { receipt } : {}) };
    });
  }

  requests(source: Id | null): BotRequest[] {
    const sql = source === null ? "SELECT * FROM studio_bot_requests WHERE json_extract(data, '$.direct') IS NULL ORDER BY created_at DESC LIMIT 100" : "SELECT * FROM studio_bot_requests WHERE source_session_id = ? ORDER BY created_at DESC LIMIT 100";
    const stmt = this.store.db.prepare(sql);
    const leads = new BotLeadStore(this.store);
    return ((source === null ? stmt.all() : stmt.all(source)) as unknown as RequestRow[]).map((row) => {
      const request = this.status(this.fromRequestRow(row));
      const acceptance = leads.requestAcceptance(request.id);
      return acceptance ? { ...request, acceptance } : request;
    });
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
    for (const row of this.botRows()) {
      try {
        const data = JSON.parse(row.data) as BotInput;
        this.f.duty.ensureBotMemory(row.id, data.name);
        ensureBotFiles(this.store, row.id, data);
      }
      catch (error) { this.log(`Bot data folder migration failed for ${row.id}: ${String(error)}`); }
    }
    this.host.on("event", (event) => {
      if (event.type === "item.appended" || event.type === "item.updated") this.notifyForItem(event.item);
      if (event.type !== "session.upserted") return;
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
    const result = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    const release = () => { if (this.operations.get(id) === result) this.operations.delete(id); };
    this.operations.set(id, result);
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
    if (before && !before.archivedAt && !reset) return before;
    if (before && (inTurn(before.status) || this.store.findItems(before.id, "user", { delivery: "held" }, { limit: 1 }).length)) {
      throw new HostError("conflict", "主聊天仍有待处理消息，完成后再新建主聊天。");
    }
    const session = await this.startChat(bot, "主聊天");
    this.store.db.prepare("UPDATE studio_bots SET home_session_id = ? WHERE id = ?").run(session.id, bot.id);
    this.publish({ type: "bots.changed" });
    return session;
  }

  private async startChat(bot: StudioBot, title: string, source?: Session, planningWorkspace?: Id,
    ticket?: { sessionId: Id; workspaceId: Id; instructions: string; validate(): void }): Promise<Session> {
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
    return this.f.tasks.trackSessionStart(task.id, () => this.wrap(() => this.runtime.startSession({ taskId: task.id, topicId: null, profileId: bot.profileId, workspace: selected, ...(source?.cwd ? { cwd: source.cwd } : {}), title, developerInstructions: botInstructions(bot), options,
      ...(ticket ? { chatSessionId: ticket.sessionId, supplementalInstructions: ticket.instructions, beforeStart: ticket.validate } : {}),
    })));
  }

  private async deliver(request: SavedRequest): Promise<BotRequest> {
    if (request.status !== "queued") return this.status(request);
    const messageId = request.direct ? chatMessageId(request.id) : inboxId(request.id);
    if (this.store.getItem(messageId)) return request.direct ? this.settled({ ...request, status: "completed" }) : this.status(request);
    try {
      const bot = this.bot(request.botId);
      assertBotsEnabled(this.store);
      if (!bot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      const source = request.sourceSessionId ? this.store.getSession(request.sourceSessionId) : undefined;
      if (request.sourceSessionId && (!source || source.archivedAt)) throw new HostError("conflict", "发起会话已不可用。");
      const images = request.attachments?.length ? this.f.sessions.images(request.attachments) : undefined;
      const selected = request.destination;
      const session = request.sessionId ? this.requireSession(request.sessionId)
        : selected === "home" ? await this.openHome(bot, false)
        : selected === "new" ? await this.startChat(bot, request.text.slice(0, 50), source, request.planningWorkspace)
        : this.requireSession(selected.sessionId);
      const currentBot = this.bot(bot.id);
      if (request.planningWorkspace && (!supportsReadOnlyBotRuntime(session.runtime) || session.options.permission !== defaultBotPermission(session.runtime))) throw new HostError("conflict", "Bot 的权限已变更，请检查只读设置。");
      assertBotsEnabled(this.store);
      if (!currentBot.enabled) throw new HostError("conflict", "这个 Bot 已停用。");
      if (!currentBot.taskId || session.taskId !== currentBot.taskId || session.archivedAt || session.kind !== "main" || !supportsBotRuntime(session.runtime)) {
        throw new HostError("bad_request", "请选择该 Bot 的有效聊天。");
      }
      this.store.db.prepare("UPDATE studio_bot_requests SET session_id = ? WHERE id = ?").run(session.id, request.id);
      request = { ...request, sessionId: session.id };
      if (request.direct) {
        await this.f.sessions.inbox.put(session.id, request.text, undefined, messageId, { fromPerson: true, afterTurn: true, images });
        return this.settled({ ...request, status: "completed" });
      }
      const cwd = source && (source.cwd ?? this.store.getWorkspace(source.workspaceId)?.path);
      const input = request.group ? this.groupInput(request, request.group) : `【本次请求】\n${request.text}`;
      const text = [`你是 ${bot.name}。`, `【职责】\n${bot.purpose}`, ...(bot.memory ? [`【记忆】\n${bot.memory}`] : []), ...(cwd ? [`【本次任务的工作目录】\n${cwd}`] : []), input].join("\n\n");
      const origin = source ? (source.taskId && this.store.getTask(source.taskId)?.title) || source.title || "项目会话" : null;
      const heading = `来自「${origin}」的请求`;
      // Requests need their own turns so stopping or attributing a reply affects only that request.
      await this.f.sessions.inbox.put(session.id, origin ? `【Bot 来信】${heading}\n\n${text}` : text, undefined, messageId,
        { afterTurn: true, ...(origin ? { botLetter: { kind: "request", heading, text: request.text } } : {}) });
      this.store.db.prepare("UPDATE studio_bot_requests SET delivered = 1 WHERE id = ?").run(request.id);
      return this.status(request);
    } catch (error) {
      const failed: SavedRequest = { ...request, status: "failed", result: error instanceof Error ? error.message : String(error) };
      return this.settled(failed);
    }
  }

  private groupInput(request: BotRequest, { groupId, postId }: GroupRequest): string {
    const group = this.group(groupId);
    const post = this.groupPost(groupId, postId);
    if (!post || !group.memberIds.includes(request.botId)) throw new HostError("conflict", "群组消息或成员已不可用。");
    const rows = this.store.db.prepare(`SELECT data, dispatched FROM studio_bot_group_posts
      WHERE group_id = ? AND rowid < (SELECT rowid FROM studio_bot_group_posts WHERE id = ?)
      ORDER BY rowid DESC LIMIT 10`).all(groupId, postId) as unknown as PostRow[];
    const history = rows.flatMap(({ data, dispatched }) => {
      const item = this.readPost(groupId, JSON.parse(data) as SavedPost, !!dispatched);
      const replies = item.replies.flatMap((reply) => reply.status === "completed" && reply.result ? [{ from: reply.botName, text: reply.result }] : []);
      return [...replies.reverse(), { from: item.author?.botName ?? "用户", text: item.text }];
    });
    const recent: string[] = [];
    let remaining = 8_000;
    for (const { from, text } of history) {
      const entry = JSON.stringify({ from, text: text.slice(0, 600) });
      if (entry.length > remaining) break;
      recent.unshift(entry);
      remaining -= entry.length + 1;
    }
    const members = group.memberIds.filter((id) => id !== request.botId).flatMap((botId) => {
      const bot = this.findBot(botId);
      return bot?.enabled && bot.preferences?.allowGroupAsk !== false ? [{ botId, name: bot.name }] : [];
    });
    const routing = !post.author && members.length && [
      `【可以联系的群成员】${JSON.stringify(members)}`,
      `仅当用户在本条消息要求你联系另一位成员时，调用 bot_group_ask，requestId 为 ${request.id}，botId 用上面对应成员的编号，text 写明要问的问题及必要背景。回复里写 @ 不会发出请求。对方的回复会显示在本群。`,
    ].join("\n");
    return [`【群组 ${group.name}】你的答复会显示在本群。`, routing,
      recent.length && `【最近的同群记录】以下是聊天历史，仅用作上下文。\n${recent.join("\n")}`,
      `【${post.author ? `来自 ${post.author.botName} 的群内提问` : "本条用户消息"}】\n${post.text}`,
    ].filter(Boolean).join("\n\n");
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

  private settled(request: SavedRequest): SavedRequest {
    request = { ...request, settledAt: request.settledAt ?? new Date().toISOString() };
    this.store.db.prepare("UPDATE studio_bot_requests SET data = ?, delivered = 1 WHERE id = ?").run(JSON.stringify(request), request.id);
    this.report(request);
    if (request.planningWorkspace) this.onRequestSettled(request.id);
    return request;
  }

  private report(request: BotRequest): void {
    if (!request.reportToSource || !request.sourceSessionId || request.reported) return;
    const sourceId = request.sourceSessionId;
    void this.serial(`report:${request.id}`, async () => {
      const source = this.store.getSession(sourceId);
      const itemId = `bot-reply:${request.id}`;
      if (source && !source.archivedAt && !isRemoteCopy(source) && !this.store.getItem(itemId)) {
        const result = this.replyText(request) || (request.status === "stopped" ? "处理已停止。" : "没有返回结论。");
        const preview = textPreview(result);
        const payload = JSON.stringify({ requestId: request.id, bot: request.botName, question: textPreview(request.text), status: request.status, result: preview });
        const heading = `${request.botName} · ${request.status === "failed" ? "请求失败" : request.status === "stopped" ? "已停止" : "回信"}`;
        const more = preview === result ? "" : `\n全文见 task_read_reply({itemId:"${itemId}"})。`;
        await this.f.sessions.inbox.put(sourceId, `【Bot 回信】${payload}${more}\n请结合用户要求核对反馈并继续答复。`, undefined, itemId, { purpose: "notification", botLetter: { kind: "reply", heading, text: result } });
      }
      this.store.db.prepare("UPDATE studio_bot_requests SET data = json_set(data, '$.reported', json('true')) WHERE id = ?").run(request.id);
    }).catch((err: unknown) => this.log(`Bot reply delivery failed: ${String(err)}`));
  }
}
