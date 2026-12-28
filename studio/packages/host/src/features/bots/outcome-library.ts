import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { OUTCOME_LIBRARY_KINDS, activeWorkSession, botCanSeeProject, inTurn, recordedFileEdits, type OutcomeDraftTarget,
  type OutcomeLibraryCounts, type OutcomeLibraryEntry, type OutcomeLibraryKind, type OutcomeLibraryPreview, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import type { Outcomes } from "./outcomes.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { boundedText, HostError } from "../../core/shared.js";
import { DIRECT_WORKTREE_PREFIX, worktreePathKey } from "../checkout/registry.js";
import { foreignOutcomePath, outcomeFileScope, privateOutcomePath, realOutcomeFile } from "./outcome-paths.js";
import { conclusions, retainedSource } from "../botdata/experience.js";

type Input = Record<string, unknown>;
type Content = Omit<OutcomeLibraryPreview, "entry" | "revision">;
type Candidate = { entry: OutcomeLibraryEntry; search?: string; snapshotVersionId?: string; open(): Content };
type FileScope = ReturnType<typeof outcomeFileScope>;
const PAGE = 40;
const CONCLUSIONS = "outcome-conclusions:";
const unavailable = () => new HostError("conflict", "产出、任务或项目已变化，请重新打开。");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kinds: Record<string, OutcomeLibraryKind> = {
  png: "图片", jpg: "图片", jpeg: "图片", webp: "图片", gif: "图片", bmp: "图片",
  html: "原型", htm: "原型", md: "文档", markdown: "文档", txt: "文档", pdf: "文档",
  docx: "文档", xlsx: "文档", csv: "文档", pptx: "文档",
};
function kindOf(path: string): OutcomeLibraryKind {
  const ext = extname(path).slice(1).toLowerCase();
  return Object.hasOwn(kinds, ext) ? kinds[ext]! : "代码记录";
}
const shortId = (value: string) => value.slice(-8);
const escapeLabel = (s: string) => s.replace(/[\x00-\x1f\x7f@]/gu, " ").trim();

function liveFile(root: string, path: string, otherRoots: readonly string[]) {
  try {
    const full = realOutcomeFile(root, path, otherRoots);
    if (full && statSync(full).isFile()) return full;
  } catch { /* Historical paths can disappear. */ }
}

function links(markdown: string) {
  const found: Array<{ name: string; raw: string; inline: boolean }> = [];
  for (const match of markdown.matchAll(/(!)?\[([^\]\r\n]*)\]\((<[^>\r\n]+>|[^)\r\n]+)\)|\x60([^\x60\r\n]+)\x60/gu)) {
    if (match[1]) continue; // Inline images may be message attachments or remote tracking pixels.
    const raw = match[3] ?? match[4]!;
    found.push({ name: match[2]?.trim() ?? "", raw: raw.trim().replace(/^<|>$/gu, ""), inline: !match[3] });
    if (found.length === 50) break;
  }
  return found;
}

type CachedTaskScan = {
  fingerprint: string;
  entries: Candidate[];
  /** Live filesystem pointers to re-verify cheaply on cache hit so disk deletions are reflected immediately. */
  liveFiles: Array<{ id: string; file: string }>;
};
const MAX_TASK_CACHE = 256;

export class OutcomeLibrary {
  private readonly taskCache = new Map<string, CachedTaskScan>();

  constructor(private host: FeatureHost<"bots" | "orchestration" | "taskPlans"> & { outcomes: Pick<Outcomes, "searchable" | "preview" | "retainDraftVersion"> }) {}
  private get store() { return this.host.store; }
  private project(raw: Input) {
    const project = this.store.getWorkspace(boundedText(raw.workspaceId, "项目", 200));
    if (!project || project.archivedAt || project.builtin === "common" && !raw.taskId) throw unavailable();
    return project;
  }
  private buildBotAccess(project: Workspace) {
    const allowed = new Map<string, boolean>();
    const parts: string[] = [];
    for (const bot of this.host.bots.list()) {
      const ok = botCanSeeProject(bot, project);
      allowed.set(bot.id, ok);
      if (ok) parts.push(bot.id);
    }
    parts.sort();
    return {
      allowed: (botId: string) => allowed.get(botId) === true,
      signature: parts.join(","),
    };
  }
  private archivedTopics(): Set<string> {
    return new Set(this.store.listTopics().filter(t => !!t.archivedAt).map(t => t.id));
  }
  private visible(project: Workspace, task: Task | undefined, botAllowed: (id: string) => boolean, archivedTopics: ReadonlySet<string>): task is Task {
    if (!task || task.workspaceId !== project.id || task.archivedAt || task.remote || task.botId ||
        task.topicId && archivedTopics.has(task.topicId)) return false;
    return [task.holderBot?.id, ...(task.capabilityBots ?? []).map(b => b.id)].every(id => !id || botAllowed(id));
  }
  private conclusions(taskId: string): Array<{ workspaceId: string; id: string; title: string; text: string; at: string }> {
    return JSON.parse(this.store.getKv(CONCLUSIONS + taskId)?.value ?? "[]");
  }
  private candidates(project: Workspace, task: Task, scope: FileScope, botAllowed: (id: string) => boolean, botSig: string, scopeSig: string, liveCache?: Map<string, string | undefined>): Candidate[] {
    const sessionsList = this.store.listSessions({ taskId: task.id })
      .filter(s => s.workspaceId === project.id && s.runtime !== "remote");
    const cacheKey = `${project.id}\0${task.id}`;
    const canCache = !sessionsList.some(s => inTurn(s.status));
    const itemStats = canCache ? sessionsList.map(s => {
      const r = this.store.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m, COUNT(*) AS c FROM items WHERE session_id = ?").get(s.id) as { m: number; c: number };
      return [s.id, s.updatedAt, s.cwd ?? "", Number(r.m), Number(r.c)];
    }) : null;
    const fingerprint = canCache ? JSON.stringify([
      project.path, task.title, task.updatedAt, botSig, scopeSig, itemStats,
      this.store.getKv("outcomes:" + task.id)?.updatedAt ?? "",
      this.store.cachedKv("task-results:" + task.id)?.updatedAt ?? "",
      this.store.getKv(CONCLUSIONS + task.id)?.updatedAt ?? "",
      this.store.getKv("taskplans.worktree:" + task.id)?.updatedAt ?? "",
      scope.otherRoots,
    ]) : null;
    const cached = fingerprint ? this.taskCache.get(cacheKey) : undefined;
    if (cached && cached.fingerprint === fingerprint) {
      // Re-verify only the few resolved live files on disk (~0.1ms) without rescanning SQLite items.
      let allLive = true;
      for (const item of cached.liveFiles) {
        if (!statSync(item.file, { throwIfNoEntry: false })?.isFile()) { allLive = false; break; }
      }
      if (allLive) return cached.entries;
    }

    const sessions = new Map(sessionsList.map(s => [s.id, s]));
    const rows: Candidate[] = [];
    const files = new Map<string, Candidate>();
    const liveFiles: Array<{ id: string; file: string }> = [];
    const make = (id: string, title: string, kind: OutcomeLibraryKind, at: string, version: string, sessionId?: string): OutcomeLibraryEntry =>
      ({ id, title, kind, at, version, taskId: task.id, taskTitle: task.title, sessionId });

    const resolveLive = (root: string, path: string) => {
      const key = `${root}\0${path}`;
      if (liveCache?.has(key)) return liveCache.get(key);
      const found = liveFile(root, path, scope.excludedRoots(root));
      liveCache?.set(key, found);
      return found;
    };
    const sourcePath = (session: Session, raw: string) => {
      const location = scope.source(task, session, raw);
      if (location) return { ...location, path: location.path.replaceAll("\\", "/") };
    };
    function gatherLinks(text: string, origin: { at: string; session: Session; version: string }, savedPaths?: Set<string>) {
      for (const { name, raw, inline } of links(text)) {
        if (/^https?:\/\//iu.test(raw)) {
          if (inline) continue;
          try {
            const url = new URL(raw);
            if (url.username || url.password || url.search || /(?:^|\/)(?:attachments?|private|download)(?:\/|$)/iu.test(url.pathname) ||
                /^(?:localhost|127\.|0\.0\.0\.0$|\[)/iu.test(url.hostname)) continue;
            const href = url.href;
            const entry = make("link/" + hash(href), name || url.hostname, "链接", origin.at, origin.version, origin.session.id);
            if ((files.get(entry.id)?.entry.at ?? "") <= origin.at) files.set(entry.id, { entry, search: href, open: () => ({ url: href }) });
          } catch { /* Invalid URLs do not become links. */ }
          continue;
        }
        let written: string;
        try { written = decodeURIComponent(raw.split(/[?#]/u)[0]!).replace(/^file:\/\/\/(?=[a-z]:)/iu, "").replace(/^\/(?=[a-z]:[\\/])/iu, "").replace(/:\d+(?::\d+)?$/u, ""); }
        catch { continue; }
        const location = sourcePath(origin.session, written);
        if (!location) continue;
        const { root, path } = location;
        if (!extname(path) || savedPaths?.has(worktreePathKey(resolve(root, path)))) continue;
        const file = resolveLive(root, path);
        if (!file) continue;
        const key = "file/" + hash(worktreePathKey(file));
        const kind = kindOf(path);
        const entry = { ...make(key, name || basename(path), kind, origin.at, root === project.path ? "当前文件" : "工作树当前文件", origin.session.id),
          path, imageFile: kind === "图片" ? file : undefined };
        const previous = files.get(key);
        if (!previous || previous.entry.at <= origin.at) {
          if (!previous) liveFiles.push({ id: key, file });
          files.set(key, { entry, open: () => {
            const current = sourcePath(origin.session, written);
            if (!current || liveFile(current.root, current.path, scope.excludedRoots(current.root)) !== file) throw unavailable();
            return { file };
          } });
        }
      }
    }

    const saved = project.builtin === "common" ? [] : this.host.outcomes.searchable(task.id, project.id, botAllowed);
    const pathsByResult = new Map<string, Set<string>>();
    for (const { path, sessionId, version, worktreeCwd, thumbnail } of saved) {
      const root = worktreeCwd ?? project.path;
      if (privateOutcomePath(path) || foreignOutcomePath(root, resolve(root, path), scope.otherRoots) ||
          sessionId && !sessions.has(sessionId)) continue;
      const canonical = path.replaceAll("\\", "/");
      if (version.resultId && !version.decision) {
        if (!pathsByResult.has(version.resultId)) pathsByResult.set(version.resultId, new Set());
        pathsByResult.get(version.resultId)!.add(worktreePathKey(resolve(root, path)));
      }
      const label = version.selected ? "已选用" : version.decision === "reject" ? "已否决" : version.decision ? "曾选用" : "交付快照";
      const entry = { ...make("snapshot/" + version.id, basename(path), kindOf(path), version.at, label + " · " + shortId(version.id), sessionId), path: canonical, thumbnail };
      rows.push({ entry, snapshotVersionId: version.id, search: [version.reason, version.keep, version.view?.tab].filter(Boolean).join(" "), open: () => {
        const snap = this.host.outcomes.preview({ taskId: task.id, versionId: version.id });
        return { image: snap.image, ...(snap.version.kind === "html" ? { html: snap.text } : { text: snap.text }) };
      } });
    }
    for (const [i, result] of this.host.orchestration.results(task.id).entries()) {
      const session = sessions.get(result.sessionId);
      if (result.taskId !== task.id || !session || result.submittedByBotId && !botAllowed(result.submittedByBotId)) continue;
      const at = result.createdAt || result.updatedAt;
      const version = "交付第 " + (i + 1) + " 版 · " + shortId(result.id);
      const text = [result.summary, result.verification].filter(Boolean).join("\n\n");
      const entry = make("delivery/" + result.id, "交付第 " + (i + 1) + " 版", "交付", at, version, session.id);
      rows.push({ entry, search: text, open: () => ({ text }) });
      gatherLinks(text, { at, session, version }, pathsByResult.get(result.id));
    }

    // Query only recorded output and edits of sessions started in this project. No input attachments, tool reads or filesystem discovery.
    for (const session of sessions.values()) {
      for (const item of this.store.outcomeItems(session.id)) {
        if (item.sessionId !== session.id) continue;
        const id = item.id;
        const version = "会话记录 #" + item.seq;
        if (item.type === "agent" && !item.streaming) gatherLinks(item.markdown, { at: item.createdAt, session, version });
        for (const [i, edit] of recordedFileEdits(item).entries()) {
          const location = sourcePath(session, edit.path);
          if (!location) continue;
          const { root, path } = location;
          const kind = /\.(?:md|markdown|txt)$/iu.test(path) ? "文档" : "代码记录";
          const entry = { ...make("edit/" + hash([id, i]), basename(path), kind, item.createdAt, version, session.id), path };
          const { change, added, removed, diff } = edit;
          rows.push({ entry, open: () => ({
            text: diff, edit: { path, change, added, removed },
            currentFile: liveFile(root, path, scope.excludedRoots(root)),
          }) });
        }
      }
    }
    for (const note of conclusions(this.store,task.id)) if (note.workspaceId === project.id &&
      (!note.experience || note.experience.enabled && retainedSource(this.store,note.experience))) {
      rows.push({ entry: make("conclusion/" + note.id, note.title, "结论", note.at, "已保存 · " + shortId(note.id)),
        search: note.text, open: () => ({ text: note.text }) });
    }
    const entries = [...rows, ...files.values()];
    if (fingerprint) {
      if (this.taskCache.size >= MAX_TASK_CACHE) this.taskCache.delete(this.taskCache.keys().next().value!);
      this.taskCache.set(cacheKey, { fingerprint, entries, liveFiles });
    }
    return entries;
  }

  list(raw: Input) {
    const project = this.project(raw);
    const taskId = raw.taskId === undefined ? undefined : boundedText(raw.taskId, "任务", 200);
    const tasks = taskId ? [this.store.getTask(taskId)] : this.store.listTasks();
    const scope = outcomeFileScope(this.host, project);
    const { allowed: botAllowed, signature: botSig } = this.buildBotAccess(project);
    const scopeSig = hash(this.store.listKv(DIRECT_WORKTREE_PREFIX).map(r => [r.key, r.value]));
    const archivedTopics = this.archivedTopics();
    const liveCache = new Map<string, string | undefined>();
    const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 200).toLowerCase() : "";
    const parseKinds = (value: unknown): OutcomeLibraryKind[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !OUTCOME_LIBRARY_KINDS.includes(item as OutcomeLibraryKind))) {
        throw new HostError("bad_request", "产出类型无效。");
      }
      return value as OutcomeLibraryKind[];
    };
    if (raw.kind !== undefined && !OUTCOME_LIBRARY_KINDS.includes(raw.kind as OutcomeLibraryKind)) throw new HostError("bad_request", "产出类型无效。");
    const kinds = parseKinds(raw.kinds);
    const excludeKinds = parseKinds(raw.excludeKinds);
    const selectedOnly = raw.selectedOnly === true;
    const isSelected = (entry: OutcomeLibraryEntry) => entry.version.split(" · ")[0] === "已选用";
    const matched = tasks.filter(t => this.visible(project, t, botAllowed, archivedTopics)).flatMap(t => this.candidates(project, t, scope, botAllowed, botSig, scopeSig, liveCache))
      .filter(({ entry, search }) => !text || [entry.title, entry.taskTitle, entry.path, entry.version, search].some(value => value?.toLowerCase().includes(text)))
      .map(({ entry }) => entry);
    const byKind = Object.fromEntries(OUTCOME_LIBRARY_KINDS.map(k => [k, 0])) as Record<OutcomeLibraryKind, number>;
    let selected = 0;
    for (const entry of matched) {
      byKind[entry.kind] += 1;
      if (isSelected(entry)) selected += 1;
    }
    const counts: OutcomeLibraryCounts = { all: matched.length, selected, byKind };
    const entries = matched
      .filter(entry => (!raw.kind || raw.kind === entry.kind) &&
        (!kinds?.length || kinds.includes(entry.kind)) &&
        (!excludeKinds?.length || !excludeKinds.includes(entry.kind)) &&
        (!selectedOnly || isSelected(entry)))
      .sort((a, b) => b.at.localeCompare(a.at) || a.taskId.localeCompare(b.taskId) || a.id.localeCompare(b.id));
    const offset = typeof raw.offset === "number" && Number.isSafeInteger(raw.offset) ? Math.max(0, raw.offset) : 0;
    return { entries: entries.slice(offset, offset + PAGE), total: entries.length, counts };
  }
  private selection(raw: Input) {
    const project = this.project(raw);
    const task = this.store.getTask(boundedText(raw.taskId, "任务", 200));
    const { allowed: botAllowed, signature: botSig } = this.buildBotAccess(project);
    const scopeSig = hash(this.store.listKv(DIRECT_WORKTREE_PREFIX).map(r => [r.key, r.value]));
    const archivedTopics = this.archivedTopics();
    if (!this.visible(project, task, botAllowed, archivedTopics)) throw unavailable();
    const entryId = boundedText(raw.entryId, "产出", 200);
    const row = this.candidates(project, task, outcomeFileScope(this.host, project), botAllowed, botSig, scopeSig).find(c => c.entry.id === entryId);
    if (!row) throw unavailable();
    return { project, row };
  }
  private open(project: Workspace, row: Candidate): OutcomeLibraryPreview {
    const content = row.open();
    // A current-file pointer is identified as such. Recheck its identity on reference, without treating it as a snapshot.
    const full = content.file ? statSync(content.file, { throwIfNoEntry: false }) : undefined;
    if (content.file && !full?.isFile()) throw unavailable();
    const revision = hash([project.id, project.path, row.entry, content, full && [full.mtimeMs, full.ctimeMs, full.size]]);
    return { entry: row.entry, revision, ...content };
  }
  preview(raw: Input) {
    const { project, row } = this.selection(raw);
    return this.open(project, row);
  }
  private validTarget(project: Workspace, task: Task | undefined, session: Session | undefined, botAllowed: (id: string) => boolean, archivedTopics: ReadonlySet<string>): session is Session {
    if (!session || !task || !this.visible(project, task, botAllowed, archivedTopics) || task.holderSwitch || session.taskId !== task.id ||
        session.workspaceId !== project.id || session.kind !== "main" || session.parentId || !activeWorkSession(session) ||
        session.writer !== "workbench") return false;
    if (!task.lead) return true;
    if (task.leadMode === "local") return isLocalLeadSession(this.store, session);
    const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
    return term?.sessionId === session.id && term.state === "active" && (term.runState === "idle" || term.runState === "running");
  }
  private acceptsPendingDraft(task: Task, sessions: readonly Session[]) {
    return !task.lead && !task.holderSwitch && !task.commissionedWork && !sessions.length;
  }
  targets(raw: Input): OutcomeDraftTarget[] {
    const { project, row } = this.selection(raw);
    if (project.builtin === "common") return [];
    const { allowed: botAllowed } = this.buildBotAccess(project);
    const archivedTopics = this.archivedTopics();
    const targets: OutcomeDraftTarget[] = [];
    for (const task of this.store.listTasks()) if (task.id !== row.entry.taskId && this.visible(project, task, botAllowed, archivedTopics)) {
      const sessions = this.store.listSessions({ taskId: task.id });
      if (this.acceptsPendingDraft(task, sessions)) targets.push({ taskId: task.id, taskTitle: task.title });
      for (const session of sessions) if (this.validTarget(project, task, session, botAllowed, archivedTopics)) {
        targets.push({ taskId: task.id, taskTitle: task.title, sessionId: session.id, sessionTitle: session.title });
      }
    }
    return targets.sort((a, b) => a.taskTitle.localeCompare(b.taskTitle) || (a.sessionTitle ?? "").localeCompare(b.sessionTitle ?? ""));
  }
  reference(raw: Input) {
    const { project, row } = this.selection(raw);
    if (project.builtin === "common") throw unavailable();
    const { allowed: botAllowed } = this.buildBotAccess(project);
    const archivedTopics = this.archivedTopics();
    const task = this.store.getTask(boundedText(raw.targetTaskId, "目标任务", 200));
    if (!this.visible(project, task, botAllowed, archivedTopics) || task.id === row.entry.taskId) throw unavailable();
    const session = raw.targetSessionId === undefined ? undefined : this.store.getSession(boundedText(raw.targetSessionId, "目标会话", 200));
    if (raw.targetSessionId === undefined ? !this.acceptsPendingDraft(task, this.store.listSessions({ taskId: task.id })) :
      !this.validTarget(project, task, session, botAllowed, archivedTopics)) throw unavailable();
    const preview = this.open(project, row);
    if (preview.revision !== raw.revision) throw new HostError("conflict", "产出已变化，请重新预览后再引用。");
    const { entry } = preview;
    const title = [entry.title, entry.taskTitle, entry.version].map(escapeLabel).join(" · ");
    const text = ["【引用产出】" + title, "来源任务 " + entry.taskId + " / " + entry.id,
      entry.path && !preview.file && "来源文件 " + entry.path,
      preview.text && ["结论", "文档", "代码记录"].includes(entry.kind) && "版本摘录\n" +
        preview.text.slice(0, 2000).replace(/@|\[\[amo:|【(?:图片|资源) \d+：/gu, m => m.replaceAll("@", "＠").replaceAll("[", "［").replaceAll("【", "〔"))].filter(Boolean).join("\n");
    const file = preview.file ? resolve(project.path, preview.file) : undefined;
    // The renderer's local drafts never appear in the attachment cleaner's reference scan.
    const pin = row.snapshotVersionId ? this.host.outcomes.retainDraftVersion(entry.taskId, project.id, row.snapshotVersionId, task.id) : undefined;
    return { workspaceId: project.id, sessionId: session?.id, taskId: task.id, text, image: preview.image, file, url: preview.url, pin };
  }
  saveConclusion(raw: Input) {
    const project = this.project(raw);
    const { allowed: botAllowed } = this.buildBotAccess(project);
    const archivedTopics = this.archivedTopics();
    const task = this.store.getTask(boundedText(raw.taskId, "任务", 200));
    if (!this.visible(project, task, botAllowed, archivedTopics)) throw unavailable();
    const title = boundedText(raw.title, "标题", 100), text = boundedText(raw.text, "结论", 6000);
    const record = { id: randomUUID(), workspaceId: project.id, title, text, at: new Date().toISOString() };
    this.store.setKv(CONCLUSIONS + task.id, JSON.stringify([record, ...this.conclusions(task.id)]));
    this.host.publish({ type: "bots.changed" });
    return { id: "conclusion/" + record.id, taskId: task.id, taskTitle: task.title, title, kind: "结论", at: record.at,
      version: "已保存 · " + shortId(record.id) } satisfies OutcomeLibraryEntry;
  }
}
