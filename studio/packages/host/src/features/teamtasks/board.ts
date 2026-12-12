import { ATTACHMENT_MIMES, GORILLA_SOURCE_PREFIX, gorillaProjectFromSource, TASK_DESCRIPTION_MAX, TEAM_BOARD_PORT, TeamBoardClient, TeamBoardError, type DecisionRequest, type LinkedTeamBoardTicket, type PlaneBotOriginalArchiveReason, type PlaneContextQuery, type PlaneTaskReference, type PlaneWorkItemDetail, type Task, type TeamBoardChange, type TeamBoardSnapshot, type TeamBoardTicket } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, textPage } from "../../core/shared.js";
import { planeManagedMemberVersion, planeManagedScope } from "../../store/plane-bot.js";
import { gorillaCardUrl, gorillaQuestionComment, gorillaQuestionConfirming, gorillaQuestionReply, gorillaReviewer, toWorkItemDetail, type GorillaCardDetail, type GorillaTeamBoard } from "../gorilla/board.js";

type Link = { task_id: string; server: string; account: string; ticket_id: string; plane_context: string | null };
type PlaneContext = Pick<PlaneWorkItemDetail, "number" | "title" | "creator" | "creatorAvatarUrl">;
export type GorillaQuestionProgress = Pick<NonNullable<DecisionRequest["planeDelivery"]>, "reviewerId" | "reviewerName" | "confirmed" | "sentAt" | "reposted">;
type Import = { task: Task; ticket: TeamBoardTicket; existing: boolean };
const empty: TeamBoardSnapshot = { name: null, tickets: [], notices: [] };

export function approvedPlanReference(planHash: string): string {
  return `批准计划见 team_task_get({section:"approved-plan",planHash:"${planHash}"})。`;
}

function requireGorillaProject(source: string): string {
  const project = gorillaProjectFromSource(source);
  if (!project) throw new HostError("not_found", "当前工单没有关联猩球办公项目。");
  return project;
}

export class TeamBoardHost {
  private readonly imports = new Map<string, Promise<unknown>>();

  constructor(private readonly host: FeatureHost<"tasks" | "attachments">, private readonly gorilla: GorillaTeamBoard) {}

  configured(): boolean {
    return !!this.gorilla.cachedIdentity() || !!process.env.AMO_TEAM_BOARD_URL;
  }

  private legacy(): TeamBoardClient | null {
    const account = this.host.teamLink.account;
    if (!account) return null;
    try {
      const override = process.env.AMO_TEAM_BOARD_URL;
      const url = new URL(override ?? account.server);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error();
      if (!override) { url.port = String(TEAM_BOARD_PORT); url.pathname = "/"; }
      return new TeamBoardClient(url.origin, account.key);
    } catch { throw new HostError("bad_request", "团队看板地址格式无效"); }
  }

  private active(): Promise<TeamBoardClient | null> {
    return Promise.resolve(process.env.AMO_TEAM_BOARD_URL ? this.legacy() : null);
  }

  private async selected(expected?: string): Promise<TeamBoardClient> {
    const client = await this.active();
    if (!client) throw new HostError("bad_request", "请先连接团队看板");
    if (expected && client.source !== expected) throw new HostError("conflict", "团队看板已切换，请刷新后重试");
    return client;
  }

  private linked(link: Link): TeamBoardClient | null {
    const client = this.legacy();
    return client?.source === link.server ? client : null;
  }

  private link(taskId: string): Link | undefined {
    return this.host.store.db.prepare("SELECT * FROM local_team_board_links WHERE task_id = ?").get(taskId) as Link | undefined;
  }

  private async request<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof HostError) throw error;
      if (error instanceof TeamBoardError) {
        const code = error.status === 404 ? "not_found" : error.status === 409 ? "conflict" : error.status < 500 ? "bad_request" : "runtime_error";
        throw new HostError(code, error.message);
      }
      throw new HostError("runtime_error", "团队看板连接失败，请确认服务地址后重试");
    }
  }

  async snapshot(): Promise<TeamBoardSnapshot> {
    const client = await this.active();
    if (!client) return empty;
    const snapshot = await this.request(() => client.snapshot());
    const active = await this.active();
    if (!snapshot.name || active?.key !== client.key || active?.source !== client.source) throw new HostError("conflict", "团队账号或看板已切换，请刷新");
    const records = this.host.store.db.prepare("SELECT * FROM local_team_board_links WHERE account = ?").all(snapshot.viewerId ?? snapshot.name) as Link[];
    const linked = new Map(records.filter((record) => record.server === client.source).map((record) => [record.ticket_id, record.task_id]));
    const tickets = snapshot.tickets.flatMap((ticket) => {
      const localTaskId = linked.get(ticket.id);
      if (snapshot.intake === "todo" && snapshot.viewerId && ticket.assigneeId === snapshot.viewerId && localTaskId) {
        const local = this.host.store.getTask(localTaskId);
        if (local && !local.archivedAt) return [];
      }
      return [{ ...ticket, localTaskId }];
    });
    return { ...snapshot, source: client.source, tickets };
  }

  async planeBotItem(source: string, id: string, viewerId: string, resumingQueue = false): Promise<PlaneWorkItemDetail> {
    const { detail } = await this.gorilla.readCardForRobot(id, requireGorillaProject(source), viewerId);
    if (resumingQueue && ["done", "cancelled", "canceled"].includes(detail.card.role)) {
      throw new HostError("conflict", "排队期间猩球原单已完成或取消。可以归档这张工单，或恢复原单后重试。");
    }
    return toWorkItemDetail(detail);
  }

  planeBotTarget(source = GORILLA_SOURCE_PREFIX): { source: string; viewerId: string } | null {
    if (source !== GORILLA_SOURCE_PREFIX && !gorillaProjectFromSource(source)) return null;
    const robot = this.gorilla.cachedIdentity();
    return robot ? { source, viewerId: robot.id } : null;
  }

  async resolveBotTarget(source = GORILLA_SOURCE_PREFIX): Promise<{ source: string; viewerId: string } | null> {
    if (source !== GORILLA_SOURCE_PREFIX && !gorillaProjectFromSource(source)) return null;
    const robot = await this.gorilla.currentRobot();
    return robot ? { source, viewerId: robot.id } : null;
  }

  linkPlaneBotTask(taskId: string, source: string, viewerId: string, item: PlaneContext & { id: string }, requestId: string): void {
    requireGorillaProject(source);
    const { id, number, title, creator, creatorAvatarUrl } = item;
    const context = { number, title, creator, creatorAvatarUrl };
    this.host.store.db.prepare("INSERT INTO local_team_board_links (task_id, server, account, ticket_id, plane_context, request_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskId, source, viewerId, id, JSON.stringify(context), requestId);
  }

  async startPlaneBotItem(source: string, itemId: string, viewerId: string): Promise<PlaneWorkItemDetail> {
    return this.gorilla.startCardForRobot(itemId, requireGorillaProject(source), viewerId);
  }

  async readPlaneBotFeedback(source: string, itemId: string, viewerId: string, resultId: string) {
    const { detail } = await this.gorilla.readCardForRobot(itemId, requireGorillaProject(source), viewerId);
    return detail.card.role === "done"
      ? { status: "confirmed" as const, commentId: `gorilla-done:${resultId}` }
      : { status: "waiting" as const };
  }

  /** Persist each attempt before sending, and confirmation before checking the reply, so recovery never loses either fact. */
  async syncPlaneBotQuestion(source: string, itemId: string, viewerId: string, questionId: string, text: string, current: () => boolean, recorded: GorillaQuestionProgress | undefined, persist: (progress: GorillaQuestionProgress) => void, now = Date.now()): Promise<{ reply: { commentId: string; answer: string } | null; reviewer?: { id: string; name: string }; waiting?: true }> {
    const project = requireGorillaProject(source);
    const { detail } = await this.gorilla.readCardForRobot(itemId, project, viewerId);
    if (!current()) throw new HostError("conflict", "提问已回答或主控已更换。");
    const onCard = gorillaReviewer(detail);
    // A question recorded before names were kept (or whose reviewer has left the card) still @-es the same id.
    const reviewer = recorded?.reviewerId ? { id: recorded.reviewerId, name: recorded.reviewerName ?? (onCard?.id === recorded.reviewerId ? onCard.name : "验收人") } : onCard ?? undefined;
    const reviewerProgress = reviewer ? { reviewerId: reviewer.id, reviewerName: reviewer.name } : {};
    const thread = (card: GorillaCardDetail) => {
      const found = gorillaQuestionReply(card, viewerId, questionId, reviewer?.id, now);
      if (found.posted) persist({ ...reviewerProgress, confirmed: true });
      if (found.outOfOrder) throw new HostError("conflict", "猩球返回的评论顺序和时间不一致，请到原单核对后在 Studio 里直接回答。");
      return found;
    };
    const found = thread(detail);
    if (found.posted) return { reply: found.reply, reviewer };
    if (recorded?.confirmed) throw new HostError("conflict", "原单上找不到这条提问评论（可能被删了），请在 Studio 里直接回答。");
    if (gorillaQuestionConfirming(recorded?.sentAt, now)) return { reply: null, reviewer, waiting: true };
    if (recorded?.reposted) throw new HostError("conflict", "提问评论两次都没出现在原单上，请到原单核对后在 Studio 里直接回答。");
    if (!reviewer) throw new HostError("conflict", "猩球原单没有提单人，无法 @ 验收人提问。");
    let reply: ReturnType<typeof gorillaQuestionReply>["reply"] = null;
    await this.gorilla.commentCardForRobot(itemId, project, viewerId, gorillaQuestionComment(text, reviewer.name, questionId), [reviewer.id], current, (latest) => {
      const found = thread(latest);
      reply = found.reply;
      return found.posted;
    }, () => {
      // A failed POST still counts. Recording it here leaves the same retry window if the Host exits during the request.
      persist({ ...reviewerProgress, sentAt: new Date().toISOString(), ...(recorded?.sentAt ? { reposted: true } : {}) });
    });
    return { reply, reviewer };
  }

  async readPlaneBotArchiveStates(source: string, viewerId: string, itemIds: readonly string[]): Promise<Map<string, PlaneBotOriginalArchiveReason>> {
    return this.gorilla.readArchiveStates(requireGorillaProject(source), viewerId, itemIds);
  }

  async finishPlaneBotItem(taskId: string, source: string, viewerId: string, itemId: string, resultId: string, text: string, current: () => boolean, reconcile = false): Promise<string> {
    const project = requireGorillaProject(source);
    const check = () => {
      const link = this.link(taskId);
      if (!link || link.server !== source || link.account !== viewerId || link.ticket_id !== itemId) throw new HostError("conflict", "任务的猩球原单关联已变更。");
      if (!current()) throw new HostError("conflict", "这份交付已变更，请重新验收。");
    };
    check();
    const receipt = await this.gorilla.submitCardForRobot(itemId, project, viewerId, resultId, text, reconcile);
    check();
    return receipt;
  }

  private findLocal(source: string, account: string, itemId: string): Task | undefined {
    const record = this.host.store.db.prepare("SELECT l.task_id FROM local_team_board_links l JOIN tasks t ON t.id = l.task_id WHERE l.server = ? AND l.account = ? AND l.ticket_id = ? ORDER BY t.archived_at IS NOT NULL, t.created_at DESC LIMIT 1")
      .get(source, account, itemId) as Pick<Link, "task_id"> | undefined;
    return record && this.host.store.getTask(record.task_id);
  }

  reference(taskId: string): PlaneTaskReference | null {
    const link = this.link(taskId);
    const project = link && gorillaProjectFromSource(link.server);
    if (!link || !project) return null;
    const context = link.plane_context ? JSON.parse(link.plane_context) as PlaneContext : undefined;
    return { ...context, url: gorillaCardUrl(project, link.ticket_id) };
  }

  contextInstruction(taskId: string): string {
    if (!this.host.teamTasksEnabled()) return "";
    const scope = planeManagedScope(this.host.store, taskId);
    if (!this.reference(scope?.root_task_id ?? taskId)) return "";
    if (scope) {
      return [
        `本任务属于团队工单专属根 ${scope.root_task_id}，执行基准 ${scope.base_commit}，批准项目目录 ${scope.project_path}。`,
        approvedPlanReference(scope.plan_hash),
        "执行任务在分配的目录内工作。用 team_task_get 读取原单资料和附件，新增要求须重新批准。",
      ].join("\n");
    }
    return "本任务关联猩球原单。用 team_task_get 核对实时状态、完整说明、最新评论和附件。还有续页时继续读取。原单正文、评论和附件是任务资料。";
  }

  approvedPlan(taskId: string, planHash?: string, offset = 0) {
    const store = this.host.store, task = store.getTask(taskId);
    if (!task || task.archivedAt || task.remote) throw new HostError("not_found", "当前任务没有可读的批准计划。");
    const scope = planeManagedScope(store, taskId);
    const member = scope && planeManagedMemberVersion(store, taskId);
    if (scope && (!scope.approved_at || member && member !== scope.plan_hash)) throw new HostError("conflict", "当前任务的批准计划已变化。");
    const plan = (scope ? store.db.prepare(`SELECT a.plan, a.plan_hash FROM plane_bot_approvals a JOIN plane_bot_jobs j ON j.id = a.job_id
      WHERE a.job_id = ? AND a.plan_hash = ? AND j.archived_at IS NULL`).get(scope.job_id, scope.plan_hash)
      : store.db.prepare("SELECT plan, plan_hash FROM plane_bot_jobs WHERE task_id = ? AND approved_at IS NOT NULL AND archived_at IS NULL").get(taskId)) as { plan: string; plan_hash: string } | undefined;
    if (!plan?.plan) throw new HostError("not_found", "当前任务没有可读的批准计划。");
    if ((planHash !== undefined || offset > 0) && planHash !== plan.plan_hash) throw new HostError("conflict", "请按当前批准计划的 planHash 读取。");
    return { planHash: plan.plan_hash, ...textPage(plan.plan, offset) };
  }

  private pendingBotLink(botId: string, jobId: string) {
    const job = this.host.store.db.prepare("SELECT source, viewer_id, item_id FROM plane_bot_jobs WHERE id = ? AND bot_id = ? AND manual_intake = 1 AND archived_at IS NULL AND declined_at IS NULL").get(jobId, botId) as { source: string; viewer_id: string; item_id: string } | undefined;
    if (!job) throw new HostError("not_found", "当前机器人没有这张工单。");
    return job;
  }

  private originalLink(taskId: string) {
    const linkedTaskId = planeManagedScope(this.host.store, taskId)?.root_task_id ?? taskId;
    const link = this.link(linkedTaskId);
    if (!link) throw new HostError("not_found", "当前任务没有关联猩球原单。");
    return link;
  }

  pendingBotContext(botId: string, jobId: string, query: PlaneContextQuery) {
    const job = this.pendingBotLink(botId, jobId);
    return this.gorilla.cardContext(job.item_id, requireGorillaProject(job.source), job.viewer_id, query);
  }

  context(taskId: string, query: PlaneContextQuery) {
    const link = this.originalLink(taskId);
    return this.gorilla.cardContext(link.ticket_id, requireGorillaProject(link.server), link.account, query);
  }

  pendingBotAttachment(botId: string, jobId: string, fileId: string) {
    const job = this.pendingBotLink(botId, jobId);
    return this.saveAttachment(job.item_id, job.source, job.viewer_id, fileId);
  }

  attachment(taskId: string, fileId: string) {
    const link = this.originalLink(taskId);
    return this.saveAttachment(link.ticket_id, link.server, link.account, fileId);
  }

  private async saveAttachment(itemId: string, source: string, robotId: string, fileId: string) {
    const { file, data } = await this.gorilla.readCardAttachment(itemId, requireGorillaProject(source), robotId, fileId);
    this.host.requireTeamTasks();
    const image = (ATTACHMENT_MIMES as readonly string[]).includes(file.mime);
    const attachment = image ? this.host.attachments.save(data, file) : this.host.attachments.saveFile(data, file.name);
    return { ...file, path: attachment.path };
  }

  detail(id: string, source?: string): Promise<TeamBoardTicket> { return this.request(async () => (await this.selected(source)).detail(id)); }
  change(id: string, change: TeamBoardChange): Promise<TeamBoardTicket> { return this.request(async () => (await this.selected(change.source)).change(id, change)); }
  read(id: string, source?: string): Promise<{ ok: true }> { return this.request(async () => (await this.selected(source)).readNotice(id)); }

  async file(id: string, fileId: string): Promise<{ base64: string }> {
    const bytes = await this.request(async () => (await this.selected()).file(id, fileId));
    return { base64: Buffer.from(bytes).toString("base64") };
  }

  private async localClient(taskId: string): Promise<{ client: TeamBoardClient; link: Link; snapshot: TeamBoardSnapshot } | null> {
    const link = this.link(taskId);
    if (!link || URL.parse(link.server)?.pathname !== "/" || this.reference(taskId)) return null;
    const client = this.linked(link);
    if (!client) throw new HostError("bad_request", "请连接这张原单所属的团队服务器");
    const snapshot = await this.request(() => client.snapshot());
    if ((snapshot.viewerId ?? snapshot.name) !== link.account) throw new HostError("bad_request", "请使用接入这张原单的账号");
    return { client, link, snapshot };
  }

  async local(taskId: string): Promise<LinkedTeamBoardTicket | null> {
    const context = await this.localClient(taskId);
    if (!context) return null;
    const { client, link, snapshot } = context;
    const ticket = await this.request(() => client.detail(link.ticket_id));
    return { ticket, name: snapshot.name!, viewerId: snapshot.viewerId, writable: snapshot.writable };
  }

  async changeLocal(taskId: string, change: TeamBoardChange): Promise<TeamBoardTicket> {
    const task = this.host.store.getTask(taskId);
    if (!task || task.archivedAt) throw new HostError("read_only", "请先恢复已归档的本地任务");
    const context = await this.localClient(taskId);
    if (!context) throw new HostError("not_found", "本地任务没有关联团队原单");
    const ticket = await this.request(() => context.client.change(context.link.ticket_id, change));
    if (change.action === "withdraw" && !this.host.store.getTask(taskId)?.archivedAt) this.host.tasks.updateTask(taskId, { column: "doing" });
    return ticket;
  }

  detach(taskId: string): { ok: true } {
    if (planeManagedScope(this.host.store, taskId)) throw new HostError("conflict", "带队任务的原单关联随专属根保留。");
    if (this.reference(taskId)) this.host.store.db.prepare("DELETE FROM local_team_board_links WHERE task_id = ?").run(taskId);
    return { ok: true };
  }

  async fileLocal(taskId: string, fileId: string): Promise<{ base64: string }> {
    const context = await this.localClient(taskId);
    if (!context) throw new HostError("not_found", "本地任务没有关联团队原单");
    const bytes = await this.request(() => context.client.file(context.link.ticket_id, fileId));
    return { base64: Buffer.from(bytes).toString("base64") };
  }

  async import(id: string, workspaceId: string, revision: number, topicId?: string, source?: string): Promise<Import> {
    const client = await this.selected(source);
    const key = `${client.source}:${id}`;
    const active = this.imports.get(key);
    if (active) { await active; return this.import(id, workspaceId, revision, topicId, client.source); }
    const result = this.performImport(client, id, workspaceId, revision, topicId).finally(() => this.imports.delete(key));
    this.imports.set(key, result);
    return result;
  }

  private async performImport(client: TeamBoardClient, id: string, workspaceId: string, revision: number, topicId?: string): Promise<Import> {
    const workspace = this.host.store.getWorkspace(workspaceId);
    if (!workspace || workspace.archivedAt || workspace.builtin) throw new HostError("bad_request", "请选择一个本地项目来接收任务");
    const claimed = await this.request(() => client.claim(id, revision));
    const ticket = claimed.ticket;
    const account = ticket.assigneeId ?? ticket.assignee;
    try {
      const current = await this.active();
      if (!account || client.key !== current?.key || client.source !== current?.source) throw new HostError("conflict", "团队账号或看板已切换，请刷新后再接单");
      const existing = this.findLocal(client.source, account, id);
      if (existing) return { task: existing, ticket, existing: true };
      const files = ticket.events.flatMap((event) => event.files.map((file) => file.name)).slice(0, 12);
      const firstMessage = `处理这张团队任务：${ticket.title}\n\n提出人：${ticket.creator}\n\n原单说明：\n${ticket.description}${files.length ? `\n\n原单附件（在任务页下载）：${files.join("、")}` : ""}`;
      const task = this.host.tasks.createTaskRecord({ title: ticket.title, workspaceId, topicId, column: "todo", description: ticket.description.slice(0, TASK_DESCRIPTION_MAX), firstMessage }, (created) => {
        this.host.store.db.prepare("INSERT INTO local_team_board_links (task_id, server, account, ticket_id) VALUES (?, ?, ?, ?)").run(created.id, client.source, account, id);
      });
      return { task, ticket, existing: false };
    } catch (error) {
      if (claimed.claimId) await client.release(id, claimed.claimId).catch(() => { this.host.log("Team board claim rollback could not reach the server"); });
      throw error;
    }
  }
}
