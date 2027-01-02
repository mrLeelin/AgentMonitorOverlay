import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { MAX_ATTACHMENT_BYTES, acceptsBotMessages, activeWorkSession, type OutcomeGroup, type OutcomePlan, type OutcomePreview, type OutcomeReceipt,
  type OutcomeVersion, type OutcomeView, type Task, type TaskResult, type Workspace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { executionPolicyRevision } from "../../store/execution-policy.js";
import { assignmentFingerprint, validateMaterials } from "./assignment.js";
import { worktreePathKey } from "../checkout/registry.js";
import { deliveryLinks, insideOutcomeRoot, outcomeFileScope, realOutcomeFile } from "./outcome-paths.js";

type Input = Record<string, unknown>;
type Use = { operationId: string; fingerprint: string; taskId: string; status: string };
type RecordVersion = Omit<OutcomeVersion, "references"> & {
  path: string; workspaceId: string; sessionId?: string; holderId?: string; generation?: number;
  worktreeCwd?: string; blob?: string; hash: string; uses: Use[]; draftTaskIds?: string[];
  draftPins?: { id: string; taskId: string }[];
  sentTaskIds?: string[];
};
const OUTCOME_KEY = "outcomes:";
const imageTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const conflict = (message: string) => new HostError("conflict", message);
const id = (value: unknown) => boundedText(value, "记录编号", 200);
const note = (value: unknown, max = 1500) => typeof value === "string" && value.trim() ? boundedText(value, "说明", max) : "";
const stamp = () => new Date().toISOString();
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function fileIn(root: string, value: string, otherRoots: readonly string[] = []) {
  const path = insideOutcomeRoot(root, resolve(root, value));
  const full = path && realOutcomeFile(root, path, otherRoots);
  if (!path || !full) throw conflict("文件不在执行项目内。");
  const ext = extname(path).toLowerCase();
  const kind: OutcomeVersion["kind"] = imageTypes[ext] ? "image" : [".md", ".markdown"].includes(ext) ? "markdown" : "html";
  if (kind === "html" && ![".html", ".htm"].includes(ext)) throw conflict("仅支持图片、Markdown 和 HTML。");
  const stat = statSync(full);
  if (!stat.isFile() || !stat.size || stat.size > (kind === "image" ? MAX_ATTACHMENT_BYTES : 2 * 1024 * 1024)) throw conflict("文件为空或超出快照大小限制。");
  return { path, kind, full, stat, mime: imageTypes[ext], at: stat.mtime.toISOString() };
}

function readOutcomeFile(file: ReturnType<typeof fileIn>) {
  const fd = openSync(file.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    const sameFile = opened.isFile() && opened.dev === file.stat.dev && opened.ino === file.stat.ino &&
      opened.size === file.stat.size && opened.mtimeMs === file.stat.mtimeMs && opened.ctimeMs === file.stat.ctimeMs;
    if (!sameFile || worktreePathKey(realpathSync(file.full)) !== worktreePathKey(file.full)) throw conflict("文件已变化。");
    const data = Buffer.alloc(opened.size);
    const count = readSync(fd, data, 0, data.length, 0);
    const final = fstatSync(fd);
    if (count !== data.length || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs) throw conflict("文件已变化。");
    return data;
  } finally {
    closeSync(fd);
  }
}

function viewOf(value: unknown): OutcomeView {
  const v = obj(value);
  const size = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  return { tab: note(v.tab, 120), width: size(v.width), height: size(v.height), scrollY: size(v.scrollY),
    resources: Array.isArray(v.resources) ? v.resources.slice(0, 30).map(item => note(item, 180)).filter(Boolean) : [] };
}

function describe(v: RecordVersion): OutcomeVersion {
  const { blob, path, workspaceId, sessionId, holderId, generation, hash, uses, worktreeCwd, draftTaskIds, draftPins, sentTaskIds, ...rest } = v;
  return { ...rest, references: [...new Set([...uses.map(u => u.taskId), ...(draftTaskIds ?? []), ...(sentTaskIds ?? []), ...(draftPins ?? []).map(p => p.taskId)])] };
}

/** The task owns its versions. Files and thumbnails are private Studio attachments, never written back into the project. */
export class Outcomes {
  constructor(private host: FeatureHost<"attachments" | "bots" | "data" | "sessions" | "taskPlans">) {}
  private get store() { return this.host.store; }
  private read(taskId: string): RecordVersion[] { return JSON.parse(this.store.getKv(OUTCOME_KEY + taskId)?.value ?? "[]"); }
  private save(taskId: string, rows: RecordVersion[]) {
    this.store.setKv(OUTCOME_KEY + taskId, JSON.stringify(rows));
    this.host.publish({type:"bots.changed"});
  }
  searchable(taskId: string, workspaceId: string, visible: (botId:string) => boolean) {
    return this.read(taskId).filter(v => v.workspaceId === workspaceId && !v.removed && (!v.holderId || visible(v.holderId)))
      .map(v => ({path:v.path,sessionId:v.sessionId,worktreeCwd:v.worktreeCwd,version:describe(v),
        thumbnail: v.thumbnail ?? (v.kind === "image" || v.view ? v.blob : undefined)}));
  }
  private context(taskId: string) {
    const task = this.store.getTask(taskId);
    const project = task && this.store.getWorkspace(task.workspaceId);
    if (!task || task.botId || task.remote || task.archivedAt || !project || project.archivedAt || project.builtin === "common" ||
        task.topicId && this.store.getTopic(task.topicId)?.archivedAt) throw conflict("来源任务或项目不可用。");
    return { task, project };
  }
  private find(taskId: string, versionId: string) {
    const { task, project } = this.context(taskId);
    const rows = this.read(taskId);
    const version = rows.find(v => v.id === versionId && v.workspaceId === project.id && !v.removed);
    if (!version) throw conflict("版本已清理或来源项目已变化。");
    return { task, project, rows, version };
  }
  private bytes(attachment: string) {
    const asset = this.host.attachments.get(attachment);
    if (!existsSync(asset.path)) throw conflict("快照文件缺失，无法继续。");
    return { asset, data: readFileSync(asset.path) };
  }
  private image(attachment: string) {
    const { asset, data } = this.bytes(attachment);
    if (!asset.mime.startsWith("image/")) throw conflict("请重新添加截图。");
    return { asset, data };
  }
  private storeFile(file: ReturnType<typeof fileIn>, bytes: Buffer) {
    return file.mime ? this.host.attachments.save(bytes, { name: basename(file.path), mime: file.mime }).id :
      this.host.attachments.saveFile(bytes, basename(file.path), true).id;
  }

  captureDelivery(task: Task, result: TaskResult) {
    const { project } = this.context(task.id);
    const session = this.store.getSession(result.sessionId);
    if (result.taskId !== task.id || !session || session.taskId !== task.id || session.workspaceId !== project.id || session.runtime === "remote") return;
    const scope = outcomeFileScope(this.host, project);
    const rows = this.read(task.id);
    let added = false;
    // Explicit local file links only. Never crawl directories or fetch remote URLs named by an agent.
    let budget = 24 * 1024 * 1024;
    for (const {path} of deliveryLinks(result).slice(0,24)) {
      try {
        const source = scope.source(task, session, path);
        if (!source) continue;
        const worktreeCwd = source.root === project.path ? undefined : source.root;
        const file = fileIn(source.root, source.path, scope.excludedRoots(source.root));
        if (rows.some(v => v.path === file.path && v.worktreeCwd === worktreeCwd && v.resultId === result.id)) continue;
        const size = file.stat.size;
        if (size > budget) continue;
        budget -= size;
        const data = readOutcomeFile(file);
        rows.unshift({ id: randomUUID(), path: file.path, workspaceId: project.id, worktreeCwd, kind: file.kind, at: result.updatedAt,
          resultId: result.id, sessionId: result.sessionId, holderId: task.holderBot?.id, generation: task.holderGeneration,
          hash: digest(data), blob: this.storeFile(file, data), uses: [] });
        added = true;
      } catch { /* An unavailable evidence link cannot invalidate a submitted result. */ }
    }
    if (added) this.save(task.id, rows);
  }

  list(raw: Input) {
    const taskId = raw.taskId ? id(raw.taskId) : undefined;
    const workspaceId = raw.workspaceId ? id(raw.workspaceId) : undefined;
    const bot = raw.botId ? this.host.bots.bot(id(raw.botId)) : undefined;
    if (!taskId && !workspaceId && !bot) throw conflict("请先选择项目或机器人。");
    const groups: OutcomeGroup[] = [];
    const excludedRoots = new Map<string, string[]>();
    const ids = taskId ? [taskId] : this.store.listKv(OUTCOME_KEY).map(row => row.key.slice(OUTCOME_KEY.length));
    for (const key of ids) {
      const task = this.store.getTask(key);
      if (!task) continue;
      if (task.archivedAt || task.remote || task.botId || workspaceId && task.workspaceId !== workspaceId ||
          bot && task.holderBot?.id !== bot.id && !task.capabilityBots?.some(b => b.id === bot.id)) continue;
      const rows = this.read(task.id).filter(v => v.workspaceId === task.workspaceId);
      if (!rows.length) continue;
      let project: Workspace;
      try {
        project = this.context(task.id).project;
        if (bot) this.host.bots.work.assertProject(bot.id, project.id);
      } catch { continue; }
      if (!excludedRoots.has(project.id)) excludedRoots.set(project.id, outcomeFileScope(this.host, project).excludedRoots(project.path));
      const grouped = new Map<string, RecordVersion[]>();
      for (const row of rows) {
        const key = JSON.stringify([row.worktreeCwd, row.path]);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(row);
      }
      for (const records of grouped.values()) {
        if (raw.resultId && !records.some(v => v.resultId === raw.resultId)) continue;
        const { path, worktreeCwd } = records[0]!;
        let currentAt: string | undefined;
        try { if (!worktreeCwd) currentAt = fileIn(project.path, path, excludedRoots.get(project.id)).at; } catch { /* Renaming the source does not invalidate the saved version. */ }
        const versions = records.map(describe);
        groups.push({ taskId: task.id, title: task.title, workspaceId: project.id, project: project.name, path, currentAt, versions });
      }
    }
    return groups.sort((a, b) => b.versions[0]!.at.localeCompare(a.versions[0]!.at));
  }

  preview(raw: Input): OutcomePreview {
    const taskId = id(raw.taskId);
    const { project } = this.context(taskId);
    if (raw.versionId) {
      const { version: v } = this.find(taskId, id(raw.versionId));
      const { asset, data } = this.bytes(v.blob!);
      if (digest(data) !== v.hash) throw conflict("快照内容已变化，无法继续。");
      return { source: { taskId, path: v.path, versionId: v.id }, version: describe(v), revision: v.hash,
        ...(asset.mime.startsWith("image/") ? { image: asset.id } : { text: data.toString("utf8") }) };
    }
    let file;
    try { file = fileIn(project.path, boundedText(raw.path, "文件", 2000), outcomeFileScope(this.host, project).excludedRoots(project.path)); }
    catch { throw conflict("文件不可读、过大或不在来源项目内。"); }
    const data = readOutcomeFile(file);
    const revision = digest(data);
    const delivery = this.read(taskId).find(v => v.workspaceId === project.id && !v.worktreeCwd && v.path === file.path && !v.decision && v.hash === revision);
    const mains = this.store.listSessions({ taskId }).filter(s => s.kind === "main" && !s.parentId && activeWorkSession(s));
    const sessionId = raw.sessionId ? id(raw.sessionId) : delivery?.sessionId ?? (mains.length === 1 ? mains[0]!.id : undefined);
    if (sessionId && this.store.getSession(sessionId)?.taskId !== taskId) throw conflict("会话不属于来源任务。");
    return { source: { taskId, path: file.path, sessionId }, revision,
      version: { id: "", at: file.at, kind: file.kind, resultId: delivery?.resultId, references: [] },
      ...(file.mime ? { image: "data:" + file.mime + ";base64," + data.toString("base64") } : { text: data.toString("utf8") }) };
  }

  choose(raw: Input) {
    const preview = this.preview(obj(raw.source));
    const { source, version } = preview;
    if (raw.revision !== preview.revision) throw conflict("内容已变化，请重新查看后再选用。");
    if (raw.decision !== "use" && raw.decision !== "reject") throw conflict("请选择使用或否决。");
    const { project, task } = this.context(source.taskId);
    const rows = this.read(source.taskId);
    const prior = rows.find(v => v.id === source.versionId);
    const origin = prior ?? rows.find(v => version.resultId && !v.decision && v.resultId === version.resultId && v.path === source.path && v.workspaceId === project.id);
    const reason = note(raw.reason), keep = note(raw.keep);
    if (raw.decision === "reject" && !reason) throw conflict("请填写否决理由。");
    const thumbnail = raw.thumbnail ? this.image(id(raw.thumbnail)).asset.id : undefined;
    let blob = prior?.blob, hash = preview.revision, view = prior?.view;
    if (version.kind === "html" && !view) {
      const shot = this.image(id(raw.capture));
      view = viewOf(raw.view);
      blob = shot.asset.id;
      hash = digest(shot.data);
    } else if (!blob) {
      const file = fileIn(project.path, source.path, outcomeFileScope(this.host, project).excludedRoots(project.path));
      const bytes = readOutcomeFile(file);
      if (digest(bytes) !== hash) throw conflict("文件已变化。");
      blob = this.storeFile(file, bytes);
    }
    if (raw.decision === "use") for (const v of rows) if (v.path === source.path && v.workspaceId === project.id && v.worktreeCwd === prior?.worktreeCwd) v.selected = false;
    const record: RecordVersion = { id: randomUUID(), path: source.path, workspaceId: project.id, sessionId: prior?.sessionId ?? source.sessionId,
      worktreeCwd: prior?.worktreeCwd,
      holderId: origin ? origin.holderId : task.holderBot?.id, generation: origin ? origin.generation : task.holderGeneration,
      at: stamp(), kind: version.kind, resultId: version.resultId, selected: raw.decision === "use", decision: raw.decision,
      reason, keep, view, hash, blob, thumbnail, uses: [] };
    this.save(source.taskId, [record, ...rows]);
    return describe(record);
  }

  retainDraftVersion(taskId: string, workspaceId: string, versionId: string, targetTaskId: string) {
    const { project, rows, version } = this.find(taskId, versionId);
    if (project.id !== workspaceId || this.context(targetTaskId).project.id !== workspaceId) throw conflict("引用任务的项目已变化。");
    const pin = { id: randomUUID(), sourceTaskId: taskId, versionId, targetTaskId };
    (version.draftPins ??= []).push({ id: pin.id, taskId: targetTaskId });
    this.save(taskId, rows);
    return pin;
  }

  private usedInMessage(version: RecordVersion, taskId: string) {
    return !!this.store.db.prepare(`SELECT 1 FROM sessions s JOIN items i ON i.session_id=s.id
      WHERE s.task_id=? AND i.type='user' AND (instr(i.body,?)>0 OR instr(i.body,?)>0) LIMIT 1`)
      .get(taskId, "snapshot/" + version.id, version.blob ?? "snapshot/" + version.id);
  }

  /** A late clear must neither remove a newer reference nor undo a sent one. Archiving or moving the
   * target does not prevent releasing its original pin. No content is exposed by this operation. */
  finishDraftVersion(raw: Input) {
    const taskId = id(raw.sourceTaskId), versionId = id(raw.versionId), target = id(raw.targetTaskId), pin = id(raw.id);
    if (typeof raw.sent !== "boolean") throw conflict("请指定草稿是否已发送。");
    const rows = this.read(taskId);
    const version = rows.find(row => row.id === versionId);
    if (version?.draftPins?.some(p => p.id === pin && p.taskId === target)) {
      version.draftPins = version.draftPins.filter(p => p.id !== pin);
      if ((raw.sent || this.usedInMessage(version, target)) && !version.sentTaskIds?.includes(target)) (version.sentTaskIds ??= []).push(target);
      this.save(taskId, rows);
    }
    return { ok: true as const };
  }

  async change(raw: Input) {
    const { rows, version: v, task } = this.find(id(raw.taskId), id(raw.versionId));
    if (raw.action !== "unselect" && raw.action !== "clean") throw conflict("操作无效。");
    const clean = raw.action === "clean";
    // Old clients only recorded the target task. Check both persisted drafts and message history before
    // releasing such a reference. New pins, sent messages and explicit transfers are never waived here.
    const legacyInUse = !!v.draftTaskIds?.length && (raw.noLocalDraft !== true || v.draftTaskIds.some(t => this.usedInMessage(v, t)));
    const hasReferences = legacyInUse || !!v.draftPins?.length || !!v.sentTaskIds?.length || !!v.uses.length;
    const blocked = clean ? !!v.selected || hasReferences : !v.selected;
    const revision = assignmentFingerprint([raw.action, task.id, v]);
    const message = clean ? [v.selected ? "请先取消选用。" : "", hasReferences ? "已有任务引用，不可清理。" : "",
      "清理后将无法从这条记录恢复" + (v.view ? "截图" : v.kind === "image" ? "原图" : "正文") + "，理由和项目原文件保留。"].join("") : "取消选用后，快照和历史决定仍会保留。";
    if (raw.revision !== undefined) {
      if (blocked || revision !== raw.revision) throw conflict("选用或引用状态已变化，请重新核对。");
      const ids = [v.blob, v.thumbnail].filter((item): item is string => !!item);
      if (clean) { delete v.blob; delete v.thumbnail; delete v.draftTaskIds; v.removed = true; }
      else v.selected = false;
      this.save(task.id, rows);
      if (clean) await this.host.data.cleanLater(ids);
    }
    return { revision, message, blocked };
  }

  private prepare(raw: Input) {
    const { version: v, task, rows, project } = this.find(id(raw.taskId), id(raw.versionId));
    if (!v.selected) throw conflict("请重新核对当前选用版本。");
    let root: string;
    try {
      root = realpathSync(project.path);
      accessSync(root, constants.R_OK);
      if (!statSync(root).isDirectory()) throw new Error();
    } catch { throw conflict("执行项目不可读，请检查项目目录。"); }
    const snap = this.preview({ taskId: task.id, versionId: v.id });
    const bot = raw.botId ? this.host.bots.bot(id(raw.botId)) : undefined;
    const session = !bot && v.sessionId ? this.store.getSession(v.sessionId) : undefined;
    if (raw.readOnly !== undefined && (!bot || typeof raw.readOnly !== "boolean")) throw conflict("新任务需要明确选择是否只读，原会话沿用已有权限。");
    const readOnly = raw.readOnly !== false;
    if (bot) {
      if (!acceptsBotMessages(bot)) throw conflict("目标机器人未启用或已暂停接收消息。");
      this.host.bots.work.assertProject(bot.id, project.id);
    } else {
      if (!session || session.taskId !== task.id || session.workspaceId !== project.id || session.parentId || !activeWorkSession(session) ||
          session.writer !== "workbench" || session.kind !== "main" || !["running", "idle"].includes(session.status) || task.holderSwitch ||
          task.holderBot?.id !== v.holderId || task.holderGeneration !== v.generation ||
          task.managerTaskId || task.column === "review" || task.column === "done")
        throw conflict("原会话不可直接继续。请在原任务核对归属、重开或联系主控，也可以另选机器人。");
      if (task.holderBot) {
        if (!acceptsBotMessages(this.host.bots.bot(task.holderBot.id))) throw conflict("原机器人未启用或已暂停接收消息。");
        this.host.bots.work.assertProject(task.holderBot.id, project.id);
      }
    }
    const title = bot ? boundedText(raw.title, "新任务标题", 100) : task.title;
    const instruction = boundedText(raw.text, "补充要求", 6000);
    const target = bot ? "新任务 · " + bot.name + " · " + title + (readOnly ? " · 只读核对" : " · 独立工作树，沿用机器人权限") : "原会话 · " + (session!.title || task.title);
    const excluded = ["原会话消息、旧授权及原文件路径", "未选用的其他版本和未确认的外部文件"];
    let original = task.firstMessageAttachments ?? [];
    if (task.commissionedWork && task.holderBot) {
      const initial = this.host.bots.work.original(task.holderBot.id, task.id);
      original = initial.attachments;
    }
    const attachments = [...original];
    if (snap.image) attachments.push(snap.image);
    if (attachments.length > 10) throw conflict("图片超过单次 10 张限制，请拆分后继续。");
    const decisions = rows.filter(r => r.workspaceId === project.id && r.path === v.path && r.worktreeCwd === v.worktreeCwd && r.decision === "reject" && r.reason);
    const text = [
      "【选用产出】" + basename(v.path) + " · " + task.title + " · " + project.name,
      "版本 " + v.id + " · " + v.at + (v.resultId ? " · 原交付 " + v.resultId : ""),
      v.view && "仅保留截图 · " + (v.view.tab || "未标明方案") + " · " + v.view.width + "×" + v.view.height + " · 滚动 " + v.view.scrollY,
      v.reason && "选用理由：" + v.reason, v.keep && "保持不变：" + v.keep,
      ...decisions.map(d => "已否决（" + d.at + "）：" + d.reason),
      original.length && "原委托图片按原顺序排列，图 1 至图 " + original.length,
      snap.image && "选用画面见图 " + attachments.length,
      snap.text && "【选中时的正文】\n" + snap.text + "\n【正文结束】",
      "本次补充：" + instruction,
    ].filter(Boolean).join("\n");
    if (text.length > 20000) throw conflict("选用正文和补充超过两万字，未发送。");
    const profile = this.host.requireProfile(bot?.profileId ?? session!.profileId);
    const model = bot ? bot.model : session!.options.model;
    const imageHashes: string[] = [];
    const files = validateMaterials(project, { text, attachments }, profile, model, image => {
      try { imageHashes.push(image === snap.image ? v.hash : digest(this.image(image).data)); return true; } catch { return false; }
    });
    const operationId = id(raw.operationId);
    const revision = assignmentFingerprint([operationId, project.id, project.path, task.id, task.holderGeneration, v.id, v.hash, target, bot?.id,
      root, session?.id, session?.options, profile.id, model, bot?.permission, text, attachments, imageHashes, files, excluded,
      ...(bot ? [readOnly, bot.executionMode, bot.assignmentPolicy, project.allowedBotIds, executionPolicyRevision(this.store)] : [])]);
    const plan: OutcomePlan = { revision, target, text, attachments, excluded };
    return { plan, rows, task, v, bot, session, title, operationId, readOnly };
  }

  plan(raw: Input) { return this.prepare(raw).plan; }

  async continue(raw: Input): Promise<OutcomeReceipt> {
    const { task, version } = this.find(id(raw.taskId), id(raw.versionId));
    const operationId = id(raw.operationId);
    const fingerprint = assignmentFingerprint([raw.botId, raw.title, raw.text, raw.revision, ...(raw.readOnly === undefined ? [] : [raw.readOnly])]);
    const existing = version.uses.find(u => u.operationId === operationId);
    if (existing) {
      if (fingerprint !== existing.fingerprint) throw conflict("操作编号已使用，请重新预览。");
      return { taskId: existing.taskId, status: existing.status };
    }
    const { plan, rows, v, bot, session, title, readOnly } = this.prepare(raw);
    if (plan.revision !== raw.revision) throw conflict("版本、权限或目标已变化，请重新预览。");
    const verify = () => {
      if (this.prepare(raw).plan.revision !== plan.revision) throw conflict("发送前目标或材料已变化。");
    };
    const pending: Use = { operationId, fingerprint, taskId: task.id, status: "送达待核对，请先查看原任务。" };
    v.uses.push(pending);
    this.save(task.id, rows);
    try {
      if (bot) {
        const receipt = await this.host.bots.work.start(bot.id, { operationId: "outcome-" + operationId, workspaceId: task.workspaceId,
          title, text: plan.text, attachments: plan.attachments, readOnly }, undefined, verify, verify, verify,
          { kind: "outcome", readOnly });
        pending.taskId = receipt.taskId;
        pending.status = receipt.status ?? (receipt.state && receipt.state !== "delivered" ? "已建卡，请核对送达。" : "已交办给" + bot.name);
      } else {
        const sent = await this.host.sessions.sendMessage(session!.id, plan.text, plan.attachments, [], { fromPerson: true, purpose: "work", beforeDispatch: verify });
        pending.status = sent.mode === "queue" ? "已在原会话排队" : "已送到原会话";
      }
    } catch (error) {
      // start returns a receipt once a card exists. An ambiguous original-session send cannot be repeated safely.
      if (bot) {
        const fresh = this.read(task.id);
        const record = fresh.find(r => r.id === v.id);
        if (record) { record.uses = record.uses.filter(u => u.operationId !== operationId); this.save(task.id, fresh); }
        throw error;
      }
    }
    const fresh = this.read(task.id);
    const saved = fresh.find(r => r.id === v.id)?.uses.find(u => u.operationId === operationId);
    if (saved) { Object.assign(saved, pending); this.save(task.id, fresh); }
    return { taskId: pending.taskId, status: pending.status };
  }
}
