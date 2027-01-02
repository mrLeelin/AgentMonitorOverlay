import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectWorkspaces, type CanvasDoc, type ModelProfile, type Session, type Task } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { EDITOR_STATE, RESOURCE_HISTORY, UNITY_RETENTION, UNITY_REVIEWS } from "../../store/verification-keys.js";
import { ORDER_JOBS, TEAM_SETTINGS, ORDER_TREES, TEAM_BOARD, TEAM_CHAT } from "../../store/work-order-keys.js";

// 设置 → 数据管理 and archived projects (2026-10-14).

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

let root: string;
let servers: FakeServers;
let store: Store;
let host: HostService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-data-"));
  for (const dir of ["alpha", "beta"]) mkdirSync(join(root, dir));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
});

afterEach(async () => {
  host?.data.stop();
  vi.useRealTimers();
  store?.close();
  await servers?.close();
  removeTempDir(root);
});

function session(owner: { taskId?: string; topicId?: string }, workspaceId: string, title: string, parentId: string | null = null): Session {
  return store.createSession({
    taskId: owner.taskId ?? null,
    topicId: owner.topicId ?? null,
    parentId,
    kind: parentId ? "fork" : "main",
    runtime: "codex",
    profileId: "p-ds",
    workspaceId,
    title,
    status: "idle",
    writer: "workbench",
    runtimeRef: null,
  });
}

function say(sessionId: string, text: string): void {
  store.appendItem({ id: `i-${sessionId}-${text}`, sessionId, type: "user", text, createdAt: new Date().toISOString() } as never);
}

async function setup() {
  const alpha = host.projects.addWorkspace({ path: join(root, "alpha") });
  const beta = host.projects.addWorkspace({ path: join(root, "beta") });
  const topic = host.topics.createTopic({ title: "数值" });
  const t1 = (await host.tasks.createTask({ title: "掉落表", workspaceId: alpha.id, topicId: topic.id })).task;
  const t2 = (await host.tasks.createTask({ title: "导入重试", workspaceId: alpha.id })).task;
  const t3 = (await host.tasks.createTask({ title: "别的项目", workspaceId: beta.id })).task;
  const s1 = session({ taskId: t1.id }, alpha.id, "掉落");
  const s1f = session({ taskId: t1.id }, alpha.id, "掉落分支", s1.id);
  const s2 = session({ taskId: t2.id }, alpha.id, "导入");
  const s3 = session({ taskId: t3.id }, beta.id, "beta");
  const st = session({ topicId: topic.id }, alpha.id, "专题会话");
  return { alpha, beta, topic, t1, t2, t3, s1, s1f, s2, s3, st };
}

const task = (id: string): Task | undefined => store.getTask(id);

describe("archived task retention", () => {
  const day = 86_400_000;

  it("defaults to seven days and rejects unsupported values without changing the setting", () => {
    expect(host.data.retention().taskRetentionDays).toBe(7);
    for (const bad of [undefined, "1", 0, 2, 30, false]) expect(() => host.data.setRetention(bad)).toThrow();
    expect(host.data.retention().taskRetentionDays).toBe(7);
  });

  it.each([1, 3, 5, 7] as const)("deletes at the %i day boundary, including its sessions, but retains live tasks", async (days) => {
    const x = await setup();
    await host.tasks.archiveTask(x.t3.id);
    const at = Date.parse(task(x.t3.id)!.archivedAt!);
    host.data.setRetention(days);
    expect(host.data.cleanupExpiredTasks(at + days * day - 1)).toEqual([]);
    expect(host.data.cleanupExpiredTasks(at + days * day)).toEqual([x.t3.id]);
    expect(store.getSession(x.s3.id)).toBeUndefined();
    expect(task(x.t1.id)).toBeDefined();
    expect(existsSync(join(root, "beta"))).toBe(true);
  });

  it("persists disabled cleanup and applies a changed period to existing archives", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t3.id);
    const at = Date.parse(task(x.t3.id)!.archivedAt!);
    host.data.setRetention(null);
    const fresh = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    expect(fresh.data.retention().taskRetentionDays).toBeNull();
    expect(fresh.data.cleanupExpiredTasks(at + 100 * day)).toEqual([]);
    fresh.data.setRetention(1);
    expect(fresh.data.cleanupExpiredTasks(at + day)).toEqual([x.t3.id]);
  });

  it("retains restored tasks and restarts the clock when archived again", async () => {
    const x = await setup();
    vi.useFakeTimers();
    const at = Date.now();
    await host.tasks.archiveTask(x.t3.id);
    await host.tasks.unarchiveTask(x.t3.id);
    expect(host.data.cleanupExpiredTasks(at + 10 * day)).toEqual([]);
    vi.setSystemTime(at + 10 * day);
    await host.tasks.archiveTask(x.t3.id);
    expect(host.data.cleanupExpiredTasks(at + 16 * day)).toEqual([]);
    expect(host.data.cleanupExpiredTasks(at + 17 * day)).toEqual([x.t3.id]);
  });

  it("checks hidden tasks under archived owners without deleting the project or topic", async () => {
    const x = await setup();
    await host.projects.archiveWorkspace(x.beta.id);
    const at = Date.parse(task(x.t3.id)!.archivedAt!);
    expect(host.data.cleanupExpiredTasks(at + 7 * day)).toEqual([x.t3.id]);
    expect(store.getWorkspace(x.beta.id)).toBeDefined();
    expect(store.getTopic(x.topic.id)).toBeDefined();
  });

  it("skips a restored session and continues cleaning other expired tasks", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t2.id);
    await host.tasks.archiveTask(x.t3.id);
    store.db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(x.s2.id);
    expect(host.data.cleanupExpiredTasks(Date.now() + 8 * day)).toEqual([x.t3.id]);
    expect(task(x.t2.id)).toBeDefined();
  });

  it("sweeps on startup and every minute, and stops its timer", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t3.id);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 8 * day);
    host.data.start();
    expect(task(x.t3.id)).toBeUndefined();
    const sweep = vi.spyOn(host.data, "cleanupExpiredTasks");
    host.data.start();
    vi.advanceTimersByTime(60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    host.data.stop();
    vi.advanceTimersByTime(60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("keeps a manager while any retained task still belongs to it", async () => {
    const x = await setup();
    const manager = store.createTask({ title: "主控", workspaceId: x.alpha.id, lead: true });
    host.tasks.setManager(x.t2.id, manager.id);
    const at = new Date().toISOString();
    store.updateTask(manager.id, { archivedAt: at });
    expect(host.data.cleanupExpiredTasks(Date.parse(at) + 8 * day)).toEqual([]);
    expect(task(manager.id)).toBeDefined();
    expect(task(x.t2.id)?.managerTaskId).toBe(manager.id);
  });
});

describe("filed task image cleanup", () => {
  it("keeps shared first-message images and deletes them after the last task is purged", async () => {
    const x = await setup();
    const image = host.attachments.save(PNG, { name: "rider.png", mime: "image/png" });
    const archived = (await host.tasks.createTask({ workspaceId: x.alpha.id, firstMessage: { text: "对比图片", attachments: [image.id] } })).task;
    const live = (await host.tasks.createTask({ workspaceId: x.alpha.id, firstMessage: { text: "还要看这张图", attachments: [image.id] } })).task;
    await host.tasks.archiveTask(archived.id);

    expect(host.data.preview("task", archived.id)).toMatchObject({ attachments: 1 });
    host.data.purge("task", archived.id);
    expect(existsSync(image.path)).toBe(true);

    await host.tasks.archiveTask(live.id);
    host.data.purge("task", live.id);
    expect(existsSync(image.path)).toBe(false);
  });
});

describe("archived projects", () => {
  it("take their tasks and topic sessions along, leave every list, and come back with what went with them", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t2.id);
    const before = store.getTask(x.t2.id)!.archivedAt!;

    const { workspace, tasks } = await host.projects.archiveWorkspace(x.alpha.id);
    expect(workspace.archivedAt).toBeTruthy();
    expect(tasks.map((t) => t.id)).toEqual([x.t1.id]);
    expect(store.getSession(x.s1f.id)!.archivedAt).toBeTruthy();
    expect(store.getSession(x.st.id)!.archivedAt).toBeTruthy();
    expect(task(x.t3.id)!.archivedAt).toBeNull();
    expect(projectWorkspaces(store.listWorkspaces()).map((w) => w.name)).toEqual(["beta"]);
    await expect(host.tasks.createTask({ title: "新", workspaceId: x.alpha.id })).rejects.toMatchObject({ code: "read_only" });
    expect(() => host.projects.addWorkspace({ path: join(root, "alpha") })).toThrow(/已归档的项目/);
    await expect(host.projects.archiveWorkspace(host.commonWorkspace().id)).rejects.toMatchObject({ code: "conflict" });

    // The topic itself is not archived, so its session comes back; the task archived before stays archived.
    await host.projects.unarchiveWorkspace(x.alpha.id);
    expect(store.getWorkspace(x.alpha.id)!.archivedAt).toBeUndefined();
    expect(task(x.t1.id)!.archivedAt).toBeNull();
    expect(store.getSession(x.s1f.id)!.archivedAt).toBeNull();
    expect(store.getSession(x.st.id)!.archivedAt).toBeNull();
    expect(task(x.t2.id)!.archivedAt).toBe(before);
  });
});

describe("数据管理", () => {
  it("scans only once per batch and preserves references added or edited between pages", async () => {
    const x = await setup();
    const images = Array.from({ length: 12 }, () => host.attachments.save(PNG, { mime: "image/png" }));
    say(x.s1.id, images.map(a => a.id).join(" "));
    store.transaction(() => { for (let i = 0; i < 510; i++) say(x.s2.id, String(i)); });
    await host.tasks.archiveTask(x.t1.id);
    const scans = vi.spyOn(store, "unreferencedAttachments");
    const counts = vi.spyOn(store, "countItems");
    const result = host.data.batch(host.data.archived(), true);
    await Promise.resolve();
    expect(scans).toHaveBeenCalledTimes(1);
    expect(store.db.prepare("SELECT name FROM sqlite_temp_master WHERE name='purge_insert'").get()).toBeDefined();
    say(x.s2.id, images[0]!.id);
    store.db.prepare("UPDATE items SET body = json_set(body, '$.text', ?) WHERE session_id = ? AND seq = 1").run(images[1]!.id, x.s2.id);
    store.updateTask(x.t3.id, { firstMessageAttachments: [images[2]!.id] });
    store.setKv("scratchpad", images[3]!.id);
    expect(await result).toMatchObject({ attachments: 8 });
    expect(counts).toHaveBeenCalledTimes(1);
    expect(images.map(a => existsSync(a.path))).toEqual(images.map((_, i) => i < 4));
    expect(store.db.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'purge_%'").all()).toEqual([]);
    expect(store.getKv("data:pending-attachments")).toBeUndefined();
  });

  it("recovers committed attachment work on startup even if automatic retention is disabled", async () => {
    const x = await setup();
    const image = host.attachments.save(PNG, { mime: "image/png" });
    say(x.s1.id, image.id);
    await host.tasks.archiveTask(x.t1.id);
    host.data.cleanupExpiredTasks(Date.now() + 8 * 86_400_000);
    expect(store.getKv("data:pending-attachments")?.value).toContain(image.id);
    host.data.setRetention(null);
    host.data.start();
    await vi.waitFor(() => expect(existsSync(image.path)).toBe(false));
    expect(store.getKv("data:pending-attachments")).toBeUndefined();
  });

  it("batch previews deduplicate overlapping owners and delete the union without touching live data", async () => {
    const x = await setup();
    await host.topics.archiveTopic(x.topic.id);
    await host.projects.archiveWorkspace(x.alpha.id);
    const entries = host.data.archived();
    const preview = host.data.batch([...entries, ...entries], false);
    expect(preview).toMatchObject({ workspaces: 1, topics: 1, tasks: 2, sessions: 4 });
    expect(store.getTask(x.t1.id)).toBeDefined();
    expect(await host.data.batch(entries, true)).toEqual(preview);
    expect(host.data.archived()).toEqual([]);
    expect(store.getTask(x.t3.id)).toBeDefined();
    expect(store.getSession(x.s3.id)).toBeDefined();
    expect(existsSync(join(root, "alpha"))).toBe(true);
  });

  it("batch removes archived managers and their managed tasks together", async () => {
    const x = await setup();
    const manager = store.createTask({ title: "主控", workspaceId: x.alpha.id, lead: true });
    const child = store.createTask({ title: "执行", workspaceId: x.beta.id, managerTaskId: manager.id });
    for (const t of [manager, child]) store.updateTask(t.id, { archivedAt: new Date().toISOString() });
    expect((await host.data.batch(host.data.archived(), true)).tasks).toBe(2);
    expect(store.getTask(manager.id)).toBeUndefined();
    expect(store.getTask(child.id)).toBeUndefined();
  });

  it("batch revalidates after preview and refuses the entire deletion when an entry was restored", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t2.id);
    await host.tasks.archiveTask(x.t3.id);
    const entries = host.data.archived();
    expect(host.data.batch(entries, false).tasks).toBe(2);
    await host.tasks.unarchiveTask(x.t3.id);
    expect(() => host.data.batch(entries, true)).toThrow(/已归档/);
    expect(store.getTask(x.t2.id)).toBeDefined();
    expect(store.getTask(x.t3.id)).toBeDefined();
  });

  it("batch refuses all entries if live dependencies remain and rejects malformed input", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t2.id);
    await host.tasks.archiveTask(x.t3.id);
    store.db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(x.s3.id);
    expect(() => host.data.batch(host.data.archived(), true)).toThrow(/还没归档/);
    expect(store.getTask(x.t2.id)).toBeDefined();
    for (const entries of [null, [], [null], [{ kind: "nope", id: "x" }]]) expect(() => host.data.batch(entries, true)).toThrow();
  });

  it("lists archived things at the top of what would go with them", async () => {
    const x = await setup();
    await host.tasks.archiveTask(x.t3.id);
    await host.sessions.archive(x.s2.id);
    await host.topics.archiveTopic(x.topic.id);
    const list = host.data.archived();
    expect(list.map((e) => `${e.kind}:${e.title}`).sort()).toEqual(["session:导入", "task:别的项目", "topic:数值"]);
    expect(list.find((e) => e.kind === "task")!.context).toBe("项目 beta");
    expect(list.find((e) => e.kind === "session")!.context).toBe("任务 导入重试");
  });

  it("purges only the archived task's work-order and verification records, preserving other tasks and shared state", async () => {
    const { t1, t2 } = await setup();
    await host.tasks.archiveTask(t1.id);
    const removed: string[] = [];
    const retained: string[] = [];
    const registered=[...ORDER_JOBS,...TEAM_SETTINGS,...ORDER_TREES,...TEAM_BOARD,...TEAM_CHAT,...RESOURCE_HISTORY,...EDITOR_STATE,...UNITY_RETENTION,...UNITY_REVIEWS];
    for (const { key, scope } of registered) {
      if (scope === "task") {
        removed.push(key + t1.id);
        retained.push(key + t2.id);
      } else {
        // A global per-channel key may end with the same string as a task id.
        retained.push(key.endsWith(":") ? key + t1.id : key);
      }
    }
    for (const key of [...removed, ...retained]) store.setKv(key, JSON.stringify({ key }));
    expect(removed).toHaveLength(7);
    expect(new Set(retained).size).toBe(registered.length);
    expect(retained).toEqual(expect.arrayContaining(["unity.acceptance.self-test", "unity.acceptance.storage", "unity.acceptance.settings", "unity.acceptance.standby", "unity.acceptance.paused", "unity.acceptance.snapshots"]));
    host.data.purge("task", t1.id);
    expect(task(t1.id)).toBeUndefined();
    expect(task(t2.id)).toBeDefined();
    for (const key of removed) expect(store.getKv(key), key).toBeUndefined();
    for (const key of retained) expect(store.getKv(key)?.value, key).toBe(JSON.stringify({ key }));
  });

  it("deletes an archived task with its sessions, records, cards and images, and nothing else", async () => {
    const x = await setup();
    const used = host.attachments.save(PNG, { mime: "image/png" });
    const shared = host.attachments.save(PNG, { mime: "image/png" });
    say(x.s1.id, `看图 ${used.id} ${shared.id}`);
    say(x.s1f.id, "分支里");
    say(x.s3.id, `也用了 ${shared.id}`);
    store.addTaskNote({ id: "n1", taskId: x.t1.id, sessionId: x.s1.id, kind: "progress", text: "进度", createdAt: new Date().toISOString() } as never);
    store.putTodo({ id: "todo1", text: "做掉落表", done: false, workspaceId: x.alpha.id, taskId: x.t1.id, createdAt: new Date().toISOString() });
    // A reference card to it on another topic's canvas, with a dependency.
    const other = host.topics.createTopic({ title: "别处" });
    const canvas: CanvasDoc = {
      id: other.id,
      version: 1,
      groups: [],
      nodes: [
        { id: "r1", kind: "ref", taskId: x.t1.id, groupId: null, pos: { x: 0, y: 0 } },
        { id: "c3", kind: "task", taskId: x.t3.id, groupId: null, pos: { x: 300, y: 0 } },
        { id: "note", kind: "note", text: "保留", groupId: null, pos: { x: 600, y: 0 } },
      ],
      edges: [{ id: "e1", kind: "depends", from: x.t1.id, to: x.t3.id }],
      links: [
        { id: "ordinary", from: "r1", to: "c3", fromSide: "right", toSide: "left", label: "历史说明" },
        { id: "kept", from: "c3", to: "note", fromSide: "right", toSide: "left", label: "保留说明" },
      ],
      updatedAt: new Date().toISOString(),
    };
    store.putCanvas(canvas);
    // Its sessions' and its own kv keys (kv-keys.ts), an MCP token's both ways; another session's stay.
    for (const sid of [x.s1.id, x.s1f.id, x.s3.id]) {
      store.setKv(`role-stamp:${sid}`, "{}");
      store.setKv(`report-turn:${sid}`, "t");
      store.setKv(`mcp-identity:session:${sid}`, `tok-${sid}`);
      store.setKv(`mcp-identity:token:tok-${sid}`, sid);
    }
    store.setKv(`remote.review-comments:${x.t1.id}`, "[]");

    await expect(Promise.resolve().then(() => host.data.preview("task", x.t1.id))).rejects.toMatchObject({ code: "conflict" });
    await host.tasks.archiveTask(x.t1.id);
    const preview = host.data.preview("task", x.t1.id);
    expect(preview).toMatchObject({ tasks: 1, sessions: 2, items: 2, attachments: 2 });

    const seen: string[] = [];
    host.on("event", (e) => seen.push(e.type));
    const done = host.data.purge("task", x.t1.id);
    expect(done).toMatchObject({ kind: "task", title: "掉落表", sessions: 2, attachments: 1 });
    expect(seen).toContain("data.purged");
    expect(task(x.t1.id)).toBeUndefined();
    expect(store.getSession(x.s1.id)).toBeUndefined();
    expect(store.getSession(x.s1f.id)).toBeUndefined();
    expect(store.listItems(x.s1.id)).toEqual([]);
    expect(store.listTaskNotes(x.t1.id)).toEqual([]);
    expect(store.getTodo("todo1")).toMatchObject({ text: "做掉落表", taskId: null });
    const after = store.getCanvas(other.id)!;
    expect(after.nodes.map((n) => n.id)).toEqual(["c3", "note"]);
    expect(after.edges).toEqual([]);
    expect(after.links).toEqual([canvas.links![1]]);
    expect(existsSync(used.path)).toBe(false);
    expect(existsSync(shared.path)).toBe(true);
    // Only the event that says it is gone still names it.
    expect(store.listEvents(0, 100000).filter((e) => JSON.stringify(e).includes(x.s1.id)).map((e) => e.type)).toEqual(["data.purged"]);
    // The rest is untouched.
    expect(store.listItems(x.s3.id)).toHaveLength(1);
    expect(task(x.t2.id)).toBeDefined();
    for (const sid of [x.s1.id, x.s1f.id]) {
      for (const key of [`role-stamp:${sid}`, `report-turn:${sid}`, `mcp-identity:session:${sid}`, `mcp-identity:token:tok-${sid}`]) expect(store.getKv(key), key).toBeUndefined();
    }
    expect(store.getKv(`remote.review-comments:${x.t1.id}`)).toBeUndefined();
    expect(store.getKv(`role-stamp:${x.s3.id}`)?.value).toBe("{}");
    expect(store.getKv(`mcp-identity:token:tok-${x.s3.id}`)?.value).toBe(x.s3.id);
  });

  it("refuses while something live hangs on it", async () => {
    const x = await setup();
    await host.sessions.archive(x.s1.id);
    await host.sessions.unarchive(x.s1f.id).catch(() => undefined);
    // A fork restored on its own keeps its parent.
    store.db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(x.s1f.id);
    expect(() => host.data.preview("session", x.s1.id)).toThrow(/还没归档|分出来/);
    expect(() => host.data.purge("workspace", host.commonWorkspace().id)).toThrow(/公共目录/);
    expect(() => host.data.purge("nope", "x")).toThrow(/kind/);
  });

  it.each([false, true])("requires transfer or detachment before deleting a retained child’s manager (archived child: %s)", async (archived) => {
    const x = await setup();
    const manager = store.createTask({ title: "主控", workspaceId: x.alpha.id, topicId: x.topic.id, lead: true });
    const child = store.createTask({ title: "受管任务", workspaceId: x.beta.id, topicId: x.topic.id, managerTaskId: manager.id });
    store.updateTask(manager.id, { archivedAt: new Date().toISOString() });
    if (archived) store.updateTask(child.id, { archivedAt: new Date().toISOString() });
    for (const operation of [() => host.data.preview("task", manager.id), () => host.data.purge("task", manager.id)]) {
      expect(operation).toThrow(/受管任务.*转交或解除归属/);
    }
    // Direct Store consumers, such as remote copy removal, have the same invariant.
    expect(() => store.purge({ taskIds: [manager.id], sessionIds: [], topicIds: [], workspaceIds: [] })).toThrow(/受管任务.*转交或解除归属/);
    expect(store.getTask(manager.id)).toBeDefined();
    expect(store.getTask(child.id)?.managerTaskId).toBe(manager.id);
    store.updateTask(child.id, { managerTaskId: null });
    expect(host.data.preview("task", manager.id).tasks).toBe(1);
    host.data.purge("task", manager.id);
    expect(store.getTask(manager.id)).toBeUndefined();
    expect(store.getTask(child.id)?.managerTaskId).toBeNull();
  });

  it("deletes a complete archived management subtree together, independent of deletion order", async () => {
    const x = await setup();
    const manager = store.createTask({ title: "主控", workspaceId: x.alpha.id, topicId: x.topic.id, lead: true });
    const sub = store.createTask({ title: "下级主控", workspaceId: x.beta.id, topicId: x.topic.id, lead: true, managerTaskId: manager.id });
    const worker = store.createTask({ title: "执行", workspaceId: x.beta.id, topicId: x.topic.id, managerTaskId: sub.id });
    await host.topics.archiveTopic(x.topic.id);
    expect(host.data.preview("topic", x.topic.id).tasks).toBe(4);
    host.data.purge("topic", x.topic.id);
    for (const id of [manager.id, sub.id, worker.id, x.t1.id]) expect(store.getTask(id)).toBeUndefined();
    expect(store.getTask(x.t2.id)).toBeDefined();
  });

  it("deletes an archived project with all its tasks, topic sessions, comments and marks; the topic stays", async () => {
    const x = await setup();
    host.topics.updateTopic(x.topic.id, { workspaceIds: [x.alpha.id, x.beta.id] });
    store.putFileMark({ id: "m1", path: join(root, "alpha", "a.txt"), workspaceId: x.alpha.id, startLine: null, endLine: null, note: "", order: 0, createdAt: new Date().toISOString() } as never);
    await host.projects.archiveWorkspace(x.alpha.id);
    expect(host.data.preview("workspace", x.alpha.id)).toMatchObject({ workspaces: 1, tasks: 2, sessions: 4 });
    host.data.purge("workspace", x.alpha.id);
    expect(store.getWorkspace(x.alpha.id)).toBeUndefined();
    expect(task(x.t1.id)).toBeUndefined();
    expect(task(x.t2.id)).toBeUndefined();
    expect(store.getSession(x.st.id)).toBeUndefined();
    expect(store.listFileMarks(x.alpha.id)).toEqual([]);
    expect(store.getTopic(x.topic.id)!.workspaceIds).toEqual([x.beta.id]);
    expect(task(x.t3.id)).toBeDefined();
    expect(existsSync(join(root, "alpha"))).toBe(true);
  });

  it("deletes an archived topic with its canvas, tasks and sessions", async () => {
    const x = await setup();
    store.putCanvas({ id: x.topic.id, version: 1, groups: [], nodes: [{ id: "c1", kind: "task", taskId: x.t1.id, groupId: null, pos: { x: 0, y: 0 } }], edges: [], updatedAt: new Date().toISOString() });
    await host.topics.archiveTopic(x.topic.id);
    expect(host.data.preview("topic", x.topic.id)).toMatchObject({ topics: 1, tasks: 1, sessions: 3 });
    host.data.purge("topic", x.topic.id);
    expect(store.getTopic(x.topic.id)).toBeUndefined();
    expect(store.getCanvas(x.topic.id)).toBeUndefined();
    expect(task(x.t1.id)).toBeUndefined();
    expect(store.getSession(x.st.id)).toBeUndefined();
    expect(task(x.t2.id)!.archivedAt).toBeNull();
  });
});
