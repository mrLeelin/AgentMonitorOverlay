import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { collectSubtreeIds, isCommon, managementRoot, type ArchiveRetention, type ArchivedEntry, type DataKind, type Id, type PurgeBatchSummary, type PurgeSummary, type Session, type Task } from "@amo-studio/protocol";
import { hasTeamTaskData } from "../../store/team-data.js";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";

const KINDS: readonly DataKind[] = ["workspace", "topic", "task", "session"];
const RETENTION_KEY = "settings:archived-task-retention-days";
const PENDING_KEY = "data:pending-attachments";
const DAY_MS = 24 * 60 * 60 * 1000;

/** What one deletion takes: the ids by kind, plus its title. */
interface PurgeSet {
  title: string;
  workspaceIds: Id[];
  topicIds: Id[];
  taskIds: Id[];
  sessionIds: Id[];
}

/**
 * 设置 → 数据管理 (2026-10-14): lists what is archived and deletes it for good. Only archived things can go, with
 * everything that belongs only to them (Store.purge); nothing live may hang on them (a restored fork of a deleted
 * session, a restored task of a deleted project). Files in projects and the CLIs' own records are never touched.
 */
export class DataFeature extends Feature<"attachments" | "projects"> {
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;
  private cleanup = Promise.resolve();
  private addedDuringScan?: Set<string>;
  retainedWorktreeTasks?: (topicId: Id) => ReadonlySet<Id>;

  retention(): ArchiveRetention {
    const raw = this.store.getKv(RETENTION_KEY)?.value;
    if (raw === "null") return { taskRetentionDays: null };
    const days = Number(raw);
    return { taskRetentionDays: days === 1 || days === 3 || days === 5 || days === 7 ? days : 7 };
  }

  setRetention(value: unknown): ArchiveRetention {
    if (value !== null && value !== 1 && value !== 3 && value !== 5 && value !== 7) throw new HostError("bad_request", "自动删除天数只能为 1、3、5、7 或不自动删除");
    this.store.setKv(RETENTION_KEY, JSON.stringify(value));
    this.publish({ type: "bots.changed" });
    return this.retention();
  }

  start(cleanupChats?: () => void): void {
    if (this.cleanupTimer) return;
    const sweep = () => {
      try {
        this.cleanupExpiredTasks();
        cleanupChats?.();
        const pending = this.pending();
        if (pending.length) void this.cleanLater(pending).catch(err => this.log(`Attachment cleanup failed: ${String(err)}`));
      }
      catch (err) { this.log(`Archived task cleanup failed: ${String(err)}`); }
    };
    this.cleanupTimer = setInterval(sweep, 60_000);
    this.cleanupTimer.unref();
    sweep();
  }

  stop(): void {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  /** Reuse manual deletion's dependency checks and attachment cleanup, including tasks hidden under archived owners. */
  cleanupExpiredTasks(now = Date.now()): Id[] {
    const { taskRetentionDays } = this.retention();
    if (taskRetentionDays === null) return [];
    const deleted: Id[] = [];
    const retainedTopics = new Map<Id, ReadonlySet<Id>>();
    // Topic archives contain independent trees. Only retain the tree that still needs a successor,
    // including previously accepted workers whose evidence the new lead will need.
    const tasks = this.store.listTasks();
    const byId = new Map(tasks.map(t => [t.id, t]));
    const root = (task: Task) => {
      const seen = new Set<Id>();
      while (task.managerTaskId && byId.has(task.managerTaskId) && !seen.has(task.id)) {
        seen.add(task.id);
        task = byId.get(task.managerTaskId)!;
      }
      return task.id;
    };
    const pending = new Set(tasks.filter(t => t.holderRemoved && t.column !== "done").map(root));
    for (const task of tasks) {
      if (!task.archivedAt || Date.parse(task.archivedAt) > now - taskRetentionDays * DAY_MS || !Number.isFinite(Date.parse(task.archivedAt))) continue;
      if (pending.size && pending.has(root(task))) continue;
      if (task.topicId && this.retainedWorktreeTasks) {
        const retained = retainedTopics.get(task.topicId) ?? this.retainedWorktreeTasks(task.topicId);
        retainedTopics.set(task.topicId, retained);
        if (retained.has(task.id)) continue;
      }
      try {
        this.commit("task", task.id, this.resolve("task", task.id).set);
        deleted.push(task.id);
      } catch (err) {
        // A restored session or a managed task must keep its owner; retry on the next sweep after it is resolved.
        if (!(err instanceof HostError && err.code === "conflict")) this.log(`Archived task cleanup skipped ${task.id}: ${String(err)}`);
      }
    }
    return deleted;
  }

  archived(): ArchivedEntry[] {
    const workspaces = this.store.listWorkspaces();
    const topics = this.store.listTopics();
    const tasks = this.store.listTasks();
    const sessions = this.store.listSessions();
    const wsName = (id: Id) => {
      const w = workspaces.find((x) => x.id === id);
      return w && !isCommon(w) ? `项目 ${w.name}` : "";
    };
    const topicName = (id: Id | null) => (id ? `专题 ${topics.find((x) => x.id === id)?.title ?? ""}` : "");
    const out: ArchivedEntry[] = [];
    for (const w of workspaces) if (w.archivedAt && !isCommon(w)) out.push({ kind: "workspace", id: w.id, title: w.name, context: w.path, archivedAt: w.archivedAt });
    for (const t of topics) if (t.archivedAt) out.push({ kind: "topic", id: t.id, title: t.title, context: "", archivedAt: t.archivedAt });
    for (const t of tasks) {
      if (!t.archivedAt) continue;
      // Shown under its project or topic while that one is archived too: deleting that takes it.
      if (workspaces.find((w) => w.id === t.workspaceId)?.archivedAt || (t.topicId && topics.find((x) => x.id === t.topicId)?.archivedAt)) continue;
      out.push({ kind: "task", id: t.id, title: t.title, context: [wsName(t.workspaceId), topicName(t.topicId)].filter(Boolean).join(" · "), archivedAt: t.archivedAt });
    }
    for (const s of sessions) {
      if (!s.archivedAt) continue;
      const parent = s.parentId ? sessions.find((x) => x.id === s.parentId) : null;
      if (parent?.archivedAt) continue;
      const task = s.taskId ? tasks.find((x) => x.id === s.taskId) : null;
      const topic = s.topicId ? topics.find((x) => x.id === s.topicId) : null;
      if (task?.archivedAt || topic?.archivedAt || workspaces.find((w) => w.id === s.workspaceId)?.archivedAt) continue;
      out.push({ kind: "session", id: s.id, title: s.title || "会话", context: task ? `任务 ${task.title}` : topic ? `专题 ${topic.title}` : "", archivedAt: s.archivedAt });
    }
    return out.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
  }

  preview(kind: unknown, id: unknown): PurgeSummary {
    const { k, set } = this.resolve(kind, id);
    return this.summary(k, String(id), set);
  }

  purge(kind: unknown, id: unknown): PurgeSummary {
    const { k, set } = this.resolve(kind, id);
    const { summary, attachmentIds } = this.commit(k, String(id), set);
    const scan = this.store.unreferencedAttachments(attachmentIds, PENDING_KEY, false);
    let step = scan.next();
    while (!step.done) step = scan.next();
    return { ...summary, attachments: this.finish(attachmentIds, step.value) };
  }

  async purgeRequest(kind: unknown, id: unknown): Promise<PurgeSummary> {
    const { k, set } = this.resolve(kind, id);
    const { summary, attachmentIds } = this.commit(k, String(id), set);
    return { ...summary, attachments: await this.cleanLater(attachmentIds) };
  }

  batch(entries: unknown, execute: false): PurgeBatchSummary;
  batch(entries: unknown, execute: true): Promise<PurgeBatchSummary>;
  batch(entries: unknown, execute: boolean) {
    if (!Array.isArray(entries) || !entries.length) throw new HostError("bad_request", "请选择要删除的归档内容");
    const combined: PurgeSet = { title: "全部已归档内容", workspaceIds: [], topicIds: [], taskIds: [], sessionIds: [] };
    const sessions = this.store.listSessions();
    const tasks = this.store.listTasks();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") throw new HostError("bad_request", "归档条目格式无效");
      const { set } = this.resolve(entry.kind, entry.id, false, sessions, tasks);
      for (const key of ["workspaceIds", "topicIds", "taskIds", "sessionIds"] as const) combined[key].push(...set[key]);
    }
    for (const key of ["workspaceIds", "topicIds", "taskIds", "sessionIds"] as const) combined[key] = [...new Set(combined[key])];
    // Validate the union: archived managers and their managed tasks can be removed together, never partially.
    this.checkNothingLive(combined, sessions, tasks);
    const counts = this.store.countItems(combined.sessionIds, combined.taskIds, combined.workspaceIds);
    const { kind, id, title, ...summary } = execute ? this.commit("workspace", "batch", combined, counts).summary : this.summary("workspace", "batch", combined, counts);
    if (!execute) return summary;
    return this.cleanLater(counts.attachmentIds).then(attachments => ({ ...summary, attachments }));
  }

  private commit(k: DataKind, id: Id, set: PurgeSet, counts = this.store.countItems(set.sessionIds, set.taskIds, set.workspaceIds)) {
    const { attachmentIds } = counts;
    this.store.transaction(() => {
      this.store.purge(set);
      // Recovery after an exit between commit and the last page of the reference scan.
      if (attachmentIds.length) this.store.setKv(PENDING_KEY, JSON.stringify([...new Set([...this.pending(), ...attachmentIds])]));
    });
    // A second deletion may remove a reference already seen on an earlier page. Leave its work pending.
    for (const id of attachmentIds) this.addedDuringScan?.add(id);
    for (const ws of set.workspaceIds) this.f.projects.dropHints(ws);
    this.publish({ type: "data.purged", workspaceIds: set.workspaceIds, topicIds: set.topicIds, taskIds: set.taskIds, sessionIds: set.sessionIds });
    return { summary: this.summary(k, id, set, counts), attachmentIds };
  }

  private pending(): string[] {
    return JSON.parse(this.store.getKv(PENDING_KEY)?.value ?? "[]");
  }

  cleanLater(ids: string[]): Promise<number> {
    if (!ids.length) return Promise.resolve(0);
    const work = this.cleanup.then(async () => {
      const scan = this.store.unreferencedAttachments(ids, PENDING_KEY, true);
      this.addedDuringScan = new Set();
      try {
        let step = scan.next();
        while (!step.done) {
          await setImmediate();
          step = scan.next();
        }
        return this.finish(ids, step.value);
      } finally {
        this.addedDuringScan = undefined;
      }
    });
    this.cleanup = work.then(() => {}, () => {});
    return work;
  }

  private finish(ids: string[], unused: Set<string>): number {
    if (!ids.length) return 0;
    const dir = this.f.attachments.dir();
    const removed = new Set<string>();
    if (unused.size && existsSync(dir)) for (const name of readdirSync(dir)) {
      const id = name.slice(0, 40);
      if (unused.has(id) && name[40] === "." && name.length <= 46) {
        unlinkSync(join(dir, name));
        removed.add(id);
      }
    }
    const done = new Set(ids);
    const remaining = this.pending().filter(id => !done.has(id) || this.addedDuringScan?.has(id));
    if (remaining.length) this.store.setKv(PENDING_KEY, JSON.stringify(remaining));
    else this.store.deleteKv(PENDING_KEY);
    return removed.size;
  }

  private summary(kind: DataKind, id: Id, set: PurgeSet, counts = this.store.countItems(set.sessionIds, set.taskIds, set.workspaceIds)): PurgeSummary {
    const { items, attachmentIds } = counts;
    return {
      kind,
      id,
      title: set.title,
      workspaces: set.workspaceIds.length,
      topics: set.topicIds.length,
      tasks: set.taskIds.length,
      sessions: set.sessionIds.length,
      items,
      attachments: attachmentIds.length,
    };
  }

  /** The ids a deletion takes, after checking it is archived and nothing live depends on it. */
  private resolve(kind: unknown, id: unknown, validate = true, sessions = this.store.listSessions(), tasks = this.store.listTasks()): { k: DataKind; set: PurgeSet } {
    if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) throw new HostError("bad_request", "kind must be workspace, topic, task or session");
    if (typeof id !== "string" || !id) throw new HostError("bad_request", "id is required");
    const k = kind as DataKind;
    let set: PurgeSet;
    if (k === "session") {
      const s = this.requireSession(id);
      if (!s.archivedAt) throw new HostError("conflict", "只能彻底删除已归档的会话");
      const owner = sessions.filter((x) => (s.taskId ? x.taskId === s.taskId : x.topicId === s.topicId));
      set = { title: s.title || "会话", workspaceIds: [], topicIds: [], taskIds: [], sessionIds: collectSubtreeIds(owner, s.id) };
    } else if (k === "task") {
      const t = this.requireTask(id);
      if (!t.archivedAt) throw new HostError("conflict", "只能彻底删除已归档的任务");
      set = { title: t.title, workspaceIds: [], topicIds: [], taskIds: [t.id], sessionIds: sessions.filter((x) => x.taskId === t.id).map((x) => x.id) };
    } else if (k === "topic") {
      const tp = this.requireTopic(id);
      if (!tp.archivedAt) throw new HostError("conflict", "只能彻底删除已归档的专题");
      const taskIds = tasks.filter((t) => t.topicId === tp.id).map((t) => t.id);
      set = { title: tp.title, workspaceIds: [], topicIds: [tp.id], taskIds, sessionIds: sessions.filter((x) => x.topicId === tp.id || (x.taskId && taskIds.includes(x.taskId))).map((x) => x.id) };
    } else {
      const ws = this.requireWorkspace(id);
      if (isCommon(ws)) throw new HostError("conflict", "公共目录不能删除");
      if (!ws.archivedAt) throw new HostError("conflict", "只能彻底删除已归档的项目");
      const taskIds = tasks.filter((t) => t.workspaceId === ws.id).map((t) => t.id);
      set = { title: ws.name, workspaceIds: [ws.id], topicIds: [], taskIds, sessionIds: sessions.filter((x) => x.workspaceId === ws.id || (x.taskId && taskIds.includes(x.taskId))).map((x) => x.id) };
    }
    if (validate) this.checkNothingLive(set, sessions, tasks);
    return { k, set };
  }

  private checkNothingLive(set: PurgeSet, sessions: readonly Session[], tasks: readonly Task[]): void {
    if (set.taskIds.some(id => this.host.platformUnavailable(id) || !this.host.hasTeamPlatform && hasTeamTaskData(this.store, id)) ||
        set.sessionIds.some(id => this.host.platformUnavailable(null, id))) {
      throw new HostError("conflict", "请在装配团队工单及对应验收工具的工作台检查归属后再清理。");
    }
    const deletedTasks = new Set(set.taskIds);
    const retained = tasks.find((task) => !deletedTasks.has(task.id) && task.managerTaskId && deletedTasks.has(task.managerTaskId));
    if (retained) throw new HostError("conflict", `任务「${retained.title || retained.id}」仍归要删除的主控管理，请先转交或解除归属（含已归档任务）`);
    const ids = new Set(set.sessionIds);
    const affectedTasks = new Set([...deletedTasks, ...sessions.filter((s) => ids.has(s.id)).map((s) => s.taskId)]);
    const evidence = tasks.find((task) => task.completionArchived && affectedTasks.has(task.id) && managementRoot(tasks, task.id, { includeCompletedArchives: true }));
    if (evidence) throw new HostError("conflict", `任务「${evidence.title}」的交付仍属于未归档的管理树，请先归档主控，再彻底删除。`);
    const live = sessions.find((s) => ids.has(s.id) && !s.archivedAt);
    if (live) throw new HostError("conflict", `会话「${live.title || "会话"}」还没归档，先归档它`);
    const liveTask = tasks.find((t) => set.taskIds.includes(t.id) && !t.archivedAt);
    if (liveTask) throw new HostError("conflict", `任务「${liveTask.title}」还没归档，先归档它`);
    const child = sessions.find((s) => !ids.has(s.id) && s.parentId && ids.has(s.parentId));
    if (child) throw new HostError("conflict", `会话「${child.title || "会话"}」是从要删除的会话分出来的，先删除或移走它`);
  }

}
