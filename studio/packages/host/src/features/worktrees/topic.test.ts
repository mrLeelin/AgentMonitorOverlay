import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { enableLeadTree, keepInPlace } from "../../store/lead-tree.js";
import { Store } from "../../store/store.js";
import { leadTreeKey, TASK_WORKTREE_PREFIX } from "../../store/task-worktree.js";
import { rememberDirectWorktree, worktreeId } from "../checkout/registry.js";
import { git } from "../repository/git.js";
import { TaskPlanWorktrees } from "../taskplans/worktrees.js";
import { topicWorktrees, topicChanges } from "./topic.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("../repository/git.js", () => ({ git: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it("uses current management ownership, real checkout paths, direct sessions and pending plans without allocating or scanning other repos", async () => {
  const store = new Store(":memory:");
  try {
    const project = resolve("project"), one = resolve("tree-one"), two = resolve("tree-two"), alias = resolve("alias");
    const ws = store.addWorkspace({ name: "开发", path: project });
    const topic = store.createTopic({ title: "测试" });
    const make = (title: string, lead = false, managerTaskId?: string) => store.createTask({ title, workspaceId: ws.id, topicId: topic.id, lead, managerTaskId });
    const root = make("总主控", true), middle = make("中控", true, root.id), worker = make("执行", false, middle.id);
    const inPlace = make("留在原目录", false, root.id), pending = make("新主控", true), other = make("独立任务");
    const archived = make("旧任务", false, root.id);
    store.updateTask(archived.id, { archivedAt: new Date().toISOString() });
    store.createTask({ title: "专题外", workspaceId: ws.id });
    const baseCommit = "a".repeat(40);
    enableLeadTree(store, root.id);
    enableLeadTree(store, pending.id);
    keepInPlace(store, inPlace.id);
    const spec = { id: "a", workspaceId: ws.id, baseCommit, mode: "sparse" };
    store.setKv(TASK_WORKTREE_PREFIX + leadTreeKey(root.id, ws.id), JSON.stringify({ ...spec, ready: true, target: { id: spec.id, cwd: alias, baseCommit } }));
    store.setKv(TASK_WORKTREE_PREFIX + leadTreeKey(pending.id, ws.id), JSON.stringify({ ...spec, id: "b" }));
    rememberDirectWorktree(store, { checkout: two, directory: two, cwd: two }, ws, other.id, "task");
    const attach = (taskId: string, cwd: string) => store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, cwd });
    attach(other.id, two);
    attach(worker.id, one);
    vi.mocked(realpath).mockImplementation(async path => path === alias ? join(one, "subproject") : String(path));
    const record = (path: string, ref: string) => "worktree " + path + "\0HEAD " + baseCommit + "\0" + ref + "\0\0";
    vi.mocked(git).mockImplementation(async (cwd, args) => {
      if (cwd === project && args[0] === "worktree") return record(project, "branch refs/heads/main") + record(one, "branch refs/heads/feature") + record(two, "detached");
      if (cwd === one && args[0] === "status") return " M 中文.txt\0UU conflict.txt\0";
      throw new Error("unexpected Git read");
    });
    const plans = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => {});
    const load = (detail: string | null) => topicWorktrees(store, topic.id, id => plans.canvasAssignment(id), detail);
    const trees = await load(null);
    expect(trees).toHaveLength(4);
    expect(vi.mocked(git)).toHaveBeenCalledTimes(1);
    expect(trees.find(t => t.path === one)).toEqual({ id: worktreeId(one), workspaceId: ws.id, kind: "tree", branch: "feature", path: one,
      head: baseCommit, mode: "sparse", taskIds: expect.arrayContaining([root.id, middle.id, worker.id]) });
    expect(trees.find(t => t.path === two)).toMatchObject({ kind: "tree", branch: null, mode: "full", taskIds: [other.id] });
    expect(trees.find(t => t.kind === "pending")?.taskIds).toEqual([pending.id]);
    expect(trees.find(t => t.kind === "project")?.taskIds).toEqual([inPlace.id]);
    const details = await load(worktreeId(one));
    expect(details.find(t => t.path === one)?.changes).toEqual({ total: 2, conflicts: 1, files: ["中文.txt", "conflict.txt"] });
    expect(details.find(t => t.path === two)?.changes).toBeUndefined();
    vi.mocked(git).mockRejectedValue(new Error("offline"));
    const failed = await load(null);
    expect(failed.filter(t => t.kind === "tree")).toHaveLength(0);
    expect(failed.some(t => t.kind === "unavailable")).toBe(true);
  } finally { store.close(); }
});

it("counts all files and conflicts while bounding the preview", () => {
  expect(topicChanges("")).toEqual({ total: 0, conflicts: 0, files: [] });
  const many = topicChanges("AA new\0DD old\0UD mine\0DU other\0" + "?? new.txt\0".repeat(60));
  expect(many).toMatchObject({ total: 64, conflicts: 4 });
  expect(many.files).toHaveLength(50);
});
