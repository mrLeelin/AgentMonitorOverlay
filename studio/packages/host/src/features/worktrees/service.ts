import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { inTurn, isCommon, isObjectId, type Id, type Session, type StudioWorktreeEntry, type StudioWorktreeKind, type Workspace } from "@amo-studio/protocol";
import { forEachDispatch } from "../../core/dispatch-queue.js";
import { Feature } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { git } from "../gitreview/git.js";
import { readyToRemove, unityEditorPresent, type ManagedCheckout } from "../taskplans/worktrees.js";
import { removeWorktreeDirectory } from "../sessions/refs-worktree.js";
import { DIRECT_WORKTREE_PREFIX, recordedWorktrees, sessionUsesWorktree, worktreeId, worktreePathKey, type DirectWorktree } from "./registry.js";

type Checkout = { path: string; head: string; branch: string | null; locked: boolean };
type UnityCheckout = { key: string; taskId: Id; source: string; name: string; checkout: string; cwd: string; releasedAt: string | null; busy: boolean };
type Project = Pick<Workspace, "id" | "path" | "name">;
type Registration = { path: string; workspace: Project; taskId?: Id; kind: StudioWorktreeKind; managed?: ManagedCheckout; direct?: DirectWorktree; unity?: UnityCheckout; cwd: string };
type Inspection = { entry: StudioWorktreeEntry; registration: Registration; checkout: Checkout; repo: string };

function contains(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

function parseCheckouts(list: string): Checkout[] {
  return list.split("\0\0").flatMap((record) => {
    const fields = record.split("\0"), path = fields.find((line) => line.startsWith("worktree "))?.slice(9);
    const head = fields.find((line) => line.startsWith("HEAD "))?.slice(5);
    if (!path || !isAbsolute(path) || !isObjectId(head)) return [];
    return [{ path, head, branch: fields.find((line) => line.startsWith("branch "))?.slice(7) ?? null, locked: fields.some((line) => /^(locked|prunable)( |$)/.test(line)) }];
  });
}

function isStudioSibling(primary: string, checkout: string): boolean {
  const prefix = basename(primary) + "-amo-";
  const directory = dirname(checkout), name = basename(directory);
  return basename(checkout) === "worktree" && worktreePathKey(dirname(directory)) === worktreePathKey(dirname(primary)) &&
    name.startsWith(prefix) && /^(?:[A-Za-z0-9]{6}|checkout-[0-9a-f-]{36})$/.test(name.slice(prefix.length));
}

function studioCheckoutAncestor(primary: string, cwd: string): string | null {
  for (let path = cwd; dirname(path) !== path; path = dirname(path)) {
    if (isStudioSibling(primary, path)) return path;
  }
  return null;
}

export class WorktreesFeature extends Feature<"taskPlans" | "teamTasks" | "tasks"> {
  private readonly removing = new Map<Id, string[]>();

  async list(): Promise<StudioWorktreeEntry[]> {
    return (await this.inspect()).map(({ entry }) => entry);
  }

  assertAvailable(path: string | undefined): void {
    if (path && [...this.removing.values()].some((paths) => paths.some((checkout) => contains(checkout, path)))) {
      throw new HostError("conflict", "工作树正在删除，请稍后再打开会话。");
    }
  }

  noteArchivedSession(session: Session, backgroundEndedAt?: string): void {
    if (!session.cwd || !session.archivedAt || session.runtime === "remote" || sessionUsesWorktree(this.store, session)) return;
    const releasedAt = [session.archivedAt, session.endedAt, backgroundEndedAt].filter((value): value is string => !!value).sort().at(-1)!;
    for (const { key, record } of recordedWorktrees(this.store)) {
      if (releasedAt > (record.releasedAt ?? "") && (contains(record.checkout, session.cwd) || contains(record.cwd, session.cwd))) {
        this.store.setKv(key, JSON.stringify({ ...record, releasedAt }));
      }
    }
  }

  async remove(id: Id): Promise<{ ok: true }> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new HostError("not_found", "找不到这棵工作树。");
    const initial = (await this.inspect()).find(({ entry }) => entry.id === id);
    if (!initial) throw new HostError("not_found", "工作树已不存在，请刷新列表。");
    if (this.removing.has(id)) throw new HostError("conflict", "工作树正在删除，请稍后刷新。");
    if (initial.entry.state !== "ready") throw new HostError("conflict", initial.entry.reason);
    this.removing.set(id, [initial.checkout.path, initial.registration.cwd]);
    try {
      const current = (await this.inspect(id)).find(({ entry }) => entry.id === id);
      if (!current || current.entry.head !== initial.entry.head || current.entry.state !== "ready") {
        throw new HostError("conflict", current && current.entry.state !== "ready" ? current.entry.reason : "工作树已变化，请刷新后确认。");
      }
      const { registration, checkout, repo } = current;
      const plane = registration.managed?.kind === "plane" ? this.f.teamTasks.planeBots.worktreeReclamation(registration.managed.taskId) : undefined;
      if (registration.managed?.kind === "plane") {
        if (!plane) throw new HostError("conflict", "Plane 工单的归档或接入状态已变化。");
        await this.f.taskPlans.worktrees.reclaimPlaneExecution(plane.scope, plane.result, plane.eligible, registration.managed.key);
      } else {
        const remove = async () => {
          const canonical = await this.validateCheckout(repo, checkout.path);
          const head = (await git(canonical, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
          const occupied = await this.occupancy(registration, checkout.path);
          if (occupied.occupants.length) throw new HostError("conflict", "工作树正在使用，请先结束占用。");
          if (head !== checkout.head || !readyToRemove(canonical, head, false) || unityEditorPresent(registration.cwd)) {
            throw new HostError("conflict", "工作树的提交、Git 状态或 Unity 占用已变化，请刷新后确认。");
          }
          await git(repo, ["worktree", "remove", "--", canonical], undefined, 180_000);
          if (registration.direct) {
            await removeWorktreeDirectory(registration.direct.directory, registration.direct.storage).catch(() => undefined);
          }
          this.store.deleteKv(DIRECT_WORKTREE_PREFIX + id);
        };
        if (registration.managed) await this.f.taskPlans.worktrees.removeManagedCheckout(registration.managed, checkout.head, remove);
        else if (registration.unity) await this.f.teamTasks.planeBots.unityReviews.removeWorktree(registration.unity.key, remove);
        else await remove();
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError("conflict", `无法删除工作树：${error instanceof Error ? error.message : String(error)}`);
    } finally { this.removing.delete(id); }
  }

  private async validateCheckout(repo: string, checkout: string): Promise<string> {
    const canonical = await realpath(checkout);
    if (worktreePathKey(checkout) !== worktreePathKey(canonical)) throw new HostError("conflict", "工作树目录已改为指向其他路径。");
    const [source, target, root, admin] = await Promise.all([
      git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--show-toplevel"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--absolute-git-dir"]).then((out) => realpath(out.trim())),
    ]);
    const projects = await Promise.all(this.store.listWorkspaces().map((workspace) => realpath(workspace.path).catch(() => workspace.path)));
    if (worktreePathKey(source) !== worktreePathKey(target) || worktreePathKey(admin) === worktreePathKey(source) ||
        worktreePathKey(root) !== worktreePathKey(canonical) || projects.some((path) => contains(canonical, path))) {
      throw new HostError("conflict", "找不到安全匹配的独立 Git 工作树，或该目录仍是已登记项目。");
    }
    return canonical;
  }

  private async inspect(removing?: Id): Promise<Inspection[]> {
    const workspaces = this.store.listWorkspaces().filter((workspace) => !isCommon(workspace));
    const byId = new Map<Id, Project>(workspaces.map((workspace) => [workspace.id, workspace]));
    const managed = this.f.taskPlans.worktrees.managedCheckouts();
    const direct = recordedWorktrees(this.store).map(({ record }) => record);
    const releaseDates = new Map(direct.map((entry) => [worktreePathKey(entry.checkout), entry.releasedAt]));
    for (const entry of direct) {
      if (!byId.has(entry.workspaceId) && entry.projectPath) byId.set(entry.workspaceId, { id: entry.workspaceId, path: entry.projectPath, name: entry.projectName });
    }
    const unity = this.f.teamTasks.planeBots.unityReviews.worktreeCheckouts();
    const sessions = this.store.listSessions().filter((session) => session.cwd && session.runtime !== "remote");
    const known: Registration[] = [];
    for (const entry of managed) {
      const workspace = byId.get(entry.workspaceId);
      if (workspace) known.push({ path: entry.cwd, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: entry.kind, managed: entry });
    }
    for (const entry of direct) {
      const workspace = entry.projectPath ? { id: entry.workspaceId, path: entry.projectPath, name: entry.projectName } : byId.get(entry.workspaceId);
      if (workspace) known.push({ path: entry.checkout, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: entry.kind, direct: entry });
    }
    for (const entry of unity) {
      const task = this.store.getTask(entry.taskId);
      const workspace = (task && byId.get(task.workspaceId)) ?? workspaces.find((project) => worktreePathKey(project.path) === worktreePathKey(entry.source));
      if (workspace) known.push({ path: entry.checkout, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: "unity", unity: entry });
    }

    const resolved = new Map<string, Promise<string | null>>();
    const physical = (path: string) => {
      let pending = resolved.get(path);
      if (!pending) { pending = realpath(path).catch(() => null); resolved.set(path, pending); }
      return pending;
    };
    const [registrations, sessionPaths, projectPaths] = await Promise.all([
      Promise.all(known.map(async (entry) => ({ entry, path: await physical(entry.path) }))),
      Promise.all(sessions.map(async (session) => ({ session, path: await physical(session.cwd!) }))),
      Promise.all(workspaces.map(async (workspace) => await physical(workspace.path) ?? workspace.path)),
    ]);
    const repos = new Map<string, { primary: string; entries: Checkout[]; workspaceIds: Set<Id> }>();
    const sourceProjects = new Map([...byId.values(), ...known.map((row) => row.workspace)].map((workspace) => [`${workspace.id}:${worktreePathKey(workspace.path)}`, workspace]));
    await forEachDispatch([...sourceProjects.values()], async (workspace) => {
      const entries = parseCheckouts(await git(workspace.path, ["worktree", "list", "--porcelain", "-z"]).catch(() => ""));
      const first = entries[0];
      if (!first) return;
      const root = await physical(first.path);
      if (!root) return;
      const key = worktreePathKey(root);
      const existing = repos.get(key);
      if (existing) existing.workspaceIds.add(workspace.id);
      else repos.set(key, { primary: root, entries: entries.slice(1), workspaceIds: new Set([workspace.id]) });
    });

    const result: Inspection[] = [];
    const rows = [...repos.values()].flatMap((repo) => repo.entries.map((checkout) => ({ repo, checkout })));
    await forEachDispatch(rows, async ({ repo, checkout }) => {
      const path = await physical(checkout.path);
      if (!path) return;
      const id = worktreeId(path);
      const users = sessionPaths.filter((entry) => entry.path && contains(path, entry.path)).map((entry) => entry.session);
      const match = registrations.find((row) => {
        if (!row.path || !repo.workspaceIds.has(row.entry.workspace.id)) return false;
        const managed = row.entry.managed;
        if (!managed) return worktreePathKey(row.entry.path) === worktreePathKey(path);
        const registered = managed.storage?.directory ?? join(dirname(repo.primary), `${basename(repo.primary)}-amo-${managed.id}`);
        return contains(path, row.path) && worktreePathKey(join(registered, "worktree")) === worktreePathKey(path);
      })?.entry;
      // Old standalone checkouts predate registration. Match the Host's directory pattern and an explicit session cwd.
      const legacy = users.find((session) => repo.workspaceIds.has(session.workspaceId));
      const workspace = legacy && byId.get(legacy.workspaceId);
      const alias = legacy && studioCheckoutAncestor(repo.primary, legacy.cwd!);
      const ownAlias = alias && await physical(alias);
      const inferred: Registration | undefined = workspace && legacy && (isStudioSibling(repo.primary, path) || !!ownAlias && worktreePathKey(ownAlias) === worktreePathKey(path))
        ? { path, cwd: legacy.cwd!, workspace, taskId: legacy.taskId ?? undefined, kind: legacy.kind === "fork" ? "fork" as const : "task" as const } : undefined;
      const registration = match ?? inferred;
      if (!registration) return;
      const actual = { ...checkout, path };
      const occupancy = await this.occupancy(registration, path, users);
      const locked = (this.removing.has(id) && removing !== id) || registration.managed?.busy || registration.unity?.busy;
      if (locked) occupancy.occupants.push({ name: "工作树", status: "正在准备、验收或回收" });
      const plane = registration.managed?.kind === "plane" ? this.f.teamTasks.planeBots.worktreeReclamation(registration.managed.taskId) : undefined;
      const canReclaim = !!(plane && registration.managed && this.f.taskPlans.worktrees.canReclaimPlaneCheckout(plane.scope, plane.result, registration.managed.key, checkout.head));
      const guard = await this.gitState(registration, actual, repo.primary, projectPaths, occupancy.occupants.length > 0, canReclaim);
      const task = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
      const branch = checkout.branch?.replace(/^refs\/heads\//, "") ?? null;
      const name = registration.unity?.name ?? task?.title ?? legacy?.title ?? basename(dirname(path));
      result.push({ registration, checkout: actual, repo: repo.primary, entry: { id, kind: registration.kind, name, workspaceId: registration.workspace.id,
        workspace: registration.workspace.name, owner: task?.title ?? legacy?.title ?? registration.workspace.name, path, branch, head: checkout.head,
        ...guard, occupants: occupancy.occupants, releasedAt: guard.state === "using" ? null :
          [occupancy.releasedAt, releaseDates.get(worktreePathKey(path))].filter(Boolean).sort().at(-1) ?? null,
        reclaimAt: guard.state === "ready" ? plane?.reclaimAt ?? null : null } });
    });
    return result.sort((a, b) => a.entry.workspace.localeCompare(b.entry.workspace) || a.entry.name.localeCompare(b.entry.name));
  }

  private async occupancy(registration: Registration, checkout: string, known?: Session[]) {
    const sessions = known ?? (await Promise.all(this.store.listSessions().filter((session) => session.cwd && session.runtime !== "remote")
      .map(async (session) => ({ session, path: await realpath(session.cwd!).catch(() => session.cwd!) }))))
      .filter(({ path }) => contains(checkout, path)).map(({ session }) => session);
    const occupants = sessions.filter((session) => sessionUsesWorktree(this.store, session)).map((session) => ({
      name: session.title || "会话", status: session.writer.startsWith("terminal-") ? "终端占用" : inTurn(session.status) ? "会话运行中" :
        session.archivedAt ? "后台工作运行中" : "会话未归档",
    }));
    const managed = registration.managed;
    const owner = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
    const members = managed ? this.f.taskPlans.worktrees.checkoutMembers(managed.key) : owner ? [owner] : [];
    for (const task of members) {
      if (this.f.tasks.hasStartingSession(task.id)) occupants.push({ name: task.title, status: "会话正在启动" });
      else if (managed && !task.archivedAt && !occupants.some(({ name }) => name === task.title)) occupants.push({ name: task.title, status: "任务仍使用这棵工作树" });
    }
    if (unityEditorPresent(registration.cwd)) occupants.push({ name: "Unity Editor", status: "编辑器占用" });
    const releasedAt = [...sessions.flatMap((session) => session.archivedAt ? [session.archivedAt, session.endedAt] : []),
      ...(managed ? members.map((task) => task.archivedAt) : []), registration.unity?.releasedAt]
      .filter((value): value is string => !!value).sort().at(-1) ?? null;
    return { occupants, releasedAt };
  }

  private async gitState(registration: Registration, checkout: Checkout, repo: string, projects: string[], occupied: boolean, planeEligible: boolean): Promise<Pick<StudioWorktreeEntry, "state" | "reason">> {
    if (occupied) return { state: "using", reason: "会话、终端或验收仍在使用这棵工作树。" };
    if (checkout.locked || projects.some((path) => contains(checkout.path, path))) return { state: "blocked", reason: "工作树已锁定，或目录仍登记为项目。" };
    if (registration.managed && !registration.managed.ready) return { state: "blocked", reason: "工作树尚未分配完成。" };
    const status = await git(checkout.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none"]).catch(() => null);
    if (status === null) return { state: "blocked", reason: "无法读取 Git 状态。" };
    if (status) return { state: "dirty", reason: "目录有未提交或未跟踪的文件（包含被忽略的本地文件）。" };
    if (registration.kind === "plane") return planeEligible ? { state: "ready", reason: "工单已归档且交付已接入本地分支。" }
      : { state: "unmerged", reason: "工单尚未归档或当前交付尚未接入本地分支。" };
    const refs = await git(repo, ["for-each-ref", "--contains", checkout.head, "--format=%(refname)", "refs/heads", "refs/remotes"]).catch(() => "");
    if (!refs.trim().split(/\r?\n/).some((ref) => ref && ref !== checkout.branch)) return { state: "unmerged", reason: "未找到包含当前提交的其他本地分支或远端跟踪分支。" };
    return { state: "ready", reason: "当前无占用和本地改动，提交由其他分支保留。" };
  }
}
