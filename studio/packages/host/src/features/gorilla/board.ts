import { DEFAULT_BOARD_REPLIES, GORILLA_FILE_ID_PATTERN, gorillaCardUrl, type BoardReplySettings, type UnityImageFormat } from "@amo-studio/protocol";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { GORILLA_BOARD_ORIGIN, GORILLA_ITEM_ID_PATTERN, GORILLA_PROJECT_ID_PATTERN, MAX_ATTACHMENT_BYTES, type GorillaBoardProject, type GorillaBoardReference, type GorillaRobotStatus, type PlaneBotOriginalArchiveReason, type PlaneContextQuery, type PlaneItemContext, type PlaneWorkItemDetail } from "@amo-studio/protocol";
import { GORILLA_BOARD_CREDENTIAL, PlatformFeature } from "../../platform-host.js";
import { HostError, textPage, textPreview } from "../../core/shared.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { platformRequest } from "../../plugins/platform.js";
import { MAX_VISUAL_BYTES, pictureBlob, screenshotBytes, screenshotName, type DeliveryScreenshots } from "./delivery-images.js";

export { GORILLA_BOARD_CREDENTIAL };
const PLUGIN_ID = "gorilla";
const ROBOT_CACHE_KEY = "team-board:gorilla-robot";
const TIMEOUT = 12_000;
export const GORILLA_SUMMARY_LIMIT = 40_100;
export type ReportReceipt = { name: string; hash: string; size: number; embedded?: { runId: string; format: UnityImageFormat; count: number } };
export type GorillaDelivery = {
  resultId: string;
  summary: string;
  report?: { identity: ReportReceipt; upload?: { body: Blob; beforeSend: () => void } };
  image?: { runId: string; format: UnityImageFormat; size?: number; media: () => { path: string; size: number }; screenshots?: DeliveryScreenshots;
    sha256?: string; started?: boolean; beforeSend?: () => void };
  reconcile: boolean;
  beforeSubmit: () => void;
};
type CardSubmission = GorillaDelivery & { itemId: string; projectId: string; robotId: string; check: () => void };

// Only project display fields cross IPC. The plugin checks the list and its rows as a whole.
function projectInput(raw: unknown) {
  const rows = (value: unknown[]) => value.map((row) => {
    if (!row || typeof row !== "object") return null;
    return {
      id: "id" in row && typeof row.id === "string" ? row.id : null,
      name: "name" in row && typeof row.name === "string" ? row.name : null,
    };
  });
  if (Array.isArray(raw)) return rows(raw);
  if (raw && typeof raw === "object" && "projects" in raw && Array.isArray(raw.projects)) return { projects: rows(raw.projects) };
  return null;
}
const robotSchema = z.object({ robot: z.object({ id: z.string(), name: z.string() }) });
const cachedRobotSchema = z.object({ credentialId: z.string(), id: z.string(), name: z.string() });
const personSchema = z.object({ id: z.string(), name: z.string(), kind: z.string().optional() });
const dateSchema = z.union([z.string(), z.number()]).nullish().catch(undefined);
const fileSchema = z.object({
  id: z.string().regex(GORILLA_FILE_ID_PATTERN), name: z.string(), mime: z.string(), size: z.number().int().nonnegative(),
  uploader: personSchema.optional().catch(undefined), createdAt: dateSchema,
});
const commentSchema = z.object({
  id: z.string().optional(),
  text: z.string().optional(),
  content: z.string().optional(),
  author: z.union([z.string(), z.object({ id: z.string().optional(), kind: z.string().optional(), name: z.string().optional() })]).optional(),
  createdAt: z.union([z.number(), z.string()]).optional(),
  at: z.number().optional(),
  files: z.array(fileSchema).nullish(),
});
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
    priority: z.string().optional().catch(undefined), labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).optional().catch(undefined),
    startDate: dateSchema, dueDate: dateSchema, createdAt: dateSchema, updatedAt: dateSchema,
    archived: z.boolean().optional().catch(undefined), columnId: z.string().optional().catch(undefined),
    sprint: z.string().nullish().catch(undefined), subtasks: z.array(z.object({ title: z.string(), done: z.boolean() })).optional().catch(undefined),
    progress: z.object({ text: z.string(), at: dateSchema }).nullish().catch(undefined),
    links: z.array(z.object({ url: z.string(), kind: z.string().optional(), title: z.string().optional() })).optional().catch(undefined),
  }),
  project: z.object({ id: z.string().regex(GORILLA_PROJECT_ID_PATTERN), name: z.string() }),
  comments: z.array(commentSchema).optional(),
  files: z.array(fileSchema).optional(),
  history: z.unknown().optional(), changes: z.unknown().optional(), members: z.unknown().optional(),
});
const taskListSchema = z.object({
  tasks: z.array(z.object({ id: z.string().regex(GORILLA_ITEM_ID_PATTERN), role: z.string().optional() })),
});

export type GorillaCardDetail = z.infer<typeof cardResponseSchema>;
/** A saved claim can outlive the assignee or the board column. Only a fresh claim may move a card. */
export function assertActiveGorillaCard(card: GorillaCardDetail["card"], robotId: string, queued = false) {
  const prefix = queued ? "排队期间" : "";
  if (card.archived) throw new HostError("conflict", prefix + "猩球原单已归档，请检查原单。");
  if (card.assignee?.kind !== "robot" || card.assignee.id !== robotId)
    throw new HostError("conflict", prefix + "猩球原单的负责人已变化，请检查原单。");
  if (card.role !== "doing") throw new HostError("conflict", prefix + "猩球原单不在「进行中」，请检查原单状态。");
}
export type BoardTarget = { projectId: string; itemId: string; robotId: string };
export type BoardPost = { text: string; mentions?: string[] } | { media: () => Promise<{ name: string; body: Blob }> };

// Keep task data, never the surrounding web session, download URLs or authentication fields.
const taskFields = new Set(("id key kind type name title text content value status role priority projectId columnId columnName column columns number description " +
  "assignee assignees creator createdBy requester reviewer review note reason result summary actor author user userId memberId member roleId " +
  "createdAt updatedAt editedAt at time startDate dueDate deadline completedAt archived archivedAt order position rank sort revision version " +
  "labels tags color colorId relations parentId cardId commentId comments files size mime uploader mentions replyTo replyToId replyToCommentId " +
  "history changes activities events logs action field from to before after oldValue newValue detail data message members project card " +
  "checklist items checked done progress subtasks sprint links url label").split(" "));

function detailText(value: unknown): string {
  return JSON.stringify(value, function (key, field) {
    if (this === value && !["card", "project", "members", "files", "comments", "history", "changes", "activities", "logs", "events"].includes(key)) return undefined;
    if (key && !Array.isArray(this) && !taskFields.has(key)) return undefined;
    if (key === "url" && (this.mime || typeof field !== "string" || !/^https?:\/\//i.test(field) || /[?&](token|sig|signature|key|auth)=/i.test(field))) return undefined;
    return field;
  });
}


function credentialId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function gorillaOrigin(): string {
  const testOrigin = process.env.AMO_STUDIO_TEST === "1" ? URL.parse(process.env.AMO_STUDIO_TEST_GORILLA_ORIGIN ?? "") : null;
  return testOrigin?.hostname === "127.0.0.1" && testOrigin.protocol === "http:" ? testOrigin.origin : GORILLA_BOARD_ORIGIN;
}


/**
 * The card's reviewer: the person who raised it. Gorilla sends `submit` to them for review, so the Bot's questions go to
 * them too (2026-12-09, the user: 只 @ 验收人; the assignee is the Bot itself). createdBy counts only when it is a person.
 */
export function gorillaReviewer(detail: GorillaCardDetail, recipient?: BoardReplySettings["recipient"]): { id: string; name: string } | null {
  const { requester, createdBy } = detail.card;
  // Intake still falls back to the creator for its requester filter. Explicit question audiences never broaden.
  if (recipient === "all") return null;
  if (recipient !== "creator" && requester?.id) return { id: requester.id, name: requester.name };
  if (recipient === "reviewer") return null;
  if (createdBy?.id && createdBy.kind === "person") return { id: createdBy.id, name: createdBy.name };
  return null;
}

/** After the reviewer's first reply, how long to wait for the rest of it (2026-12-09, the user chose this: 分几条回复也要收全). */
export const GORILLA_REPLY_MERGE_MS = DEFAULT_BOARD_REPLIES.mergeSeconds * 1000;
/** How long to look for a comment after each send attempt before trying again or asking for a manual answer (2026-12-09). */
export const GORILLA_UNSURE_REPOST_MS = 5 * 60_000;

export function gorillaQuestionConfirming(sentAt: string | undefined, now = Date.now()): boolean {
  return sentAt !== undefined && now - Date.parse(sentAt) < GORILLA_UNSURE_REPOST_MS;
}
const MAX_ANSWER_CHARS = 2000;
const TRUNCATED_NOTE = "\n\n（回复较长，后面的内容见原单评论。）";

const questionMarker = (questionId: string) => `（提问编号：${questionId}）`;

/** The robot's comment for a question: @ the reviewer and carry the decision id, which is how its reply is found again. */
export function gorillaQuestionComment(text: string, reviewerName: string | undefined, questionId: string): string {
  if (reviewerName === undefined) return `${text}\n\n请直接在本单评论回复，任何人的回复都可以让机器人继续。\n${questionMarker(questionId)}`;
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
 * question take an older one's answer) and the replies from the audience recorded when the question was sent. Everything they
 * wrote after the question and before the robot's next comment is the answer, taken once GORILLA_REPLY_MERGE_MS has passed
 * since their first reply, so a reply split over a few comments arrives whole. "After" is the card's own comment order, not
 * the times: an old comment without a time would otherwise sort as now and pass for a reply (2026-12-09 review). Gorilla's
 * docs do not promise that order (oldest first, as read on 12-09), so the times must agree with it: a reply is taken only
 * when it and the question have times and it is later. Anything else is outOfOrder and the person answers in Studio
 * (2026-12-09, the user chose this; Gorilla gives every comment a time, so it should not come up).
 */
export function gorillaQuestionReply(detail: GorillaCardDetail, robotId: string, questionId: string, reviewerId: string | undefined, now = Date.now(), mergeMs = GORILLA_REPLY_MERGE_MS, allowAllReplies = false): { posted: boolean; reply: { commentId: string; answer: string } | null; outOfOrder?: true } {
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
    const author = entry.author;
    if (!author || typeof author === "string" || !author.id || !commentBody(entry)) continue;
    if (allowAllReplies ? author.kind === "person" : author.id === reviewerId) replies.push(entry);
  }
  const first = replies[0];
  if (!first) return { posted: true, reply: null };
  const askedAt = postedAt(comments[asked]!);
  if (askedAt === undefined || replies.some((entry) => !((postedAt(entry) ?? -Infinity) > askedAt))) return { posted: true, reply: null, outOfOrder: true };
  if (now - postedAt(first)! < mergeMs) return { posted: true, reply: null };
  const whole = replies.map((entry) => allowAllReplies && typeof entry.author === "object"
    ? `${entry.author.name || entry.author.id}：${commentBody(entry)}` : commentBody(entry)).join("\n\n");
  const answer = whole.length > MAX_ANSWER_CHARS ? whole.slice(0, MAX_ANSWER_CHARS - TRUNCATED_NOTE.length) + TRUNCATED_NOTE : whole;
  return { posted: true, reply: { commentId: first.id || `gorilla-reply:${questionId}`, answer } };
}

export class GorillaTeamBoard extends PlatformFeature {
  private requirePlugin(): void {
    if (!pluginEnabled(this.store, PLUGIN_ID)) throw new HostError("read_only", "猩球办公看板插件未启用。");
  }

  async parseDesktopCard(data: Buffer, projectId: string, itemId: string, current: () => boolean) {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const check = () => {
        if (!current()) throw new HostError("conflict", "猩球原单关联已变化，请重试。");
      };
      check();
      let raw;
      try { raw = JSON.parse(data.toString("utf8")); }
      catch { throw new HostError("runtime_error", "猩球原单响应无效，请检查团队任务登录状态。"); }
      const parsed = cardResponseSchema.safeParse({
        ...raw, project: { id: projectId, name: "", ...raw?.project },
        comments: raw?.comments ?? (Array.isArray(raw?.card?.comments) ? raw.card.comments : undefined),
        files: raw?.files ?? (Array.isArray(raw?.card?.files) ? raw.card.files : undefined),
      });
      if (!parsed.success) throw new HostError("runtime_error", "无法识别猩球原单的资料格式，请在团队任务中查看原单。");
      const detail = parsed.data;
      if (detail.card.id !== itemId || detail.card.projectId !== projectId || detail.project.id !== projectId) {
        throw new HostError("not_found", "猩球项目里找不到这张原单。");
      }
      const files = [...(detail.files ?? []), ...(detail.comments ?? []).flatMap((comment) => comment.files ?? [])];
      const indices = await callPlugin(this.store, PLUGIN_ID, "gorilla.desktopFiles", () => {
        check();
        return { fileIds: files.map((file) => file.id) };
      });
      check();
      const selected = indices.flatMap((index) => files[index] ?? []);
      if (selected.length !== indices.length || new Set(selected.map((file) => file.id)).size !== indices.length) {
        throw new HostError("runtime_error", "猩球原单附件索引无效。");
      }
      detail.files = selected;
      return { detail, raw };
    });
  }

  async workItemDetail(data: GorillaCardDetail, current?: () => void): Promise<PlaneWorkItemDetail> {
    const { card, project } = data;
    const comments = data.comments ?? [];
    const display = await callPlugin(this.store, PLUGIN_ID, "gorilla.workItem", () => {
      current?.();
      return {
        description: card.description,
        reviewNote: card.review?.note,
        creator: typeof card.creator === "object" ? card.creator?.name : card.creator,
        comments: comments.map((entry) => ({
          id: entry.id, author: typeof entry.author === "object" ? entry.author.name : entry.author,
          text: entry.text ?? entry.content, at: entry.at, createdAt: entry.createdAt,
        })),
        readAt: Date.now(),
      };
    });
    current?.();
    if (display.comments.length !== comments.length) throw new HostError("runtime_error", "猩球原单评论索引无效。");
    return {
      id: card.id, number: card.key, title: card.title, stateId: card.role,
      priority: "none", assigneeIds: card.assignee ? [card.assignee.id] : [], labelIds: [],
      startDate: null, dueDate: null, revision: 1, archived: !!card.archived,
      description: display.description, creator: display.creator, url: gorillaCardUrl(project.id, card.id),
      canDelete: false, files: data.files ?? [],
      comments: display.comments.map((entry, index) => ({ ...entry, files: comments[index]!.files ?? [], canEdit: false, canDelete: false })),
    };
  }

  private key(): string | null {
    return this.options.credentials?.read(GORILLA_BOARD_CREDENTIAL) ?? null;
  }

  private cacheRobot(key: string, robot: { id: string; name: string }): void {
    this.store.setKv(ROBOT_CACHE_KEY, JSON.stringify({ credentialId: credentialId(key), id: robot.id, name: robot.name }));
  }

  cachedIdentity(): { id: string; name: string } | null {
    if (!pluginEnabled(this.store, PLUGIN_ID)) return null;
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
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) return null;
      const cached = this.cachedIdentity();
      if (cached) return cached;
      try {
        const { robot } = await this.agentRequest(key, "me", robotSchema);
        this.requirePlugin();
        if (this.key() !== key) return null;
        this.cacheRobot(key, robot);
        return robot;
      } catch {
        return null;
      }
    });
  }

  private async agentFetch(key: string, path: string, accept: string, method: "GET" | "POST" = "GET", body?: Record<string, unknown> | Blob): Promise<Response> {
    const attachment = body instanceof Blob;
    try {
      const response = await platformRequest({
        base: `${gorillaOrigin()}/ai/api/board/agent/`, relativePath: path, timeoutMs: attachment ? 300_000 : TIMEOUT,
        authorize: () => this.requirePlugin(),
        prepare: () => ({
          method,
          headers: {
            authorization: `Bearer ${key}`,
            accept,
            ...(method === "POST" ? { "content-type": attachment ? body.type : "application/json" } : {}),
          },
          ...(method === "POST" ? { body: attachment ? body : JSON.stringify(body ?? {}) } : {}),
        }),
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
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) return { robot: null, projects: [], error: "" };
      try {
        const [{ robot }, projects] = await Promise.all([
          this.agentRequest(key, "me", robotSchema),
          this.listProjects(key),
        ]);
        this.requirePlugin();
        if (key !== this.key()) throw new HostError("conflict", "猩球办公钥匙已更换，请重新读取。");
        this.cacheRobot(key, robot);
        return { robot, projects, error: "" };
      } catch (error) {
        return { robot: null, projects: [], error: error instanceof HostError ? error.message : "无法读取猩球办公机器人身份。" };
      }
    });
  }

  async connect(input: unknown): Promise<GorillaRobotStatus> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = typeof input === "string" ? input.trim() : "";
      if (!/^gbk_[A-Za-z0-9_-]{24,250}$/.test(key)) throw new HostError("bad_request", "请输入猩球办公发放的机器人钥匙。");
      const credentials = this.options.credentials;
      if (!credentials || !("write" in credentials)) throw new HostError("runtime_error", "无法使用本机凭据管理器保存钥匙。");
      const previous = this.key();
      const [{ robot }, projects] = await Promise.all([
        this.agentRequest(key, "me", robotSchema),
        this.listProjects(key),
      ]);
      this.requirePlugin();
      if (this.key() !== previous) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
      try { credentials.write(GORILLA_BOARD_CREDENTIAL, key); }
      catch { throw new HostError("runtime_error", "无法使用本机凭据管理器保存钥匙。"); }
      this.cacheRobot(key, robot);
      return { robot, projects, error: "" };
    });
  }

  async projects(): Promise<{ projects: GorillaBoardProject[] }> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先连接猩球办公机器人。");
      const projects = await this.listProjects(key);
      this.requirePlugin();
      if (this.key() !== key) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
      return { projects };
    });
  }

  private async lookupCard(ticket: string, expected?: BoardTarget) {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const [{ robot }, detail] = await Promise.all([
        this.agentRequest(key, "me", robotSchema),
        this.agentRequest(key, `tasks/${encodeURIComponent(ticket)}`, cardResponseSchema),
      ]);
      this.requirePlugin();
      if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
      this.cacheRobot(key, robot);
      if (expected && robot.id !== expected.robotId) throw new HostError("conflict", "猩球办公机器人钥匙已变更，请使用发起接单时的机器人。");
      const { card, project } = detail;
      if ((ticket.startsWith("#") ? card.key : card.id) !== ticket || card.projectId !== project.id ||
        expected && (card.id !== expected.itemId || project.id !== expected.projectId)) {
        throw new HostError("not_found", "猩球项目里找不到这张工单。");
      }
      return { robot, detail };
    });
  }

  readCardForRobot(itemId: string, projectId: string, robotId: string) {
    return this.lookupCard(itemId, { itemId, projectId, robotId });
  }

  async inspectTicket(ticket: string, query: PlaneContextQuery, check: (target: BoardTarget) => void) {
    const key = this.key();
    const { robot, detail } = await this.lookupCard(ticket);
    const target = { projectId: detail.project.id, itemId: detail.card.id, robotId: robot.id };
    const current = () => { check(target); return this.key() === key; };
    const page = await this.presentCard(detail, query, detail, current);
    return { ...page, target, robot, assignedToRobot: detail.card.assignee?.id === robot.id };
  }

  async postToTicket(target: BoardTarget, post: BoardPost, check: () => void) {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const { itemId, projectId, robotId } = target;
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      check();
      if (detail.card.archived) throw new HostError("read_only", "这张工单已归档。");
      if ("media" in post && detail.card.assignee?.id !== robotId) throw new HostError("read_only", "只能给直接派给当前机器人的工单上传附件。");
      const file = "media" in post ? await post.media() : undefined;
      const path = `tasks/${encodeURIComponent(itemId)}/` + (file ? `files?name=${encodeURIComponent(file.name)}` : "comments");
      // 评论与任务附件是两个独立写入。请求发出后即使回执丢失也不能自动重发。
      check();
      this.requirePlugin();
      if (key !== this.key()) throw new HostError("conflict", "机器人钥匙已更换，请重新核对工单。");
      try {
        const response = await this.agentFetch(key, path, "application/json", "POST", file?.body ?? post);
        const reply = await response.json().catch(() => null);
        const id = z.object({ id: z.string() }).safeParse(reply);
        return { target, number: detail.card.key, url: gorillaCardUrl(projectId, itemId), status: response.status,
          ...(file ? { type: "attachment", name: file.name, size: file.body.size, mime: file.body.type } : { type: "comment" }),
          ...(id.success ? { id: id.data.id } : {}) };
      } catch (error) {
        if (error instanceof HostError && error.code !== "runtime_error") throw error;
        throw new HostError("runtime_error", "猩球工单写入结果未确认，请用 team_task_get 核对评论或附件，不要重复发送。");
      }
    });
  }

  async readCardAttachment(itemId: string, projectId: string, robotId: string, fileId: string) {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
      // The download API also accepts files from other readable cards. Only use IDs on this linked card.
      const file = detail.files?.find((entry) => entry.id === fileId);
      if (!file) throw new HostError("not_found", "当前猩球原单中找不到这个附件。");
      if (file.size > MAX_ATTACHMENT_BYTES) throw new HostError("bad_request", "猩球原单附件超过 20 MB，无法下载到会话。");
      const chunks: Uint8Array[] = [];
      await this.streamAttachment(key, file, chunk => chunks.push(chunk));
      return { file, data: Buffer.concat(chunks, file.size) };
    });
  }

  // Callers bind the file to this card and enforce their own limit before reading.
  private async streamAttachment(key: string, file: { id: string; size: number }, consume: (chunk: Uint8Array) => void) {
    const response = await this.agentFetch(key, `files/${encodeURIComponent(file.id)}`, "application/octet-stream");
    const reader = response.body?.getReader();
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > file.size) throw new HostError("runtime_error", "猩球原单附件大小与原单记录不一致，请重试。");
          consume(value);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        if (error instanceof HostError) throw error;
        throw new HostError("runtime_error", "下载猩球原单附件时连接中断，请重试。");
      } finally {
        reader.releaseLock();
      }
    }
    this.requirePlugin();
    if (size !== file.size) throw new HostError("runtime_error", "猩球原单附件大小与原单记录不一致，请重试。");
    if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
  }

  async startCardForRobot(itemId: string, projectId: string, robotId: string): Promise<PlaneWorkItemDetail> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      if (detail.card.archived) throw new HostError("conflict", "猩球原单已归档，请检查原单。");
      const assigned = detail.card.assignee?.kind === "robot" && detail.card.assignee.id === robotId;
      if (!assigned) throw new HostError("conflict", "猩球原单的负责人还没有设为当前机器人。");
      const checkKey = () => {
        this.requirePlugin();
        if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
      };
      checkKey();
      let current = detail;
      if (detail.card.role === "todo") {
        let claimError: unknown;
        try { await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/claim`, z.unknown(), "POST"); }
        catch (error) { claimError = error; }
        checkKey();
        current = (await this.readCardForRobot(itemId, projectId, robotId)).detail;
        if (current.card.role !== "doing" && claimError) throw claimError;
      }
      assertActiveGorillaCard(current.card, robotId);
      return this.workItemDetail(current, checkKey);
    });
  }

  async submitCardForRobot({ itemId, projectId, robotId, resultId, summary, reconcile, image, report, check, beforeSubmit }: CardSubmission): Promise<string> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const checkCurrent = () => {
        check();
        this.requirePlugin();
        if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请切回接单时的机器人后重试。");
      };
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      checkCurrent();
      const reviewed = detail.card.role === "review" || detail.card.role === "done";
      if (reviewed && !reconcile) throw new HostError("conflict", "原单已在待验收或完成列，AMO 尚未提交本版交付，请核对原单。");
      const assertOrder = (card: GorillaCardDetail["card"]) => {
        if (card.archived || (reviewed ? card.role !== "review" && card.role !== "done" :
            card.role !== "doing" || card.assignee?.kind !== "robot" || card.assignee.id !== robotId))
          throw new HostError("conflict", "原单状态或负责人已变化，已停止交付报告上传。");
      };
      const refresh = async () => {
        const current = (await this.readCardForRobot(itemId, projectId, robotId)).detail;
        checkCurrent();
        assertOrder(current.card);
        return current;
      };
      let current = detail;
      const verifiedFiles: z.infer<typeof fileSchema>[] = [];
      const embedded = report?.identity.embedded;
      if (embedded && (!image || embedded.runId !== image.runId || embedded.format !== image.format ||
          embedded.count !== (image.screenshots?.entries.length ?? 1)))
        throw new HostError("conflict", "交付报告内嵌图片与本版验收记录不一致。");
      if (report) {
        const { name, size, hash } = report.identity;
        assertOrder(detail.card);
        let matches = detail.files?.filter(file => file.name === name) ?? [];
        if (!matches.length && !reviewed && report.upload) {
          const { body, beforeSend } = report.upload;
          if (body.type !== "text/html" || !size || size > MAX_ATTACHMENT_BYTES || size !== body.size)
            throw new HostError("conflict", "交付报告无效或超过 20 MB。");
          checkCurrent();
          // Persist the identity before POST. Recovery can read back the same attachment, never post it twice.
          beforeSend();
          const response = await this.agentFetch(key, `tasks/${encodeURIComponent(itemId)}/files?name=${encodeURIComponent(name)}`, "application/json", "POST", body);
          await response.body?.cancel();
          checkCurrent();
          const latest = await refresh();
          matches = latest.files?.filter(file => file.name === name) ?? [];
        }
        if (!matches.length) throw new HostError("runtime_error", "暂未查到本版 HTML 报告，请核对原单附件。重试只核对，不重复上传。");
        const attached = matches[0]!;
        if (matches.length !== 1 || attached.size !== size || attached.mime !== "text/html" ||
            attached.uploader && (attached.uploader.id !== robotId || attached.uploader.kind && attached.uploader.kind !== "robot"))
          throw new HostError("conflict", "原单 HTML 报告记录不一致，请核对附件。");
        const { data } = await this.readCardAttachment(itemId, projectId, robotId, attached.id);
        checkCurrent();
        if (createHash("sha256").update(data).digest("hex") !== hash) throw new HostError("conflict", "原单 HTML 报告内容与本版不一致，已停止送审。");
        verifiedFiles.push(attached);
        summary = "完整交付报告见附件 " + name + "\n\n" + summary;
      }
      // Older receipts have no placement information and must finish their original attachment sequence.
      if (embedded) {
        summary = (embedded.format === "gif" ? "验收动图" : "本版验收截图共 " + embedded.count + " 张") + "，已内嵌在交付报告中。\n" + summary;
      } else if (image) {
        const group = image.screenshots;
        if (image.format !== "png" && image.format !== "gif") throw new HostError("bad_request", "验收图片仅支持 PNG 或 GIF。");
        if (group && (image.format !== "png" || group.entries.length < 2 || group.entries.length > 32))
          throw new HostError("conflict", "本版验收截图清单无效。");
        assertOrder(current.card);
        let total = 0;
        const count = group?.entries.length ?? 1;
        for (let index = 0; index < count; index++) {
          const name = group ? screenshotName(image.runId, index) : "AMO-Unity-" + image.runId + "." + image.format;
          const mime = "image/" + image.format;
          const maximum = group ? 32 * 1024 * 1024 : MAX_VISUAL_BYTES;
          let matches = current.files?.filter(file => file.name === name) ?? [];
          const canUpload = !matches.length && !reviewed && (group ? index >= group.started : !image.started && !reconcile);
          let expected = group ? group.entries[index]!.sha256 : image.sha256;
          let picture: Blob | undefined;
          if (!group) {
            const local = (image.size ?? 0) <= maximum && (canUpload || !expected) ? image.media() : undefined;
            if ((local?.size ?? image.size ?? 0) > maximum) {
              summary = "验收图片超过 100 MB，未上传，请在 AMO 共享 Unity 验收中查看。\n\n" + summary;
              break;
            }
            if (local) {
              const checked = await pictureBlob(local, image.format, expected);
              picture = checked.blob;
              expected = checked.sha256;
            }
          } else if (canUpload) {
            picture = new Blob([await screenshotBytes(group, index, await group.media(index))], { type: mime });
          }
          if (canUpload && picture) {
            checkCurrent();
            // Local verification or a previous remote read may outlive a change of assignee.
            current = await refresh();
            matches = current.files?.filter(file => file.name === name) ?? [];
            if (!matches.length) {
              if (group) group.beforeSend(index + 1);
              else image.beforeSend?.();
              const response = await this.agentFetch(key, `tasks/${encodeURIComponent(itemId)}/files?name=${encodeURIComponent(name)}`, "application/json", "POST", picture);
              await response.body?.cancel();
              checkCurrent();
              current = await refresh();
              matches = current.files?.filter(file => file.name === name) ?? [];
            }
          }
          const attached = matches[0];
          if (!attached) throw new HostError(reviewed ? "conflict" : "runtime_error", "原单缺少本版验收图片 " + name + "，请核对附件。重试只核对此图，不重复上传。");
          if (matches.length !== 1 || !attached.size || attached.size > maximum || (total += attached.size) > 256 * 1024 * 1024 ||
              !group && image.size !== undefined && attached.size !== image.size || attached.mime !== mime ||
              attached.uploader && (attached.uploader.id !== robotId || attached.uploader.kind && attached.uploader.kind !== "robot"))
            throw new HostError("conflict", "原单验收图片记录不一致，请核对附件 " + name + "。");
          const hash = createHash("sha256");
          await this.streamAttachment(key, attached, chunk => hash.update(chunk));
          checkCurrent();
          if (hash.digest("hex") !== expected) throw new HostError("conflict", "原单验收图片内容与本版不一致 " + name + "，已停止送审。");
          verifiedFiles.push(attached);
        }
        if (group) summary = "本版验收截图共 " + count + " 张，见原单附件。\n\n" + summary;
      }
      const local = !reviewed && image?.sha256 && !image.screenshots
        ? await pictureBlob(image.media(), image.format, image.sha256) : undefined;
      checkCurrent();
      if (verifiedFiles.length) {
        current = await refresh();
        for (const verified of verifiedFiles) {
          const matches = current.files?.filter(file => file.name === verified.name) ?? [];
          if (matches.length !== 1 || matches[0]?.id !== verified.id || matches[0].size !== verified.size || matches[0].mime !== verified.mime ||
              matches[0].uploader?.id !== verified.uploader?.id || matches[0].uploader?.kind !== verified.uploader?.kind)
            throw new HostError("conflict", "送审前原单附件已变化，请核对交付报告和验收图片。");
        }
      }
      if (reviewed) return `gorilla-submit:${resultId}`;
      checkCurrent();
      local?.assertCurrent();
      beforeSubmit();
      const reply = await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/submit`, z.unknown(), "POST", { summary: textPreview(summary, GORILLA_SUMMARY_LIMIT) });
      checkCurrent();
      if (reply && typeof reply === "object" && "id" in reply && typeof (reply as { id?: unknown }).id === "string") {
        return (reply as { id: string }).id;
      }
      return `gorilla-submit:${resultId}`;
    });
  }

  /**
   * mentions: Gorilla member ids to notify (from the card's requester or get_task's members). stillWanted is checked after the
   * last read, right before posting, so a question answered or a Host stopping meanwhile posts nothing; onCard is checked on
   * that same read, so a comment a lost receipt hid but that has reached the card since is not posted twice (2026-12-09 review).
   * beforePost persists the attempt only after those checks, so a rejection or a Host restart cannot bypass its retry window.
   * Returns whether it posted.
   */
  async commentCardForRobot(itemId: string, projectId: string, robotId: string, text: string, mentions: readonly string[], stillWanted: () => boolean, onCard: (detail: GorillaCardDetail) => boolean, beforePost: () => void): Promise<boolean> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) throw new HostError("bad_request", "请先在「团队任务设置」连接猩球机器人钥匙。");
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      if (!stillWanted()) throw new HostError("conflict", "提问已回答或主控已更换。");
      if (onCard(detail)) return false;
      this.requirePlugin();
      if (this.key() !== key) throw new HostError("conflict", "猩球办公钥匙已更换，请重试。");
      beforePost();
      await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}/comments`, z.unknown(), "POST", { text, ...(mentions.length ? { mentions } : {}) });
      return true;
    });
  }

  /** Unfinished cards assigned to the robot in one project; Gorilla's robot API lists no others. */
  async robotCards(projectId: string): Promise<{ id: string; role?: string }[]> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      if (!key) return [];
      const { tasks } = await this.agentRequest(key, `tasks?project=${encodeURIComponent(projectId)}`, taskListSchema);
      this.requirePlugin();
      if (this.key() !== key) throw new HostError("conflict", "机器人连接已更换，请刷新后重试。");
      return tasks;
    });
  }

  async readArchiveStates(projectId: string, robotId: string, itemIds: readonly string[]): Promise<Map<string, PlaneBotOriginalArchiveReason>> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      const result = new Map<string, PlaneBotOriginalArchiveReason>();
      if (!key) return result;
      const { robot } = await this.agentRequest(key, "me", robotSchema);
      this.requirePlugin();
      if (this.key() !== key || robot.id !== robotId) return result;
      this.cacheRobot(key, robot);
      const listed = await this.agentRequest(key, `tasks?project=${encodeURIComponent(projectId)}&all=1`, taskListSchema).catch(() => null);
      this.requirePlugin();
      if (this.key() !== key) return result;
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
        this.requirePlugin();
        if (this.key() !== key) return new Map();
        try {
          const detail = await this.agentRequest(key, `tasks/${encodeURIComponent(itemId)}`, cardResponseSchema);
          if (this.key() !== key) return new Map();
          if (detail.card.role === "done") result.set(itemId, "done");
          else if (detail.card.role === "cancelled" || detail.card.role === "canceled") result.set(itemId, "cancelled");
        } catch (error) {
          if (error instanceof HostError && error.code === "not_found") result.set(itemId, "original-missing");
        }
      }
      this.requirePlugin();
      if (this.key() !== key) return new Map();
      return result;
    });
  }

  async cardContext(itemId: string, projectId: string, robotId: string, query: PlaneContextQuery): Promise<Omit<PlaneItemContext, "viewerId">> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const key = this.key();
      const { detail } = await this.readCardForRobot(itemId, projectId, robotId);
      return this.presentCard(detail, query, detail, () => this.key() === key);
    });
  }

  async presentCard(detail: GorillaCardDetail, query: PlaneContextQuery, raw: unknown = detail, current?: () => boolean): Promise<Omit<PlaneItemContext, "viewerId">> {
    return withPluginWork(this.store, PLUGIN_ID, async () => {
      const check = () => {
        this.requirePlugin();
        if (current && !current()) throw new HostError("conflict", "猩球原单关联或机器人钥匙已变化，请重试。");
      };
      check();
      const readAt = Date.now();
      const offset = query.offset ?? 0;
      if (query.section === "details") return { readAt, details: textPage(detailText(raw), offset) };
      const item = await this.workItemDetail(detail, check);
      const summaryItem = {
        id: item.id,
        url: item.url,
        number: item.number,
        title: item.title,
        state: item.stateId,
        assignees: detail.card.assignee ? [detail.card.assignee.name] : [],
        project: detail.project,
        columnId: detail.card.columnId,
        sprint: detail.card.sprint,
        progress: detail.card.progress,
        subtasks: detail.card.subtasks,
        priority: detail.card.priority ?? item.priority,
        creator: detail.card.createdBy?.name ?? item.creator,
        requester: detail.card.requester,
        review: detail.card.review,
        labels: detail.card.labels ?? [],
        startDate: detail.card.startDate ?? null,
        dueDate: detail.card.dueDate ?? null,
        createdAt: detail.card.createdAt,
        updatedAt: detail.card.updatedAt,
        archived: detail.card.archived ?? false,
        description: textPage(item.description, 0),
        files: detail.files ?? [],
        filesTotal: item.files.length,
        commentsTotal: item.comments.length,
        relationsTotal: detail.card.links?.length ?? 0,
        details: "用 section=details 分页读取原单字段、成员和变更记录。",
      };
      if (query.section === "description") return { readAt, item: summaryItem, description: textPage(item.description, offset) };
      if (query.section === "comments") {
        const items = [...item.comments].reverse().slice(offset, offset + 20).map((entry) => ({ ...entry, ...textPage(entry.text) }));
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
        comments: { items: [...item.comments].reverse().slice(0, 10).map((entry) => ({ ...entry, ...textPage(entry.text) })), nextOffset: item.comments.length > 10 ? 10 : null },
      };
    });
  }

  reference(taskId: string): GorillaBoardReference | null {
    this.requirePlugin();
    // Old imports still point to their original cards. New Bot jobs are linked via local_team_board_links.
    return (this.store.db.prepare(`SELECT project_id AS projectId, project_name AS projectName, item_id AS itemId, item_key AS key, title FROM local_gorilla_board_links WHERE task_id = ?
      UNION ALL SELECT project_id, project_name, item_id, item_key, title FROM gorilla_board_dispatches WHERE task_id = ?`).get(taskId, taskId) as GorillaBoardReference | undefined) ?? null;
  }

  private async listProjects(key: string): Promise<GorillaBoardProject[]> {
    try {
      const result = await this.agentRequest(key, "projects", z.unknown());
      const projects = await callPlugin(this.store, PLUGIN_ID, "gorilla.projects", () => projectInput(result));
      if (!projects) throw new HostError("runtime_error", "猩球办公返回了无法识别的数据。");
      return projects;
    } catch (error) {
      if (!(error instanceof HostError && error.code === "not_found")) throw error;
    }
    this.requirePlugin();
    const endpoint = `${gorillaOrigin()}/ai/api/board/mcp`;
    const client = new Client({ name: "AMO Studio", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: "error" } });
    try {
      await client.connect(transport, { timeout: TIMEOUT });
      const result = await client.callTool({ name: "list_projects", arguments: {} }, undefined, { timeout: TIMEOUT });
      if (result.isError) throw new HostError("bad_request", "猩球办公拒绝读取项目，请检查机器人权限。");
      const content = Array.isArray(result.content) ? result.content.find((part) => part.type === "text") : undefined;
      const raw = result.structuredContent !== undefined ? result.structuredContent : content ? JSON.parse(content.text) : undefined;
      const projects = await callPlugin(this.store, PLUGIN_ID, "gorilla.projects", () => projectInput(raw));
      if (!projects) throw new HostError("runtime_error", "猩球办公返回了无法识别的项目数据。");
      return projects;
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
