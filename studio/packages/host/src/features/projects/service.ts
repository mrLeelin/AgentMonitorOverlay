import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { CanvasDoc, Id, Task, Workspace } from "@amo-studio/protocol";
import { isCommon } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";
import { forkGitOptions } from "../sessions/fork-worktree.js";
import { liveBotExists, setWorkspaceAllowedBots, WORKSPACE_ALLOWED_BOTS_MAX } from "../../store/workspace-bots.js";

/** Projects (workspaces): registering, archiving and removing them. */
export class ProjectsFeature extends Feature<"tasks"> {
  async gitOptions(id: Id) {
    const workspace = this.requireLiveWorkspace(id);
    return { git: isCommon(workspace) ? null : await forkGitOptions(workspace.path) };
  }

  addWorkspace(input: { path: string; name?: string }): Workspace {
    if (!input.path?.trim()) throw new HostError("bad_request", "path is required");
    const path = resolve(input.path.trim());
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new HostError("bad_request", `not a directory: ${path}`);
    const known = this.store.findWorkspaceByPath(path);
    if (known?.archivedAt) throw new HostError("conflict", `这个文件夹是已归档的项目「${known.name}」，到 设置 → 数据管理 里恢复它`);
    if (known) throw new HostError("conflict", `workspace already registered: ${path}`);
    const ws = this.store.addWorkspace({ path, name: input.name?.trim() || basename(path) || path });
    this.publish({ type: "workspace.upserted", workspace: ws });
    return ws;
  }

  /** 编辑项目: the name shown in Studio (the folder is not renamed) and a note on the project, both optional. */
  updateWorkspace(id: Id, patch: { name?: unknown; description?: unknown; allowedBotIds?: unknown }): Workspace {
    const ws = this.requireWorkspace(id);
    if (isCommon(ws)) throw new HostError("conflict", "the common space cannot be edited here");
    const clean: { name?: string; description?: string } = {};
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim()) throw new HostError("bad_request", "name must be a non-empty string");
      if (patch.name.trim().length > 80) throw new HostError("bad_request", "name is too long (80 at most)");
      clean.name = patch.name.trim();
    }
    if (patch.description !== undefined) {
      if (typeof patch.description !== "string") throw new HostError("bad_request", "description must be a string");
      if (patch.description.length > 2000) throw new HostError("bad_request", "description is too long (2000 at most)");
      clean.description = patch.description.trim();
    }
    const allowedBotIds = patch.allowedBotIds === undefined ? undefined : this.checkAllowedBots(patch.allowedBotIds);
    if (allowedBotIds) setWorkspaceAllowedBots(this.store, id, allowedBotIds);
    const workspace = this.store.updateWorkspace(id, clean);
    this.publish({ type: "workspace.upserted", workspace });
    return workspace;
  }

  /** 可接卡的 Bot: an empty list means every Bot may hold the project's cards. Ids must name Bots that exist (not deleted). */
  private checkAllowedBots(raw: unknown): Id[] {
    if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) throw new HostError("bad_request", "allowedBotIds must be an array of Bot ids");
    const ids = [...new Set(raw as string[])];
    if (ids.length > WORKSPACE_ALLOWED_BOTS_MAX) throw new HostError("bad_request", `allowedBotIds is too long (${WORKSPACE_ALLOWED_BOTS_MAX} at most)`);
    const missing = ids.filter((botId) => !liveBotExists(this.store, botId));
    if (missing.length) throw new HostError("bad_request", `no such Bot: ${missing.join(", ")}`);
    return ids;
  }

  /**
   * Archives the project: it leaves every list, its tasks are archived with their sessions, and so are topic sessions
   * that run in it. Restoring brings back what was archived with it.
   */
  async archiveWorkspace(id: Id): Promise<{ workspace: Workspace; tasks: Task[] }> {
    const ws = this.requireWorkspace(id);
    if (isCommon(ws)) throw new HostError("conflict", "the common space cannot be archived");
    if (ws.archivedAt) return { workspace: ws, tasks: [] };
    const members = this.store.listTasks().filter((x) => x.workspaceId === id && !x.archivedAt);
    const together = new Set(members.map((t) => t.id));
    for (const t of members) this.f.tasks.checkArchive(t.id, together);
    const workspace = this.store.setWorkspaceArchived(id, new Date().toISOString());
    this.publish({ type: "workspace.upserted", workspace });
    const tasks: Task[] = [];
    const depth = (t: Task) => { const seen = new Set<string>(); let next = t; while (next.managerTaskId && !seen.has(next.id)) { seen.add(next.id); next = this.store.getTask(next.managerTaskId) ?? next; } return seen.size; };
    for (const t of members.sort((a, b) => depth(b) - depth(a))) tasks.push(await this.f.tasks.archiveTask(t.id));
    await this.f.tasks.archiveSessions(this.store.listSessions().filter((s) => s.topicId && s.workspaceId === id));
    return { workspace: this.store.getWorkspace(id)!, tasks };
  }

  async unarchiveWorkspace(id: Id): Promise<{ workspace: Workspace; tasks: Task[] }> {
    const ws = this.requireWorkspace(id);
    if (!ws.archivedAt) return { workspace: ws, tasks: [] };
    const since = ws.archivedAt;
    const restoring = this.store.listTasks().filter((x) => x.workspaceId === id && x.archivedAt && x.archivedAt >= since && !(x.topicId && this.store.getTopic(x.topicId)?.archivedAt));
    const restoringIds = new Set(restoring.map((t) => t.id));
    for (const t of restoring) {
      const seen = new Set<string>([t.id]);
      let parentId = t.managerTaskId;
      while (parentId) {
        const parent = this.store.getTask(parentId);
        if (!parent || !parent.lead || parent.remote || seen.has(parentId) || (parent.archivedAt && !restoringIds.has(parentId))) throw new HostError("conflict", "请先恢复其他项目中的直属主控，再恢复此项目。");
        seen.add(parentId);
        parentId = parent.managerTaskId;
      }
    }
    const workspace = this.store.setWorkspaceArchived(id, null);
    this.publish({ type: "workspace.upserted", workspace });
    const tasks: Task[] = [];
    const pending = [...restoring];
    while (pending.length) {
      const index = pending.findIndex((t) => !t.managerTaskId || !this.store.getTask(t.managerTaskId)?.archivedAt);
      if (index < 0) throw new HostError("conflict", "请先恢复其他项目中的直属主控，再恢复这些任务。");
      tasks.push(await this.f.tasks.unarchiveTask(pending.splice(index, 1)[0]!.id));
    }
    const topicSessions = this.store.listSessions().filter((s) => s.topicId && s.workspaceId === id && !this.store.getTopic(s.topicId)?.archivedAt);
    await this.f.tasks.unarchiveSessions(topicSessions, since);
    return { workspace: this.store.getWorkspace(id)!, tasks };
  }

  removeWorkspace(id: Id): void {
    const ws = this.store.getWorkspace(id);
    if (!ws) throw new HostError("not_found", `workspace ${id} not found`);
    if (isCommon(ws)) throw new HostError("conflict", "the common space cannot be removed");
    try {
      this.store.removeWorkspace(id);
    } catch (err) {
      throw new HostError("conflict", (err as Error).message);
    }
    this.publish({ type: "workspace.removed", workspaceId: id });
    this.dropHints(id);
  }

  /** Todos, topics and canvas groups only point at a workspace as a hint; drop the hint rather than leave it dangling. */
  dropHints(id: Id): void {
    for (const todo of this.store.listTodos().filter((t) => t.workspaceId === id)) {
      const next = { ...todo, workspaceId: null };
      this.store.putTodo(next);
      this.publish({ type: "todo.upserted", todo: next });
    }
    for (const topic of this.store.listTopics()) {
      if (topic.workspaceIds.includes(id)) this.publish({ type: "topic.upserted", topic: this.store.updateTopic(topic.id, { workspaceIds: topic.workspaceIds.filter((w) => w !== id) }) });
      const canvas = this.store.getCanvas(topic.id);
      if (!canvas?.groups.some((g) => g.workspaceId === id)) continue;
      const next: CanvasDoc = {
        ...canvas,
        version: canvas.version + 1,
        groups: canvas.groups.map((g) => (g.workspaceId === id ? { ...g, workspaceId: null } : g)),
        updatedAt: new Date().toISOString(),
      };
      this.store.putCanvas(next);
      this.publish({ type: "canvas.updated", canvas: next });
    }
  }
}
