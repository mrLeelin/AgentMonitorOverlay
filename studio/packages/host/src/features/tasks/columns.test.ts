import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { SCHEDULER_TASK_KEY } from "../../core/shared.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";

// 进行中 ⇄ 待审阅 by the sessions (2026-10-26): Studio moves the card when the task's sessions all stop, and back when
// one starts again.

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let alpha: Workspace;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-columns-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  service.tasks.reviewSettleMs = 100;
  mkdirSync(join(root, "alpha"));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

const until = async (pred: () => boolean) => {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(pred()).toBe(true);
};
const column = (task: Task) => store.getTask(task.id)?.column;
const status = (id: string) => store.getSession(id)?.status;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("便签普通待办按操作编号查证和去重，不接受同编号改写选区", () => {
  const input = { operationId: "55616f36-4309-4aa2-a801-eb22ff057194", workspaceId: alpha.id, text: "选中的内容", attachments: [] };
  const check = () => service.tasks.fileNote({ ...input, action: "check" });
  expect(check()).toEqual({ repeated: false });
  const first = service.tasks.fileNote({ ...input, action: "confirm" });
  expect(first.repeated).toBe(false);
  expect(check()).toEqual({ taskId: first.taskId, repeated: true });
  expect(service.tasks.fileNote({ ...input, action: "confirm" })).toEqual(check());
  expect(() => service.tasks.fileNote({ ...input, action: "confirm", text: "其他选区" })).toThrow("其他内容");
  expect(store.listTasks().filter(t => t.workspaceId === alpha.id)).toHaveLength(1);
  expect(store.listSessions({ taskId: first.taskId! })).toHaveLength(0);
});

it("changes the workspace for future sessions without interrupting an existing session", async () => {
  const betaPath = join(root, "beta");
  mkdirSync(betaPath);
  const beta = service.projects.addWorkspace({ path: betaPath });
  const { task, session } = await service.tasks.createTask({ workspaceId: alpha.id, firstSession: { profileId: "p-ds", text: "[[shell: cmd /c echo hold]]" } });
  await until(() => status(session!.id) === "awaiting-approval");

  const starting = service.tasks.addSession(task.id, { profileId: "p-ds" });
  expect(() => service.tasks.updateTask(task.id, { workspaceId: beta.id })).toThrow(/会话正在创建/);
  await starting;

  expect(service.tasks.updateTask(task.id, { workspaceId: beta.id })).toMatchObject({ workspaceId: beta.id, column: "doing" });
  const next = await service.tasks.addSession(task.id, { profileId: "p-ds" });

  expect(next.workspaceId).toBe(beta.id);
  expect(store.getSession(session!.id)).toMatchObject({ workspaceId: alpha.id, status: "awaiting-approval" });
  expect(servers.fakes.get("p-ds")?.calls.filter((call) => call.method === "thread/start").map((call) => call.params)).toMatchObject([{ cwd: alpha.path }, { cwd: alpha.path }, { cwd: beta.path }]);
});

describe("主控等待下辖任务返回", () => {
  const lead = () => store.createTask({ title: "总主控", workspaceId: alpha.id, column: "doing", lead: true });
  const child = (manager: Task, input: Partial<Task> = {}) => store.createTask({ title: "执行任务", workspaceId: alpha.id, topicId: store.getTask(manager.id)?.topicId, managerTaskId: manager.id, column: "doing", ...input });
  const holdNotices = () => vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: false, waiting: 0 });

  it("keeps a person's drag to done across recovery without accepting or moving old children", async () => {
    const topicId = service.topics.createTopic({ title: "版本核对" }).id;
    const top = store.createTask({ title: "发布检查", workspaceId: alpha.id, topicId, lead: true, leadMode: "local", column: "doing" });
    const workers = ["done", "done", "done", "doing", "doing"].map(column => child(top, { column: column as Task["column"] }));
    const pending = workers[4]!;
    const owner = store.createSession({ taskId: pending.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: null });
    store.putDecision({ id: "pending", sessionId: owner.id, taskId: pending.id, question: "是否继续？", options: [], state: "open", answer: null, createdAt: owner.createdAt, answeredAt: null, routedToTaskId: top.id });
    expect(() => service.tasks.patchTask(pending.id, { column: "done" })).toThrow(/直属主控/);
    expect(() => service.tasks.updateTask(top.id, { column: "done" })).toThrow(/交付与验收/);
    await service.tasks.patchTask(top.id, { column: "done" });
    service.tasks.recoverColumns();
    expect(column(top)).toBe("done");
    expect(workers.map(column)).toEqual(["done", "done", "done", "doing", "doing"]);
    expect(store.getDecision("pending")).toMatchObject({ state: "open", answer: null });
    expect(service.orchestration.results(top.id)).toEqual([]);
    expect(store.getSession(owner.id)).toMatchObject({ status: "idle", archivedAt: null });
    await service.tasks.createTask({ title: "后续核对", workspaceId: alpha.id, topicId, managerTaskId: top.id });
    expect(column(top)).toBe("doing");
  });

  it("keeps an idle lead doing while a child has not delivered, even if that child's turn has stopped", async () => {
    const top = lead();
    const worker = child(top);
    const main = await startLeadFixture(service, top, "p-ds", "[[slow]]");
    service.sessions.inbox.pause(main.id);
    const execution = await service.tasks.addSession(worker.id, { profileId: "p-ds", text: "已结束本轮" });
    await until(() => status(execution.id) === "idle" || status(execution.id) === "completed");
    await pause(250);
    expect(column(worker)).toBe("doing");
    await service.sessions.interrupt(main.id);
    await pause(250);
    expect(column(top)).toBe("doing");
    service.orchestration.submit(execution.id, "完成实现", "测试通过", { acceptanceChecks: [{ criterion: "完成实现", status: "verified", detail: "测试通过" }] });
    expect(column(worker)).toBe("review");
    await pause(250);
    expect(column(top)).toBe("doing");
  });

  it("waits for every descendant, reopens on return, and settles again after resubmission", async () => {
    const top = lead();
    const domain = child(top, { title: "二级主控", lead: true, column: "review" });
    const worker = child(domain);
    holdNotices();
    const main = await startLeadFixture(service, top, "p-ds", "[[slow]]");
    const coordinator = await startLeadFixture(service, domain, "p-ds");
    const execution = await service.tasks.addSession(worker.id, { profileId: "p-ds" });
    await service.sessions.interrupt(main.id);
    const term = service.botLeads.currentTerm(top.id)!;
    service.botLeads.control(top.id, { action: "resume", operationId: "resume-review", expectedTerm: term });
    await until(() => service.botLeads.currentTerm(top.id)?.runState === "idle");
    await pause(250);
    expect(column(top)).toBe("doing");
    expect(column(domain)).toBe("doing");
    const result = service.orchestration.submit(execution.id, "完成实现", "测试通过", { acceptanceChecks: [{ criterion: "完成实现", status: "verified", detail: "测试通过" }] });
    await pause(250);
    expect(column(domain)).toBe("doing");
    expect(column(top)).toBe("doing");
    service.orchestration.review(coordinator.id, result.id, true, "验收通过");
    const summary = service.orchestration.submit(coordinator.id, "汇总完成", "下级已验收", { acceptanceChecks: [{ criterion: "汇总完成", status: "verified", detail: "下级已验收" }] });
    expect(column(domain)).toBe("review");
    await pause(250);
    expect(column(top)).toBe("doing");
    service.orchestration.review(main.id, summary.id, false, "补充验证");
    expect(column(top)).toBe("doing");
    await pause(250);
    expect(column(top)).toBe("doing");
    service.orchestration.submit(coordinator.id, "补充后汇总", "补充验证通过", { acceptanceChecks: [{ criterion: "补充后汇总", status: "verified", detail: "补充验证通过" }] });
    expect(column(domain)).toBe("review");
    await pause(250);
    expect(column(top)).toBe("doing");
  });

  it("repairs an existing review lead on startup and blocks premature manual review", () => {
    const top = lead();
    child(top, { column: "todo" });
    store.updateTask(top.id, { column: "review" });
    new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    expect(column(top)).toBe("doing");
    expect(service.tasks.updateTask(top.id, { column: "review" }).column).toBe("doing");
  });

  it("rechecks the last child's state during settling and reopens on a new pending session start", async () => {
    const top = lead();
    const worker = child(top);
    const main = await startLeadFixture(service, top, "p-ds");
    const execution = await service.tasks.addSession(worker.id, { profileId: "p-ds" });
    holdNotices();
    const complete = () => {
      const result = service.orchestration.submit(execution.id, "完成实现", "已核对", { acceptanceChecks: [{ criterion: "状态", status: "verified", detail: "已核对" }] });
      service.orchestration.review(main.id, result.id, true, "直属主控已验收");
    };
    complete();
    service.tasks.updateTask(worker.id, { column: "doing" });
    await pause(250);
    expect(column(top)).toBe("doing");
    complete();
    service.orchestration.submit(main.id, "总结果", "已核对", { acceptanceChecks: [{ criterion: "下级验收", status: "verified", detail: "已核对" }] });
    expect(column(top)).toBe("review");
    let finish!: () => void;
    const starting = service.tasks.trackSessionStart(worker.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    expect(column(top)).toBe("doing");
    await pause(250);
    expect(column(top)).toBe("doing");
    finish();
    await starting;
    await pause(250);
    expect(column(top)).toBe("doing");
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("returned");
  });

  it("rechecks both managers on transfer, ignores other trees, and releases archived work", async () => {
    const top = lead();
    const other = lead();
    const { task: worker } = await service.tasks.createTask({ title: "待转交任务", workspaceId: alpha.id, managerTaskId: top.id, column: "todo" });
    service.tasks.updateTask(other.id, { column: "review" });
    service.tasks.setManager(worker.id, other.id);
    expect(column(other)).toBe("doing");
    await until(() => column(top) === "review");
    expect(column(other)).toBe("doing");
    await service.tasks.archiveTask(worker.id);
    await until(() => column(other) === "review");
  });

  it("preserves a lead's submitted final delivery when an accepted child starts a read-only inquiry", async () => {
    const top = lead();
    const worker = child(top);
    holdNotices();
    const main = await startLeadFixture(service, top, "p-ds");
    const execution = await service.tasks.addSession(worker.id, { profileId: "p-ds" });
    const delivery = service.orchestration.submit(execution.id, "实现完成", "测试通过", { acceptanceChecks: [{ criterion: "实现完成", status: "verified", detail: "测试通过" }] });
    service.orchestration.review(main.id, delivery.id, true, "验收通过");
    const final = service.orchestration.submit(main.id, "最终汇总", "所有下级已验收", { acceptanceChecks: [{ criterion: "最终汇总", status: "verified", detail: "所有下级已验收" }] });
    const inquiry = await service.tasks.addSession(worker.id, { profileId: "p-ds", text: "[[slow]] 只读查询", purpose: "inquiry" });
    const now = new Date().toISOString();
    const background = store.appendItem({ id: "readonly-background", sessionId: inquiry.id, type: "background", taskId: "readonly-query", command: "git status", state: "running", startedAt: now, createdAt: now });
    service.publish({ type: "item.appended", item: background });
    expect(column(top)).toBe("review");
    expect(service.orchestration.results(top.id).at(-1)).toMatchObject({ id: final.id, state: "submitted" });
    await service.sessions.interrupt(inquiry.id);
  });

  it("invalidates an old submitted final delivery when startup repairs its premature review column", async () => {
    const top = lead();
    holdNotices();
    const main = await startLeadFixture(service, top, "p-ds");
    const final = service.orchestration.submit(main.id, "旧汇总", "旧证据", { acceptanceChecks: [{ criterion: "旧汇总", status: "verified", detail: "旧证据" }] });
    child(top, { column: "todo" });
    service.removeAllListeners("event");
    const rebuilt = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    expect(column(top)).toBe("doing");
    expect(rebuilt.orchestration.results(top.id).at(-1)).toMatchObject({ id: final.id, state: "returned" });
  });

  it("reopens a completed lead when a new unfinished child is assigned", async () => {
    const top = lead();
    service.tasks.updateTask(top.id, { column: "done" });
    await service.tasks.createTask({ title: "新增待办", workspaceId: alpha.id, managerTaskId: top.id });
    expect(column(top)).toBe("doing");
  });
});

describe("放进待办 (2026-11-05)", () => {
  it("centres new cards at the picked point, including grouped leads and tasks filed for later", async () => {
    const topicId = service.topics.createTopic({ title: "指定落点" }).id;
    const canvas = () => service.canvases.canvas(topicId);
    service.canvases.saveCanvas(topicId, { ...canvas(), groups: [{ id: "group", title: "组内", workspaceId: null, rect: { x: -500, y: 50, w: 480, h: 320 } }] });
    const base = { workspaceId: alpha.id, topicId, canvasCenter: { x: -201.25, y: 184.25 } };
    const { task: filed } = await service.tasks.createTask({ ...base, firstMessage: "稍后开始" });
    expect(canvas().nodes).toEqual([]);
    const lead = service.tasks.createTaskRecord({ ...base, title: "带说明的主控", description: "说明", lead: true, leadMode: "local", column: "doing" });
    expect(canvas().nodes).toMatchObject([{ taskId: lead.id, groupId: "group", pos: { x: -311, y: 100 } }]);
    service.tasks.updateTask(filed.id, { column: "doing" });
    expect(canvas().nodes[1]).toMatchObject({ taskId: filed.id, groupId: "group", pos: { x: -311, y: 138 } });
    // A later start must keep the user's edits and must not reuse the original click.
    service.canvases.canvasMove(topicId, { target: filed.id, x: -300, y: 200 });
    service.tasks.updateTask(filed.id, { column: "todo" });
    service.tasks.updateTask(filed.id, { column: "doing" });
    expect(canvas().nodes[1]?.pos).toEqual({ x: -300, y: 200 });
  });

  it("rejects invalid positions and drops a pending position when the topic changes", async () => {
    const topicId = service.topics.createTopic({ title: "原专题" }).id;
    const other = service.topics.createTopic({ title: "新专题" }).id;
    const base = { workspaceId: alpha.id, topicId, title: "移动待办" };
    await expect(service.tasks.createTask({ ...base, canvasCenter: { x: NaN, y: 50 } })).rejects.toThrow(/画布位置/);
    const { task } = await service.tasks.createTask({ ...base, canvasCenter: { x: -400, y: 150 } });
    service.tasks.updateTask(task.id, { topicId: other });
    service.tasks.updateTask(task.id, { column: "doing" });
    expect(service.canvases.canvas(topicId).nodes).toEqual([]);
    expect(service.canvases.canvas(other).nodes).toMatchObject([{ taskId: task.id, pos: { x: 40, y: 40 } }]);
  });

  it("places topic tasks started at creation or from a filed draft without re-adding a removed card on later work", async () => {
    const topicId = service.topics.createTopic({ title: "画布归属" }).id;
    const base = { workspaceId: alpha.id, topicId };
    const cards = () => service.canvases.canvas(topicId).nodes.flatMap((node) => node.kind === "task" ? [node.taskId] : []);
    const filed = (await service.tasks.createTask({ ...base, firstMessage: "晚些开工" })).task;
    const empty = await service.tasks.addSession(filed.id, { profileId: "p-ds" });
    expect(cards()).toEqual([]);
    const started = await service.tasks.createTask({ ...base, firstSession: { profileId: "p-ds", text: "直接开工" } });
    expect(cards()).toEqual([started.task.id]);
    await service.sessions.sendMessage(empty.id, "现在开始");
    expect(cards()).toEqual([started.task.id, filed.id]);
    service.canvases.setTaskOnCanvas(filed.id, { onCanvas: false });
    await service.tasks.addSession(filed.id, { profileId: "p-ds", text: "继续之前的工作" });
    expect(cards()).toEqual([started.task.id]);
  });

  it("places a filed topic task when its first native goal is activated", async () => {
    const topicId = service.topics.createTopic({ title: "目标专题" }).id;
    const { task } = await service.tasks.createTask({ title: "待启动目标", workspaceId: alpha.id, topicId });
    const idle = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.setGoal(idle.id, { objective: "检查工单", status: "paused" });
    expect(service.canvases.canvas(topicId).nodes).toEqual([]);
    await service.sessions.setGoal(idle.id, { status: "active" });
    expect(service.canvases.canvas(topicId).nodes).toEqual([expect.objectContaining({ kind: "task", taskId: task.id })]);
  });

  it("moves a waiting task into doing when its first session starts with work", async () => {
    const bot = service.bots.save({ name: "待办负责人", purpose: "验收工作", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    const { taskId } = service.botLeads.appoint({ intent: "create", start: false, source: { kind: "manual" }, operationId: "queue-lead", workspaceId: alpha.id, title: "待办主控", firstMessage: "[[slow]]", topic: { topicTitle: "验证待办开工" }, botId: bot.id });
    expect(store.getTask(taskId)?.column).toBe("todo");
    const term = service.botLeads.currentTerm(taskId)!;
    service.botLeads.control(taskId, { action: "resume", operationId: "start-lead", expectedTerm: term });
    await until(() => store.getTask(taskId)?.column === "doing" && service.botLeads.currentTerm(taskId)?.runState === "running");
    await service.sessions.interrupt(service.botLeads.currentTerm(taskId)!.sessionId!);
    await pause(250);
    expect(store.getTask(taskId)?.column).toBe("doing");
  });

  it("keeps the first sentence on the task (the title from its first line) until it is cleared", async () => {
    const { task, session } = await service.tasks.createTask({ workspaceId: alpha.id, firstMessage: "  改一下掉落表\n按新的稀有度分档  " });
    expect(session).toBeNull();
    expect(task).toMatchObject({ title: "改一下掉落表", column: "todo", firstMessage: "改一下掉落表\n按新的稀有度分档" });
    expect(store.getTask(task.id)!.firstMessage).toBe("改一下掉落表\n按新的稀有度分档");
    // The first session took it into its composer: the task lets it go.
    expect(service.tasks.updateTask(task.id, { firstMessage: "" }).firstMessage).toBeUndefined();
    expect(store.getTask(task.id)!.firstMessage).toBeUndefined();
    expect(() => service.tasks.updateTask(task.id, { firstMessage: 3 })).toThrow(/must be text/);
    // Started at once: nothing kept.
    const started = await service.tasks.createTask({ workspaceId: alpha.id, firstSession: { profileId: "p-ds", text: "直接开始" }, firstMessage: "不该留下" });
    expect(started.task.firstMessage).toBeUndefined();
  });

  it.each([
    ["核对标题", "先列问题", "", 0],
    ["查看截图", "只检查第二张", "\n\n提到的任务：\n- @记录：原单", 2],
  ] as const)("starts the filed message once with its supplement and original attachments: %s", async (base, extra, refs, count) => {
    const attachments = Array.from({ length: count }, (_, i) => service.attachments.save(Buffer.from(String(i)), { name: i + ".png", mime: "image/png" }).id);
    const { task } = await service.tasks.createTask({ workspaceId: alpha.id, firstMessage: { text: base + refs, attachments } });
    const input = { profileId: "p-ds", text: base + "\n\n" + extra + refs, attachments, todoStart: { insertAt: base.length } };
    const start = () => service.tasks.addSession(task.id, input, undefined, undefined, true);
    const sent = vi.spyOn(service.sessions, "sendMessage");
    try {
      const starting = start();
      await expect(start()).rejects.toThrow(/待办说明/);
      const session = await starting;
      expect(sent).toHaveBeenCalledExactlyOnceWith(session.id, input.text, attachments, [], expect.objectContaining({ fromPerson: true }));
      expect(store.getTask(task.id)?.firstMessage).toBeUndefined();
      expect(store.getTask(task.id)?.firstMessageAttachments).toBeUndefined();
      await expect(start()).rejects.toThrow(/待办说明/);
    } finally { sent.mockRestore(); }
  });

  it("keeps the filed snapshot and attachment prefix when adding new images and file references", async () => {
    const [a, b, c] = ["原图", "截图", "补图"].map(name => service.attachments.save(Buffer.from(name), { name: name + ".png", mime: "image/png" }).id) as [string, string, string];
    const base = "原文【图片 1：原图.png】【资源 1：a.md】";
    const refs = "\n\n提到的任务：\n- @记录：原单";
    const files = "\n\n引用文件：\n- a.md（说明：文中资源 1）";
    const { task } = await service.tasks.createTask({ workspaceId: alpha.id, firstMessage: { text: base + refs + files, attachments: [a] } });
    const extra = "补充【图片 2：截图.png】【图片 3：补图.png】【资源 2：b.md】";
    const supplement = extra + "\n\n引用文件：\n- b.md（说明：文中资源 2）";
    const text = base + "\n\n" + extra + refs + files + "\n- b.md（说明：文中资源 2）";
    const input = { profileId: "p-ds", text, attachments: [a, b, c], todoStart: { bodyLength: base.length, supplement, addedImages: 2 } };
    const start = (request = input) => service.tasks.addSession(task.id, request, undefined, undefined, true);
    await expect(start({ ...input, text: text.replace("原文", "旧文") })).rejects.toThrow(/待办说明/);
    await expect(start({ ...input, attachments: [b, a, c] })).rejects.toThrow(/待办说明/);
    await expect(start({ ...input, attachments: [a, b] })).rejects.toThrow(/待办说明/);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(0);
    const sent = vi.spyOn(service.sessions, "sendMessage");
    try {
      const session = await start();
      expect(sent).toHaveBeenCalledExactlyOnceWith(session.id, text, [a, b, c], [], expect.objectContaining({ fromPerson: true }));
      expect(store.getTask(task.id)?.firstMessageAttachments).toBeUndefined();
      await expect(start()).rejects.toThrow(/待办说明/);
    } finally { sent.mockRestore(); }
  });

  it("sends a personal first message through the composer with its original checks and deduplicated images", async () => {
    const task = store.createTask({ title: "看图", workspaceId: alpha.id });
    const images = ["第一张.png", "第二张.png"].map(name => service.attachments.save(Buffer.from(name), { name, mime: "image/png" }).id);
    const a = images[0]!, b = images[1]!;
    const input = { profileId: "p-ds", text: "只核对两张图", attachments: [b, a, b] };
    await expect(service.tasks.addSession(task.id, { ...input, attachments: Array(11).fill(a) })).rejects.toThrow(/at most 10/);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(0);
    const sent = vi.spyOn(service.sessions, "sendMessage");
    const checked = vi.fn();
    try {
      const confirmed = ["earlier-task"];
      const session = await service.tasks.addSession(task.id, input, checked, confirmed, true);
      expect(sent).toHaveBeenCalledExactlyOnceWith(session.id, input.text, [b, a], [], {
        purpose: "work", fromPerson: true, desktopInput: true, beforeDispatch: expect.any(Function), confirmedEarly: confirmed,
      });
      const check = sent.mock.calls[0]![4]!.beforeDispatch!;
      checked.mockClear();
      check();
      expect(checked).toHaveBeenCalledTimes(1);
      await until(() => store.getSession(session.id)?.status === "idle" && store.findItems(session.id, "agent").length > 0);
      expect(store.findItems(session.id, "user")).toMatchObject([{ text: input.text, images: [{ id: b }, { id: a }] }]);
    } finally {
      sent.mockRestore();
    }
  });

  it("keeps an internal inquiry non-personal and propagates a rejected first delivery before completing startup", async () => {
    const task = store.createTask({ title: "询问进度", workspaceId: alpha.id, column: "todo" });
    const sent = vi.spyOn(service.sessions, "sendMessage").mockRejectedValueOnce(new Error("first delivery unavailable"));
    try {
      await expect(service.tasks.addSession(task.id, { profileId: "p-ds", purpose: "inquiry", text: "进度如何" })).rejects.toThrow("first delivery unavailable");
      expect(sent).toHaveBeenCalledTimes(1);
      const [id, text, images, refs, options] = sent.mock.calls[0]!;
      expect([text, images, refs, options?.purpose]).toEqual(["进度如何", [], [], "inquiry"]);
      expect(options).not.toHaveProperty("fromPerson");
      expect(store.findItems(id, "user")).toHaveLength(0);
      expect(service.tasks.hasStartingSession(task.id)).toBe(false);
      expect(store.getTask(task.id)?.column).toBe("todo");
    } finally {
      sent.mockRestore();
    }
  });

  it("files uploaded first-message images, validates them, and clears them with the first sentence", async () => {
    const images = ["before.png", "after.png"].map((name) => service.attachments.save(Buffer.from("image"), { name, mime: "image/png" }));
    const ids = images.map((image) => image.id);
    const { task, session } = await service.tasks.createTask({ workspaceId: alpha.id, firstMessage: { text: "比较这两张图", attachments: ids } });
    expect(session).toBeNull();
    expect(task).toMatchObject({ firstMessage: "比较这两张图", firstMessageAttachments: ids });
    expect(store.countItems([], [task.id]).attachmentIds).toEqual(ids);

    service.tasks.updateTask(task.id, { firstMessage: "" });
    expect(store.getTask(task.id)).not.toHaveProperty("firstMessage");
    expect(store.getTask(task.id)).not.toHaveProperty("firstMessageAttachments");
    expect(store.countItems([], [task.id]).attachmentIds).toEqual([]);
    const before = store.listTasks().length;
    await expect(service.tasks.createTask({ workspaceId: alpha.id, firstMessage: { text: "图片", attachments: ["att-00000000-0000-0000-0000-000000000000"] } })).rejects.toThrow(/attachment .* not found/);
    expect(store.listTasks()).toHaveLength(before);
  });
});

describe("进行中 ⇄ 待审阅", () => {
  it("resumes review when a report queued during work runs immediately after it", async () => {
    const task = store.createTask({ title: "排队回报", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(main.id, "[[busy: 350]] 工作");
    await until(() => status(main.id) === "running");
    await service.sessions.sendMessage(main.id, "[[busy: 450]] 回报", [], [], { purpose: "notification" });
    const latest = () => store.findItems(main.id, "turn", {}, { newest: true, limit: 1 })[0];
    await until(() => { const t = latest(); return t?.type === "turn" && t.messagePurpose === "notification"; });
    await pause(180);
    expect(status(main.id)).toBe("running");
    expect(column(task)).toBe("doing");
    await until(() => status(main.id) === "idle");
    await pause(200);
    expect(column(task)).toBe("review");
  });

  it("waits for the review report and resumes the work turn's pending transition", async () => {
    const task = store.createTask({ title: "审核回报", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const reviewer = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(reviewer.id, "审核");
    await until(() => status(reviewer.id) === "idle");
    await service.sessions.sendMessage(main.id, "[[busy: 400]] 审核回报", [], [], { purpose: "notification" });
    await pause(200);
    expect(status(main.id)).toBe("running");
    expect(column(task)).toBe("doing");
    await until(() => status(main.id) === "idle");
    await pause(250);
    expect(column(task)).toBe("review");
  });

  it("waits for a report in the same session without losing the completed work", async () => {
    const task = store.createTask({ title: "主会话汇总", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(main.id, "审核");
    await until(() => status(main.id) === "idle");
    await service.sessions.sendMessage(main.id, "[[busy: 400]] 汇总回报", [], [], { purpose: "notification" });
    await pause(200);
    expect(status(main.id)).toBe("running");
    expect(column(task)).toBe("doing");
    await until(() => status(main.id) === "idle");
    await pause(250);
    expect(column(task)).toBe("review");
  });

  it("a completed report cannot turn interrupted work in that session into a review", async () => {
    const task = store.createTask({ title: "中断后回报", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(main.id, "[[slow]]");
    await until(() => status(main.id) === "running");
    await service.sessions.interrupt(main.id);
    await until(() => status(main.id) === "idle");
    await service.sessions.sendMessage(main.id, "汇总回报", [], [], { purpose: "notification" });
    await until(() => status(main.id) === "idle");
    await pause(250);
    expect(column(task)).toBe("doing");
  });

  it("a notification alone leaves a manually positioned task alone", async () => {
    const task = store.createTask({ title: "仅通知", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(main.id, "通知", [], [], { purpose: "notification" });
    await until(() => status(main.id) === "idle");
    await pause(200);
    expect(column(task)).toBe("doing");
  });

  it("recovers a missed review after restart only if the card was not moved since the report", async () => {
    const task = store.createTask({ title: "旧审核卡", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const reviewer = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const start = new Date().toISOString();
    const end = new Date(Date.parse(start) + 5000).toISOString();
    store.appendItem({ type: "turn", id: "review", sessionId: reviewer.id, turnId: "review", state: "completed", createdAt: start, startedAt: start, endedAt: start, messagePurpose: "work" });
    store.appendItem({ type: "turn", id: "report", sessionId: main.id, turnId: "report", state: "completed", createdAt: start, startedAt: start, endedAt: end, messagePurpose: "notification" });
    service.tasks.recoverColumns();
    await pause(200);
    expect(column(task)).toBe("review");
    service.tasks.updateTask(task.id, { column: "doing" });
    service.tasks.recoverColumns();
    await pause(200);
    expect(column(task)).toBe("doing");
  });

  it("recovers the main session's work hidden by its report even when a reviewer finished earlier", async () => {
    const task = store.createTask({ title: "主会话连续回合", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const reviewer = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    store.appendItem({ type: "turn", id: "earlier", sessionId: reviewer.id, turnId: "earlier", state: "completed", createdAt: at(-30000), startedAt: at(-30000), endedAt: at(-22000), messagePurpose: "work" });
    store.appendItem({ type: "turn", id: "work", sessionId: main.id, turnId: "work", state: "completed", createdAt: at(-40000), startedAt: at(-40000), endedAt: at(0), messagePurpose: "work" });
    store.appendItem({ type: "turn", id: "report", sessionId: main.id, turnId: "report", state: "completed", createdAt: at(0), startedAt: at(0), endedAt: at(37000), messagePurpose: "notification" });
    service.tasks.recoverColumns();
    await pause(200);
    expect(column(task)).toBe("review");
    service.tasks.updateTask(task.id, { column: "doing" });
    service.tasks.recoverColumns();
    await pause(200);
    expect(column(task)).toBe("doing");
  });

  it.each(["completed", "interrupted", "failed"] as const)("checks the latest work (%s) before recovering a single session with a report", async (state) => {
    const task = store.createTask({ title: "同会话恢复", workspaceId: alpha.id, column: "doing" });
    const main = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    store.appendItem({ type: "turn", id: "old", sessionId: main.id, turnId: "old", state: "completed", createdAt: at(-1000), startedAt: at(-1000), endedAt: at(0), messagePurpose: "work" });
    store.appendItem({ type: "turn", id: "new", sessionId: main.id, turnId: "new", state, createdAt: at(0), startedAt: at(0), endedAt: at(10), messagePurpose: "reopen" });
    store.appendItem({ type: "turn", id: "report", sessionId: main.id, turnId: "report", state: "completed", createdAt: at(20), startedAt: at(20), endedAt: at(200), messagePurpose: "notification" });
    service.tasks.recoverColumns();
    await pause(200);
    expect(column(task)).toBe(state === "completed" ? "review" : "doing");
  });

  it("an explicit work turn reopens a completed task but interrupting it never requests review", async () => {
    const task = store.createTask({ title: "继续已完成任务", workspaceId: alpha.id, column: "doing" });
    const s = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(s.id, "第一轮");
    await until(() => column(task) === "review");
    service.tasks.updateTask(task.id, { column: "done" });

    await service.sessions.sendMessage(s.id, "[[slow]]");
    await until(() => status(s.id) === "running");
    expect(column(task)).toBe("doing");
    await service.sessions.interrupt(s.id);
    await pause(250);
    expect(column(task)).toBe("doing");
  });

  it("goes to 待审阅 once the turn is over, and back to 进行中 when the person talks to it again", async () => {
    const task = store.createTask({ title: "改表", workspaceId: alpha.id, column: "doing" });
    const s = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(s.id, "[[slow]]");
    await until(() => status(s.id) === "running");
    await pause(250);
    expect(column(task)).toBe("doing");
    await service.sessions.interrupt(s.id);
    await pause(250);
    expect(column(task)).toBe("doing");

    await service.sessions.sendMessage(s.id, "修复完成");
    await until(() => column(task) === "review");
    await service.sessions.sendMessage(s.id, "[[slow]]");
    await until(() => column(task) === "doing");
    await service.sessions.interrupt(s.id);
    await pause(250);
    expect(column(task)).toBe("doing");
  });

  it("stays 进行中 while another session of the task still works", async () => {
    const task = store.createTask({ title: "两个会话", workspaceId: alpha.id, column: "doing" });
    const a = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    const b = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await service.sessions.sendMessage(a.id, "[[slow]]");
    await service.sessions.sendMessage(b.id, "很快答完");
    await until(() => status(a.id) === "running");
    await until(() => status(b.id) === "idle" || status(b.id) === "completed");
    await pause(300);
    expect(column(task)).toBe("doing");
    await service.sessions.interrupt(a.id);
    await pause(250);
    expect(column(task)).toBe("doing");
  });

  it("starts ordinary todos with the first work message and leaves scheduler tasks alone", async () => {
    const todo = store.createTask({ title: "待办", workspaceId: alpha.id, column: "todo" });
    const d = await service.tasks.addSession(todo.id, { profileId: "p-ds" });
    const scheduler = store.createTask({ title: "调度", workspaceId: alpha.id, column: "doing" });
    store.setKv(SCHEDULER_TASK_KEY, scheduler.id);
    const sch = await service.tasks.addSession(scheduler.id, { profileId: "p-ds" });
    expect(column(todo)).toBe("todo");
    // Keep the first turn in flight without coupling this transition to thirty streaming delays.
    await service.sessions.sendMessage(d.id, "[[busy: 250]]");
    expect(column(todo)).toBe("doing");
    await service.sessions.sendMessage(sch.id, "排一下");
    await until(() => status(d.id) === "idle" && status(sch.id) === "idle" && column(todo) === "review");
    await pause(service.tasks.reviewSettleMs * 2);
    expect(column(todo)).toBe("review");
    expect(column(scheduler)).toBe("doing");

    // Moved back to 进行中 by the person while nothing runs: it stays there; renaming a session changes nothing.
    const task = store.createTask({ title: "手动", workspaceId: alpha.id, column: "review" });
    const s = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    service.tasks.updateTask(task.id, { column: "doing" });
    await service.sessions.renameSession(s.id, "改个名");
    await pause(300);
    expect(column(task)).toBe("doing");
  });

  it("reopens completed work when a new session starts, but keeps a task manually completed during a running turn", async () => {
    const task = store.createTask({ title: "新会话继续", workspaceId: alpha.id, column: "done" });
    const s = await service.tasks.addSession(task.id, { profileId: "p-ds", text: "[[slow]]" });
    await until(() => status(s.id) === "running");
    expect(column(task)).toBe("doing");
    service.tasks.updateTask(task.id, { column: "done" });
    await service.sessions.renameSession(s.id, "继续运行中");
    await pause(250);
    expect(column(task)).toBe("done");
    await service.sessions.interrupt(s.id);
    await pause(250);
    expect(column(task)).toBe("done");
  });

  it("stays 进行中 while waiting for a Bot reply and moves back from 待审阅 when the reply arrives", async () => {
    const bot = service.bots.save({ name: "联调助手", purpose: "协助联调", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    const task = store.createTask({ title: "联调服务器", workspaceId: alpha.id, column: "doing" });
    const s = await service.tasks.addSession(task.id, { profileId: "p-ds" });

    // Mention a Bot and dispatch bot_ask; the task session finishes its own turn while the Bot is still working.
    await service.bots.mentionMany({ id: "m-stay-doing", sourceSessionId: s.id, text: "问一下联调助手", recipients: [{ botId: bot.id, destination: "home" }] });
    await until(() => status(s.id) === "idle" || status(s.id) === "completed");
    const req = await service.bots.ask(s.id, "m-stay-doing", "[[slow]] 检查服务器配置");
    await until(() => status(req.sessionId!) === "running");

    // Even after reviewSettleMs passes with the task session idle, waiting on the Bot reply keeps the task in 进行中.
    await pause(250);
    expect(column(task)).toBe("doing");

    // Even if the task was already in 待审阅, receiving the Bot reply moves it back to 进行中 while processing.
    service.tasks.updateTask(task.id, { column: "review" });
    expect(column(task)).toBe("review");

    await service.sessions.interrupt(req.sessionId!);
    await until(() => status(s.id) === "running");
    expect(column(task)).toBe("doing");

    await service.sessions.interrupt(s.id);
    await pause(250);
    expect(column(task)).toBe("doing");
  });
});
