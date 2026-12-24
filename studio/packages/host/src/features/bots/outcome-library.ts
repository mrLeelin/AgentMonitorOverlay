import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { OUTCOME_LIBRARY_KINDS, activeWorkSession, botCanSeeProject, recordedFileEdits, type OutcomeDraftTarget,
  type OutcomeLibraryCounts, type OutcomeLibraryEntry, type OutcomeLibraryKind, type OutcomeLibraryPreview, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import type { Outcomes } from "./outcomes.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { boundedText, HostError } from "../../core/shared.js";
import { worktreePathKey } from "../worktrees/registry.js";
import { foreignOutcomePath, outcomeFileScope, privateOutcomePath, realOutcomeFile } from "./outcome-paths.js";

type Input = Record<string, unknown>;
type Content = Omit<OutcomeLibraryPreview, "entry" | "revision">;
type Candidate = { entry: OutcomeLibraryEntry; search?: string; snapshotVersionId?: string; open(): Content };
type FileScope = ReturnType<typeof outcomeFileScope>;
const PAGE = 40;
const CONCLUSIONS = "outcome-conclusions:";
const unavailable = () => new HostError("conflict", "成果、任务或项目已变化，请重新打开。");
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

export class OutcomeLibrary {
  constructor(private host: FeatureHost<"bots" | "orchestration" | "taskPlans"> & { outcomes: Pick<Outcomes, "searchable" | "preview" | "retainDraftVersion"> }) {}
  private get store() { return this.host.store; }
  private project(raw: Input) {
    const project = this.store.getWorkspace(boundedText(raw.workspaceId, "项目", 200));
    if (!project || project.archivedAt || project.builtin === "common" && !raw.taskId) throw unavailable();
    return project;
  }
  private botAllowed(project: Workspace, botId: string) {
    const bot = this.host.bots.list().find(b => b.id === botId);
    return !!bot && botCanSeeProject(bot, project);
  }
  private visible(project: Workspace, task: Task | undefined): task is Task {
    if (!task || task.workspaceId !== project.id || task.archivedAt || task.remote || task.botId ||
        task.topicId && this.store.getTopic(task.topicId)?.archivedAt) return false;
    return [task.holderBot?.id, ...(task.capabilityBots ?? []).map(b => b.id)].every(id => !id || this.botAllowed(project, id));
  }
  private conclusions(taskId: string): Array<{ workspaceId: string; id: string; title: string; text: string; at: string }> {
    return JSON.parse(this.store.getKv(CONCLUSIONS + taskId)?.value ?? "[]");
  }
  private candidates(project: Workspace, task: Task, scope: FileScope): Candidate[] {
    const sessions = new Map(this.store.listSessions({ taskId: task.id })
      .filter(s => s.workspaceId === project.id && s.runtime !== "remote").map(s => [s.id, s]));
    const rows: Candidate[] = [];
    const files = new Map<string, Candidate>();
    const make = (id: string, title: string, kind: OutcomeLibraryKind, at: string, version: string, sessionId?: string): OutcomeLibraryEntry =>
      ({ id, title, kind, at, version, taskId: task.id, taskTitle: task.title, sessionId });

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
        const file = liveFile(root, path, scope.excludedRoots(root));
        if (!file) continue;
        const key = "file/" + hash(worktreePathKey(file));
        const kind = kindOf(path);
        const entry = { ...make(key, name || basename(path), kind, origin.at, root === project.path ? "当前文件" : "工作树当前文件", origin.session.id),
          path, imageFile: kind === "图片" ? file : undefined };
        const previous = files.get(key);
        if (!previous || previous.entry.at <= origin.at) files.set(key, { entry, open: () => {
          const current = sourcePath(origin.session, written);
          if (!current || liveFile(current.root, current.path, scope.excludedRoots(current.root)) !== file) throw unavailable();
          return { file };
        } });
      }
    }

    const saved = project.builtin === "common" ? [] : this.host.outcomes.searchable(task.id, project.id, id => this.botAllowed(project, id));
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
      if (result.taskId !== task.id || !session || result.submittedByBotId && !this.botAllowed(project, result.submittedByBotId)) continue;
      const at = result.createdAt || result.updatedAt;
      const version = "交付第 " + (i + 1) + " 版 · " + shortId(result.id);
      const text = [result.summary, result.verification].filter(Boolean).join("\n\n");
      const entry = make("delivery/" + result.id, "交付第 " + (i + 1) + " 版", "交付", at, version, session.id);
      rows.push({ entry, search: text, open: () => ({ text }) });
      gatherLinks(text, { at, session, version }, pathsByResult.get(result.id));
    }

    // Query only recorded output and edits of sessions started in this project. No input attachments, tool reads or filesystem discovery.
    const output = this.store.db.prepare("SELECT id FROM items WHERE session_id = ? AND " +
      "((type = 'agent' AND (instr(body, '](') OR instr(body, char(96)))) OR (type = 'tool' AND instr(body, '\"files\"')))");
    for (const session of sessions.values()) {
      for (const { id } of output.iterate(session.id) as Iterable<{ id: string }>) {
        const item = this.store.getItem(id);
        if (!item || item.sessionId !== session.id) continue;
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
    for (const note of this.conclusions(task.id)) if (note.workspaceId === project.id) {
      rows.push({ entry: make("conclusion/" + note.id, note.title, "结论", note.at, "已保存 · " + shortId(note.id)),
        search: note.text, open: () => ({ text: note.text }) });
    }
    return [...rows, ...files.values()];
  }

  list(raw: Input) {
    const project = this.project(raw);
    const taskId = raw.taskId === undefined ? undefined : boundedText(raw.taskId, "任务", 200);
    const tasks = taskId ? [this.store.getTask(taskId)] : this.store.listTasks();
    const scope = outcomeFileScope(this.host, project);
    const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 200).toLowerCase() : "";
    const parseKinds = (value: unknown): OutcomeLibraryKind[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !OUTCOME_LIBRARY_KINDS.includes(item as OutcomeLibraryKind))) {
        throw new HostError("bad_request", "成果类型无效。");
      }
      return value as OutcomeLibraryKind[];
    };
    if (raw.kind !== undefined && !OUTCOME_LIBRARY_KINDS.includes(raw.kind as OutcomeLibraryKind)) throw new HostError("bad_request", "成果类型无效。");
    const kinds = parseKinds(raw.kinds);
    const excludeKinds = parseKinds(raw.excludeKinds);
    const selectedOnly = raw.selectedOnly === true;
    const isSelected = (entry: OutcomeLibraryEntry) => entry.version.split(" · ")[0] === "已选用";
    const matched = tasks.filter(t => this.visible(project, t)).flatMap(t => this.candidates(project, t, scope))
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
    if (!this.visible(project, task)) throw unavailable();
    const entryId = boundedText(raw.entryId, "成果", 200);
    const row = this.candidates(project, task, outcomeFileScope(this.host, project)).find(c => c.entry.id === entryId);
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
  private validTarget(project: Workspace, task: Task | undefined, session: Session | undefined): session is Session {
    if (!session || !task || !this.visible(project, task) || task.holderSwitch || session.taskId !== task.id ||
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
    const targets: OutcomeDraftTarget[] = [];
    for (const task of this.store.listTasks()) if (task.id !== row.entry.taskId && this.visible(project, task)) {
      const sessions = this.store.listSessions({ taskId: task.id });
      if (this.acceptsPendingDraft(task, sessions)) targets.push({ taskId: task.id, taskTitle: task.title });
      for (const session of sessions) if (this.validTarget(project, task, session)) {
        targets.push({ taskId: task.id, taskTitle: task.title, sessionId: session.id, sessionTitle: session.title });
      }
    }
    return targets.sort((a, b) => a.taskTitle.localeCompare(b.taskTitle) || (a.sessionTitle ?? "").localeCompare(b.sessionTitle ?? ""));
  }
  reference(raw: Input) {
    const { project, row } = this.selection(raw);
    if (project.builtin === "common") throw unavailable();
    const task = this.store.getTask(boundedText(raw.targetTaskId, "目标任务", 200));
    if (!this.visible(project, task) || task.id === row.entry.taskId) throw unavailable();
    const session = raw.targetSessionId === undefined ? undefined : this.store.getSession(boundedText(raw.targetSessionId, "目标会话", 200));
    if (raw.targetSessionId === undefined ? !this.acceptsPendingDraft(task, this.store.listSessions({ taskId: task.id })) :
      !this.validTarget(project, task, session)) throw unavailable();
    const preview = this.open(project, row);
    if (preview.revision !== raw.revision) throw new HostError("conflict", "成果已变化，请重新预览后再引用。");
    const { entry } = preview;
    const title = [entry.title, entry.taskTitle, entry.version].map(escapeLabel).join(" · ");
    const text = ["【引用成果】" + title, "来源任务 " + entry.taskId + " / " + entry.id,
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
    const task = this.store.getTask(boundedText(raw.taskId, "任务", 200));
    if (!this.visible(project, task)) throw unavailable();
    const title = boundedText(raw.title, "标题", 100), text = boundedText(raw.text, "结论", 6000);
    const record = { id: randomUUID(), workspaceId: project.id, title, text, at: new Date().toISOString() };
    this.store.setKv(CONCLUSIONS + task.id, JSON.stringify([record, ...this.conclusions(task.id)]));
    this.host.publish({ type: "bots.changed" });
    return { id: "conclusion/" + record.id, taskId: task.id, taskTitle: task.title, title, kind: "结论", at: record.at,
      version: "已保存 · " + shortId(record.id) } satisfies OutcomeLibraryEntry;
  }
}
