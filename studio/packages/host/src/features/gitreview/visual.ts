import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { REGION_ROLES, REGION_CHECKS, regionCollision, type RegionNote, type ReviewBoard, type ReviewBoardState, type ReviewImage } from "@amo-studio/protocol";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import type { FeatureHost } from "../../core/feature.js";

const PROJECT_KEY = "visual.project:";
const TASK_KEY = "visual.task:";
const conflict = (message: string) => new HostError("conflict", message);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const id = (s: unknown) => boundedText(s, "编号", 160);
function pixel(value: unknown, min = 0) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > 100000) throw conflict("请检查截图尺寸和选区坐标。");
  return value;
}

export type BoardHost = Pick<FeatureHost<"attachments">, "store" | "attachments">
  & Partial<Pick<FeatureHost<"orchestration">, "orchestration">>;

function validate(host: BoardHost, raw: unknown, previous: ReviewBoard) {
  const input = obj(raw);
  if (!Array.isArray(input.images) || !Array.isArray(input.regions) || input.images.length > 60 || input.regions.length > 200) throw conflict("一个审阅最多支持 60 张图和 200 条批注。");
  const images: ReviewImage[] = input.images.map(value => {
    const i = obj(value);
    const asset = host.attachments.get(id(i.id));
    if (!asset.mime.startsWith("image/") || !existsSync(asset.path)) throw conflict("图片已失效，请重新载入。");
    const image = { id: asset.id, width: pixel(i.width, 1), height: pixel(i.height, 1), title: boundedText(i.title, "版本名称", 240),
      ...(i.origin ? { origin: id(i.origin) } : {}), ...(i.viewport ? { viewport: boundedText(i.viewport, "视口", 100) } : {}), ...(i.selected ? { selected: true } : {}) };
    const saved = previous.images.find(v => v.id === asset.id);
    if (saved && JSON.stringify(saved) !== JSON.stringify(image)) throw conflict("旧版图片信息不能覆盖，请另加新版。");
    return image;
  });
  const ids = new Set(images.map(i => i.id));
  if (ids.size !== images.length || previous.images.some(i => !ids.has(i.id))) throw conflict("已保存的画面请保留以便复验。");
  const base = images.length ? id(input.base) : "", candidate = images.length ? id(input.candidate) : "";
  if (images.length && (!ids.has(base) || !ids.has(candidate))) throw conflict("基准或候选图片不存在。");
  const regions: RegionNote[] = input.regions.map(value => {
    const r = obj(value), image = images.find(i => i.id === r.image);
    if (!image || (r.role !== "adopt" && r.role !== "refer" && r.role !== "keep")) throw conflict("请核对区域的来源与用途。");
    const x = pixel(r.x), y = pixel(r.y), width = pixel(r.width, 1), height = pixel(r.height, 1);
    if (x + width > image.width || y + height > image.height) throw conflict("选区超出了原图。");
    const checks: RegionNote["checks"] = {};
    for (const [key, state] of Object.entries(obj(r.checks))) {
      const next = images.find(i => i.id === key);
      if (!next || next.id === image.id || (state !== "done" && state !== "different" && state !== "unclear")) throw conflict("复验目标或状态无效。");
      if (state === "done" && (next.width !== image.width || next.height !== image.height)) throw conflict("尺寸不同，无法标为已处理。");
      checks[key] = state;
    }
    return { id: id(r.id), image: image.id, role: r.role, x, y, width, height, note: boundedText(r.note, "批注", 800), expected: boundedText(r.expected, "期待结果", 800), checks };
  });
  if (new Set(regions.map(r => r.id)).size !== regions.length) throw conflict("批注编号重复。");
  for (const [index, old] of previous.regions.entries()) {
    const next = regions[index];
    if (!next || JSON.stringify({ ...next, checks: {} }) !== JSON.stringify({ ...old, checks: {} })) throw conflict("旧批注需要保留，请新增批注或更新复验状态。");
  }
  if (regions.slice(previous.regions.length).some(r => r.role === "keep" && r.image !== base)) throw conflict("保持区域必须来自基准图。");
  return { images, regions, base, candidate };
}

export function visualBoard(host: BoardHost, workspaceId: string, raw: Record<string, unknown>): ReviewBoardState {
  const workspace = host.store.getWorkspace(workspaceId);
  if (raw.taskId && !host.orchestration) throw conflict("独立 Reviewer 只支持项目本地批注。");
  const task = raw.taskId ? host.store.getTask(id(raw.taskId)) : undefined;
  if (!workspace || workspace.archivedAt || raw.taskId && (!task || task.workspaceId !== workspaceId || task.archivedAt || task.remote || task.botId ||
      task.topicId && host.store.getTopic(task.topicId)?.archivedAt)) throw conflict("项目或来源任务已不可用。");
  const key = task ? TASK_KEY + task.id : PROJECT_KEY + workspaceId;
  const data = host.store.getKv(key)?.value ?? JSON.stringify({ workspaceId, board: { images: [], regions: [], base: "", candidate: "" } });
  const stored = JSON.parse(data) as { workspaceId: string; board: ReviewBoard };
  if (stored.workspaceId !== workspaceId) throw conflict("任务已移动，不能沿用其他项目的批注。");
  let revision = hash(data), board = stored.board;
  if (raw.board !== undefined) {
    if (raw.revision !== revision) throw conflict("另一个窗口已修改选稿，请重新打开后核对。");
    board = validate(host, raw.board, board);
    const body = JSON.stringify({ workspaceId, board });
    host.store.setKv(key, body);
    revision = hash(body);
  }
  const latest = task && host.orchestration?.results(task.id).at(-1);
  const pending = task && latest?.state === "submitted" && host.orchestration?.visualReviewTarget(task) ? latest.id : undefined;
  return { title: task?.title ?? workspace.name, board, revision, pending };
}

export function visualReturn(host: FeatureHost<"attachments" | "orchestration" | "sessions">, workspaceId: string, raw: Record<string, unknown>) {
  const taskId = id(raw.taskId);
  const { board, revision, pending } = visualBoard(host, workspaceId, { taskId });
  if (!pending || pending !== raw.resultId || raw.revision !== revision) throw conflict("交付版本或批注已变化，请重新核对。");
  const ids = Array.isArray(raw.regionIds) ? raw.regionIds.map(id) : [];
  const chosen = board.regions.filter(r => ids.includes(r.id));
  if (!chosen.length || chosen.length !== ids.length) throw conflict("请选定要退回的问题。");
  if (chosen.some(a => chosen.some(b => regionCollision(a, b, board.images)))) throw conflict("所选区域存在重叠要求，请明确取舍后再退回。");
  const target = board.images.find(i => i.id === board.candidate)!;
  const images = [...new Set([...chosen.map(r => r.image), target.id])];
  if (images.length > 10) throw conflict("退回时最多附 10 张图片，请减少所选版本。");
  if (host.sessions.images(images).some(i => !existsSync(i.path))) throw conflict("选中的图片已失效，请重新核对。");
  const label = (image: ReviewImage) => "图 " + (images.indexOf(image.id) + 1) + " · " + image.title + " · " + (image.origin ?? image.id) + " · " + image.width + "×" + image.height;
  const lines = chosen.map(r => {
    const index = board.regions.indexOf(r);
    const image = board.images.find(i => i.id === r.image)!;
    const state = r.checks[target.id];
    if (state === "done") throw conflict("已经处理的项目不能直接退回。");
    return [String(index + 1) + ". " + REGION_ROLES[r.role] + " · " + label(image), "原图左上角起算 (x=" + r.x + ", y=" + r.y + ")，宽 " + r.width + "，高 " + r.height + " 像素",
      state && "复验：" + REGION_CHECKS[state], "批注：" + r.note, "期待：" + r.expected].filter(Boolean).join("\n");
  });
  const text = ["【区域退回】交付 " + pending, "当前对照图：" + label(target), ...lines].join("\n\n");
  if (text.length > 20000) throw conflict("所选批注超过两万字，请精简后退回。");
  const targetSession = host.orchestration.visualReviewTarget(host.store.getTask(taskId)!);
  const token = hash(JSON.stringify([revision, targetSession, ids, images, text]));
  if (raw.preview !== undefined) {
    if (raw.preview !== token) throw conflict("退回内容变化，请重新确认。");
    host.orchestration.reviewByUser(taskId, pending, false, text, undefined, { workspaceId, ids: images });
  }
  return { text, images, returned: raw.preview !== undefined, token };
}
