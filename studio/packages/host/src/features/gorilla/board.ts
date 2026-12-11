import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { GORILLA_BOARD_ORIGIN, GORILLA_ITEM_ID_PATTERN, GORILLA_PROJECT_ID_PATTERN, MAX_ATTACHMENT_BYTES, type GorillaBoardProject, type GorillaBoardReference, type GorillaRobotStatus, type PlaneBotOriginalArchiveReason, type PlaneContextQuery, type PlaneItemContext, type PlaneWorkItemDetail } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { HostError, textPage } from "../../core/shared.js";

export const GORILLA_BOARD_CREDENTIAL = "gorilla-team-board";
const ROBOT_CACHE_KEY = "team-board:gorilla-robot";
const TIMEOUT = 12_000;

const projectSchema = z.object({ id: z.string(), name: z.string() });
const projectListSchema = z.union([
  z.object({ projects: z.array(projectSchema) }).transform((value) => value.projects),
  z.array(projectSchema),
]);
const robotSchema = z.object({ robot: z.object({ id: z.string(), name: z.string() }) });
const cachedRobotSchema = z.object({ credentialId: z.string(), id: z.string(), name: z.string() });
const commentSchema = z.object({
  id: z.string().optional(),
  text: z.string().optional(),
  content: z.string().optional(),
  author: z.union([z.string(), z.object({ id: z.string().optional(), kind: z.string().optional(), name: z.string().optional() })]).optional(),
  createdAt: z.union([z.number(), z.string()]).optional(),
  at: z.number().optional(),
});
const fileSchema = z.object({ id: z.string().regex(/^bf_[a-zA-Z0-9_-]+$/), name: z.string(), mime: z.string(), size: z.number().int().nonnegative() });
const cardResponseSchema = z.object({
  card: z.object({
    id: z.string().regex(GORILLA_ITEM_ID_PATTERN),
    projectId: z.string().regex(GORILLA_PROJECT_ID_PATTERN),
    key: z.string(),
    title: z.string(),
    description: z.string().nullish(),
    role: z.string(),
    assignee: z.object({ id: z.string(), name: z.string(), kind: z.string() }).nullish(),
    creator: z.union([z.string(), z.object({ id: z.string().optional(), name: z.string() })]).nullish(),
    requester: z.object({ id: z.string(), name: z.string() }).nullish(),
    createdBy: z.object({ id: z.string(), kind: z.string().optional(), name: z.string() }).nullish(),
    review: z.object({ note: z.string().nullish(), status: z.string().nullish() }).nullish(),
  }),
  project: z.object({ id: z.string().regex(GORILLA_PROJECT_ID_PATTERN), name: z.string() }),
  comments: z.array(commentSchema).optional(),
  files: z.array(fileSchema).optional(),
});
const taskListSchema = z.object({
  tasks: z.array(z.object({ id: z.string().regex(GORILLA_ITEM_ID_PATTERN), role: z.string().optional() })),
});

export type GorillaCardDetail = z.infer<typeof cardResponseSchema>;

function credentialId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function gorillaOrigin(): string {
  const testOrigin = process.env.AMO_STUDIO_TEST === "1" ? URL.parse(process.env.AMO_STUDIO_TEST_GORILLA_ORIGIN ?? "") : null;
  return testOrigin?.hostname === "127.0.0.1" && testOrigin.protocol === "http:" ? testOrigin.origin : GORILLA_BOARD_ORIGIN;
}

function creatorName(creator: GorillaCardDetail["card"]["creator"]): string {
  if (typeof creator === "string" && creator.trim()) return creator.trim();
  if (creator && typeof creator === "object" && creator.name.trim()) return creator.name.trim();
  return "猩球办公";
}

function commentAuthor(author: z.infer<typeof commentSchema>["author"]): string {
  if (typeof author === "string" && author.trim()) return author.trim();
  if (author && typeof author === "object" && author.name?.trim()) return author.name.trim();
  return "成员";
}

function commentTimestamp(entry: z.infer<typeof commentSchema>): number {
  if (typeof entry.at === "number") return entry.at;
  if (typeof entry.createdAt === "number") return entry.createdAt;
  if (typeof entry.createdAt === "string") {
    const parsed = Date.parse(entry.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function mapComments(comments: GorillaCardDetail["comments"] = []) {
  return comments.map((entry, index) => ({
    id: entry.id || `gorilla-comment-${index}`,
    author: commentAuthor(entry.author),
    text: entry.text ?? entry.content ?? "",
    at: commentTimestamp(entry),
    files: [] as [],
    canEdit: false,
    canDelete: false,
  }));
}

/**
 * The card's reviewer: the person who raised it. Gorilla sends `submit` to them for review, so the Bot's questions go to
 * them too (2026-12-09, the user: 只 @ 验收人; the assignee is the Bot itself). createdBy counts only when it is a person.
 */
export function gorillaReviewer(detail: GorillaCardDetail): { id: string; name: string } | null {
  const { requester, createdBy } = detail.card;
  if (requester?.id) return { id: requester.id, name: requester.name };
  if (createdBy?.id && createdBy.kind === "person") return { id: createdBy.id, name: createdBy.name };
  return null;
}

/** After the reviewer's first reply, how long to wait for the rest of it (2026-12-09, the user chose this: 分几条回复也要收全). */
export const GORILLA_REPLY_MERGE_MS = 60_000;
/** How long to look for a comment after each send attempt before trying again or asking for a manual answer (2026-12-09). */
export const GORILLA_UNSURE_REPOST_MS = 5 * 60_000;

export function gorillaQuestionConfirming(sentAt: string | undefined, now = Date.now()): boolean {
  return sentAt !== undefined && now - Date.parse(sentAt) < GORILLA_UNSURE_REPOST_MS;
}
const MAX_ANSWER_CHARS = 2000;
const TRUNCATED_NOTE = "\n\n（回复较长，后面的内容见原单评论。）";

const questionMarker = (questionId: string) => `（提问编号：${questionId}）`;

/** The robot's comment for a question: @ the reviewer and carry the decision id, which is how its reply is found again. */
export function gorillaQuestionComment(text: string, reviewerName: string, questionId: string): string {
  return `${text}\n\n@${reviewerName} 请直接在本单评论回复，机器人看到你的回复后会自动继续。\n${questionMarker(questionId)}`;
}

const commentAuthorId = (entry: z.infer<typeof commentSchema>) => typeof entry.author === "object" ? entry.author.id : undefined;
const commentBody = (entry: z.infer<typeof commentSchema>) => (entry.text ?? entry.content ?? "").trim();
/** The comment's time, or undefined when it has none or Gorilla sent one that does not parse. */
function postedAt(entry: z.infer<typeof commentSchema>): number | undefined {
  const at = entry.at ?? (typeof entry.createdAt === "string" ? Date.parse(entry.createdAt) : entry.createdAt);
  return at !== undefined && Number.isFinite(at) ? at : undefined;
}
// Only the robot's own last line counts: a later comment quoting an older question's id must not take its answer (2026-12-09 review).
const asksQuestion = (entry: z.infer<typeof commentSchema>, marker: string) => commentBody(entry).split("\n").at(-1)?.trim() === marker;

/**
 * Finds the robot's comment for a question by its decision id (2026-12-09 review: matching the question's text let a new
 * question take an older one's answer) and the reply of the reviewer it @-ed (the user: 只认被 @ 的人). Everything they
 * wrote after the question and before the robot's next comment is the answer, taken once GORILLA_REPLY_MERGE_MS has passed
 * since their first reply, so a reply split over a few comments arrives whole. "After" is the card's own comment order, not
 * the times: an old comment without a time would otherwise sort as now and pass for a reply (2026-12-09 review). Gorilla's
 * docs do not promise that order (oldest first, as read on 12-09), so the times must agree with it: a reply is taken only
 * when it and the question have times and it is later. Anything else is outOfOrder and the person answers in Studio
 * (2026-12-09, the user chose this; Gorilla gives every comment a time, so it should not come up).
 */
export function gorillaQuestionReply(detail: GorillaCardDetail, robotId: string, questionId: string, reviewerId: string | undefined, now = Date.now()): { posted: boolean; reply: { commentId: string; answer: string } | null; outOfOrder?: true } {
  const comments = detail.comments ?? [];
  const marker = questionMarker(questionId);
  const asked = comments.findLastIndex((entry) => commentAuthorId(entry) === robotId && asksQuestion(entry, marker));
  if (asked < 0) return { posted: false, reply: null };
  let last = -Infinity;
  for (const entry of comments) {
    const at = postedAt(entry);
    if (at === undefined) continue;
    if (at < last) return { posted: true, reply: null, outOfOrder: true };
    last = at;
  }
  const replies: z.infer<typeof commentSchema>[] = [];
  for (const entry of comments.slice(asked + 1)) {
    if (commentAuthorId(entry) === robotId) break;
    if (reviewerId && commentAuthorId(entry) === reviewerId && commentBody(entry)) replies.push(entry);
  }
  const first = replies[0];
  if (!first) return { posted: true, reply: null };
  const askedAt = postedAt(comments[asked]!);
  if (askedAt === undefined || replies.some((entry) => !((postedAt(entry) ?? -Infinity) > askedAt))) return { posted: true, reply: null, outOfOrder: true };
  if (now - postedAt(first)! < GORILLA_REPLY_MERGE_MS) return { posted: true, reply: null };
  const whole = replies.map(commentBody).join("\n\n");
  const answer = whole.length > MAX_ANSWER_CHARS ? whole.slice(0, MAX_ANSWER_CHARS - TRUNCATED_NOTE.length) + TRUNCATED_NOTE : whole;
  return { posted: true, reply: { commentId: first.id || `gorilla-reply:${questionId}`, answer } };
}

export function gorillaCardUrl(projectId: string, itemId: string): string {
  return `${GORILLA_BOARD_ORIGIN}/ai/board/?project=${encodeURIComponent(projectId)}&card=${encodeURIComponent(itemId)}`;
}

export function toWorkItemDetail(data: GorillaCardDetail): PlaneWorkItemDetail {
  const { card, project } = data;
  const reviewNote = card.review?.note?.trim();
  const baseDescription = card.description ?? "";
  const description = reviewNote ? [baseDescription, `【最近一次打回说明】\n${reviewNote}`].filter(Boolean).join("\n\n") : baseDescription;
  return {
    id: card.id,
    number: card.key,
    title: card.title,
    stateId: card.role,
    priority: "none",
    assigneeIds: card.assignee ? [card.assignee.id] : [],
    labelIds: [],
    startDate: null,
    dueDate: null,
    revision: 1,
    archived: false,
    description,
    creator: creatorName(card.creator),
    url: gorillaCardUrl(project.id, card.id),
    canDelete: false,
    files: data.files ?? [],
    comments: mapComments(data.comments),
  };
}

export class GorillaTeamBoard extends Feature {
  private key(): string | null {
    return this.options.credentials?.read(GORILLA_BOARD_CREDENTIAL) ?? null;
  }

  private cacheRobot(key: string, robot: { id: string; name: string }): void {
    this.store.setKv(ROBOT_CACHE_KEY, JSON.stringify({ credentialId: credentialId(key), id: robot.id, name: robot.name }));
  }

  cachedIdentity(): { id: string; name: string } | null {
    const key = this.key();
    if (!key) return null;
    const row = this.store.getKv(ROBOT_CACHE_KEY);
    if (!row) return null;
    try {
      const saved = cachedRobotSchema.parse(JSON.parse(row.value));
      return saved.credentialId === credentialId(key) ? { id: saved.id, name: saved.name } : null;
    } catch {
      return null;
    }
  }

  async currentRobot(): Promise<{ id: string; name: string } | null> {
    const key = this.key();
    if (!key) return null;
    const cached = this.cachedIdentity();
    if (cached) return cached;
    try {
      const { robot } = await this.agentRequest(key, "me", robotSchema);
      if (this.key() === key) this.cacheRobot(key, robot);
      return robot;
    } catch {
      return null;
    }
  }

  private async agentFetch(key: string, path: string, accept: string, method: "GET" | "POST" = "GET", body?: Record<string, unknown>): Promise<Response> {
    const url = new URL(path, `${gorillaOrigin()}/ai/api/board/agent/`);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          accept,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (response.status === 401) throw new HostError("bad_request", "猩球办公钥匙无效或已收回，请更新钥匙。");
      if (response.status === 403) throw new HostError("read_only", "猩球办公机器人没有这张工单的操作权限。");
      if (response.status === 404) throw new HostError("not_found", path.startsWith("files/") ? "猩球原单中找不到这个附件，可能已被删除。" : "猩球办公中找不到这个项目或任务。");
      if (!response.ok) throw new HostError("runtime_error", `猩球办公返回 HTTP ${response.status}。`);
      return response;
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError("runtime_error", "无法连接猩球办公接口，请检查网络后重试。");
    }
  }

  private async agentRequest<T>(key: string, path: string, schema: z.ZodType<T>, method: "GET" | "POST" = "GET", body?: Record<string, unknown>): Promise<T> {
    const response = await this.agentFetch(key, path, "application/json", method, body);
    try {
      const text = await response.text();
      if (!text.trim()) return schema.parse(undefined);
      return schema.parse(JSON.parse(text));
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) throw new HostError("runtime_error", "猩球办公返回了无法识别的数据。");
      throw new HostError("runtime_error", "无法连接猩球办公接口，请检查网络后重试。");
    }
  }

  async status(): Promise<GorillaRobotStatus> {
    const key = this.key();
    if (!key) return { robot: null, projects: [], error: "" };
    try {
      const [{ robot }, projects] = await Promise.all([
        this.agentRequest(key, "me", robotSchema),
        this.listProjects(key),
      ]);
      if (key !== this.key()) throw new HostError("conflict", "猩球办公钥匙已更换，请重新读取。");
      this.cacheRobot(key, robot);
      return { robot, projects, error: "" };
    } catch (error) {
      return { robot: null, projects: [], error: error instanceof HostError ? error.message : "无法读取猩球办公机器人身份。" };
    }
  }

  async connect(input: unknown): Promise<GorillaRobotStatus> {
    const key = typeof input === "string" ? input.trim() : "";
    if (!/^gbk_[A-Za-z0-9_-]{24,250}$/.test(key)) throw new HostError("bad_request", "请输入猩球办公发放的机器人钥匙。");
    const credentials = this.options.credentials;
    if (!credentials || !("write" in credentials)) throw new HostError("runtime_error", "无法使用本机凭据管理器保存钥匙。");
    const previous = this.key();
    const [{ robot }, projects] = await Promise.all([
      this.agentRequest(key, "me", robotSchema),
      this.listProjects(key),
    ]);
    if (this.key() !== previous) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
    try { credentials.write(GORILLA_BOARD_CREDENTIAL, key); }
    catch { throw new HostError("runtime_error", "无法使用本机凭据管理器保存钥匙。"); }
    this.cacheRobot(key, robot);
    return { robot, projects, error: "" };
  }

  async projects(): Promise<{ projects: GorillaBoardProject[] }> {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先连接猩球办公机器人。");
    const projects = await this.listProjects(key);
    if (this.key() !== key) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
    return { projects };
  }

  async readCardForRobot(itemId: string, projectId: string, robotId: string): Promise<{ robot: { id: string; name: string }; detail: GorillaCardDetail }> {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
    const [{ robot }, detail] = await Promise.all([
      this.agentRequest(key, "me", robotSchema),
      this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}`, cardResponseSchema),
    ]);
    if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
    this.cacheRobot(key, robot);
    if (robot.id !== robotId) throw new HostError("conflict", "猩球办公机器人钥匙已变更，请使用发起接单时的机器人。");
    if (detail.card.id !== itemId || detail.card.projectId !== projectId || detail.project.id !== projectId) {
      throw new HostError("not_found", "猩球项目里找不到这张工单。");
    }
    return { robot, detail };
  }

  async readCardAttachment(itemId: string, projectId: string, robotId: string, fileId: string) {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
    const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
    if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
    // The download API also accepts files from other readable cards. Only use IDs on this linked card.
    const file = detail.files?.find((entry) => entry.id === fileId);
    if (!file) throw new HostError("not_found", "当前猩球原单中找不到这个附件。");
    if (file.size > MAX_ATTACHMENT_BYTES) throw new HostError("bad_request", "猩球原单附件超过 20 MB，无法下载到会话。");
    const response = await this.agentFetch(key, `files/${encodeURIComponent(file.id)}`, "application/octet-stream");
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > file.size) throw new HostError("runtime_error", "猩球原单附件大小与原单记录不一致，请重试。");
          chunks.push(value);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        if (error instanceof HostError) throw error;
        throw new HostError("runtime_error", "下载猩球原单附件时连接中断，请重试。");
      } finally {
        reader.releaseLock();
      }
    }
    if (size !== file.size) throw new HostError("runtime_error", "猩球原单附件大小与原单记录不一致，请重试。");
    if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
    return { file, data: Buffer.concat(chunks, size) };
  }

  async startCardForRobot(itemId: string, projectId: string, robotId: string): Promise<PlaneWorkItemDetail> {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
    const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
    const assigned = detail.card.assignee?.kind === "robot" && detail.card.assignee.id === robotId;
    if (!assigned) throw new HostError("conflict", "猩球原单的负责人还没有设为当前机器人。");
    let current = detail;
    if (detail.card.role === "todo") {
      let claimError: unknown;
      try { await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/claim`, z.unknown(), "POST"); }
      catch (error) { claimError = error; }
      current = (await this.readCardForRobot(itemId, projectId, robotId)).detail;
      if (current.card.role !== "doing" && claimError) throw claimError;
    }
    if (current.card.assignee?.kind !== "robot" || current.card.assignee.id !== robotId) {
      throw new HostError("conflict", "猩球原单的负责人已变化，请检查原单。");
    }
    if (current.card.role !== "doing") {
      throw new HostError("conflict", "猩球原单尚未进入「进行中」，请检查原单状态。");
    }
    return toWorkItemDetail(current);
  }

  async submitCardForRobot(itemId: string, projectId: string, robotId: string, resultId: string, summary: string, reconcile = false): Promise<string> {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
    const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
    if (reconcile && (detail.card.role === "review" || detail.card.role === "done")) return `gorilla-submit:${resultId}`;
    const reply = await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/submit`, z.unknown(), "POST", { summary });
    if (reply && typeof reply === "object" && "id" in reply && typeof (reply as { id?: unknown }).id === "string") {
      return (reply as { id: string }).id;
    }
    return `gorilla-submit:${resultId}`;
  }

  /**
   * mentions: Gorilla member ids to notify (from the card's requester or get_task's members). stillWanted is checked after the
   * last read, right before posting, so a question answered or a Host stopping meanwhile posts nothing; onCard is checked on
   * that same read, so a comment a lost receipt hid but that has reached the card since is not posted twice (2026-12-09 review).
   * beforePost persists the attempt only after those checks, so a rejection or a Host restart cannot bypass its retry window.
   * Returns whether it posted.
   */
  async commentCardForRobot(itemId: string, projectId: string, robotId: string, text: string, mentions: readonly string[], stillWanted: () => boolean, onCard: (detail: GorillaCardDetail) => boolean, beforePost: () => void): Promise<boolean> {
    const key = this.key();
    if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
    const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
    if (!stillWanted()) throw new HostError("conflict", "提问已回答或主控已更换。");
    if (onCard(detail)) return false;
    beforePost();
    await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/comments`, z.unknown(), "POST", { text, ...(mentions.length ? { mentions } : {}) });
    return true;
  }

  /** Unfinished cards assigned to the robot in one project; Gorilla's robot API lists no others. */
  async robotCards(projectId: string): Promise<{ id: string; role?: string }[]> {
    const key = this.key();
    if (!key) return [];
    const { tasks } = await this.agentRequest(key, `tasks?project=${encodeURIComponent(projectId)}`, taskListSchema);
    if (this.key() !== key) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
    return tasks;
  }

  async readArchiveStates(projectId: string, robotId: string, itemIds: readonly string[]): Promise<Map<string, PlaneBotOriginalArchiveReason>> {
    const key = this.key();
    const result = new Map<string, PlaneBotOriginalArchiveReason>();
    if (!key) return result;
    const { robot } = await this.agentRequest(key, "me", robotSchema);
    if (this.key() !== key || robot.id !== robotId) return result;
    this.cacheRobot(key, robot);
    const listed = await this.agentRequest(key, `tasks?project=${encodeURIComponent(projectId)}&all=1`, taskListSchema).catch(() => null);
    if (listed) {
      const byId = new Map(listed.tasks.map((task) => [task.id, task.role]));
      for (const itemId of itemIds) {
        const role = byId.get(itemId);
        if (role === "done") result.set(itemId, "done");
        else if (role === "cancelled" || role === "canceled") result.set(itemId, "cancelled");
      }
      return result;
    }
    for (const itemId of itemIds) {
      try {
        const detail = await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}`, cardResponseSchema);
        if (detail.card.role === "done") result.set(itemId, "done");
        else if (detail.card.role === "cancelled" || detail.card.role === "canceled") result.set(itemId, "cancelled");
      } catch (error) {
        if (error instanceof HostError && error.code === "not_found") result.set(itemId, "original-missing");
      }
    }
    return result;
  }

  async cardContext(itemId: string, projectId: string, robotId: string, query: PlaneContextQuery): Promise<Omit<PlaneItemContext, "viewerId">> {
    const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
    const item = toWorkItemDetail(detail);
    const readAt = Date.now();
    const offset = query.offset ?? 0;
    const summaryItem = {
      id: item.id,
      url: item.url,
      number: item.number,
      title: item.title,
      state: item.stateId,
      assignees: detail.card.assignee ? [detail.card.assignee.name] : [],
      priority: item.priority,
      creator: item.creator,
      labels: [],
      startDate: null,
      dueDate: null,
      archived: false,
      description: textPage(item.description, 0),
      files: detail.files ?? [],
      filesTotal: item.files.length,
      commentsTotal: item.comments.length,
      relationsTotal: 0,
    };
    if (query.section === "description") return { readAt, item: summaryItem, description: textPage(item.description, offset) };
    if (query.section === "comments") {
      const items = [...item.comments].reverse().slice(offset, offset + 20);
      return { readAt, item: summaryItem, comments: { items, nextOffset: offset + items.length < item.comments.length ? offset + items.length : null } };
    }
    if (query.section === "comment") {
      const comment = item.comments.find((entry) => entry.id === query.commentId);
      if (!comment) throw new HostError("not_found", "猩球原单中找不到这条评论。");
      return { readAt, item: summaryItem, comment: { ...comment, ...textPage(comment.text, offset) } };
    }
    return {
      readAt,
      item: summaryItem,
      comments: { items: [...item.comments].reverse().slice(0, 10), nextOffset: item.comments.length > 10 ? 10 : null },
    };
  }

  reference(taskId: string): GorillaBoardReference | null {
    // Old imports still point to their original cards. New Bot jobs are linked via local_team_board_links.
    return (this.store.db.prepare(`SELECT project_id AS projectId, project_name AS projectName, item_id AS itemId, item_key AS key, title FROM local_gorilla_board_links WHERE task_id = ?
      UNION ALL SELECT project_id, project_name, item_id, item_key, title FROM gorilla_board_dispatches WHERE task_id = ?`).get(taskId, taskId) as GorillaBoardReference | undefined) ?? null;
  }

  private async listProjects(key: string): Promise<GorillaBoardProject[]> {
    try {
      return await this.agentRequest(key, "projects", projectListSchema);
    } catch (error) {
      if (!(error instanceof HostError && error.code === "not_found")) throw error;
    }
    const endpoint = `${gorillaOrigin()}/ai/api/board/mcp`;
    const client = new Client({ name: "AMO Studio", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: "error" } });
    try {
      await client.connect(transport, { timeout: TIMEOUT });
      const result = await client.callTool({ name: "list_projects", arguments: {} }, undefined, { timeout: TIMEOUT });
      if (result.isError) throw new HostError("bad_request", "猩球办公拒绝读取项目，请检查机器人权限。");
      if (result.structuredContent !== undefined) return projectListSchema.parse(result.structuredContent);
      const content = Array.isArray(result.content) ? result.content.find((part) => part.type === "text") : undefined;
      return projectListSchema.parse(content ? JSON.parse(content.text) : undefined);
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (error instanceof StreamableHTTPError && error.code === 401) throw new HostError("bad_request", "猩球办公钥匙无效或已收回，请更新钥匙。");
      if (error instanceof z.ZodError || error instanceof SyntaxError) throw new HostError("runtime_error", "猩球办公返回了无法识别的项目数据。");
      throw new HostError("runtime_error", "无法连接猩球办公，请检查网络后刷新。");
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}
