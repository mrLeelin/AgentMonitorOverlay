import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_DESCRIPTION_MAX, type ModelProfile, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { managesTask } from "../../core/role.js";
import { roleCardFor } from "../guide/role.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { bindLeadFixture, startLeadFixture } from "../botleads/lead.test-support.js";

const PROFILES: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let workspace: Workspace;
let topic: Topic;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-management-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  workspace = store.addWorkspace({ name: "测试", path: root });
  topic = service.topics.createTopic({ title: "测试专题" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  removeTempDir(root);
});

const task = (title: string, lead = false, managerTaskId: string | null = null) => store.createTask({ title, workspaceId: workspace.id, topicId: topic.id, lead, managerTaskId });
const session = (owner: Task | null) => bindLeadFixture(service, store.createSession({ taskId: owner?.id ?? null, topicId: owner ? null : topic.id, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: workspace.id, title: "", status: "idle", writer: "workbench", runtimeRef: null }));

describe("stored management ownership", () => {
  it("allows an idle card's direct lead to grant and revoke networking, and clears it on transfer", async () => {
    const top = task("总主控", true), direct = task("直属主控", true, top.id);
    const worker = task("已有执行卡", false, direct.id);
    setTaskExecutionPermission(store, worker.id, "workspace-write");
    const tool = (s: Session) => amoToolsFor(service, { sessionId: s.id }).find((t) => t.name === "task_network_access")!;
    const directSession = session(direct), workerSession = session(worker), rootSession = session(top);
    const get = amoToolsFor(service, { sessionId: workerSession.id }).find((t) => t.name === "task_get")!;
    expect(service.tasks.networkAccess(worker.id)).toEqual({ enabled: false, eligible: true });
    expect(await tool(rootSession).run({ taskId: worker.id, enabled: true })).toHaveProperty("isError", true);
    expect(await tool(workerSession).run({ taskId: worker.id, enabled: true })).toHaveProperty("isError", true);
    expect(await tool(directSession).run({ taskId: worker.id, enabled: true })).not.toHaveProperty("isError", true);
    expect(JSON.parse((await get.run({})).content[0]!.text).networkAccess).toEqual({ enabled: true, eligible: true });
    store.updateSession(workerSession.id, { status: "running" });
    expect(() => service.tasks.setNetworkAccess(worker.id, false)).toThrow(/结束.*回合/);
    expect(() => service.tasks.setManager(worker.id, top.id)).toThrow(/结束.*回合/);
    store.updateSession(workerSession.id, { status: "idle", writer: "terminal-shared" });
    expect(() => service.tasks.setNetworkAccess(worker.id, false)).toThrow(/关闭终端并收回/);
    store.updateSession(workerSession.id, { writer: "workbench" });
    expect(await tool(directSession).run({ taskId: worker.id, enabled: false })).not.toHaveProperty("isError", true);
    expect(service.tasks.setNetworkAccess(worker.id, true)).toEqual({ enabled: true, eligible: true });
    service.tasks.setManager(worker.id, top.id);
    service.tasks.setManager(worker.id, direct.id);
    expect(service.tasks.networkAccess(worker.id)).toEqual({ enabled: false, eligible: true });
    const other = store.addWorkspace({ name: "其他项目", path: join(root, "other") });
    await expect(service.tasks.startSession({ taskId: worker.id, topicId: null }, other, { profileId: "test", text: "start" })).rejects.toThrow(/派工指定的项目/);
  });

  it("requires a selected live topic when creating a local lead, while ordinary project tasks stay in their project", async () => {
    const input = { title: "协调验证", workspaceId: workspace.id, lead: true, leadMode: "local" as const };
    const topicIds = store.listTopics().map((item) => item.id);
    const taskIds = store.listTasks().map((item) => item.id);
    await expect(service.tasks.createTask(input)).rejects.toThrow(/选择专题/);
    await expect(service.tasks.createTask({ ...input, topicId: null, firstSession: { profileId: "test", text: "开始" } })).rejects.toThrow(/选择专题/);
    expect(store.listTopics().map((item) => item.id)).toEqual(topicIds);
    expect(store.listTasks().map((item) => item.id)).toEqual(taskIds);

    const { task: ordinary } = await service.tasks.createTask({ title: "执行验证", workspaceId: workspace.id });
    expect(ordinary.topicId).toBeNull();
    expect(ordinary.lead).toBeFalsy();
    const { task: lead } = await service.tasks.createTask({ ...input, topicId: topic.id });
    expect(lead).toMatchObject({ topicId: topic.id, lead: true, leadMode: "local" });
    expect(service.canvases.canvas(topic.id).nodes).toEqual([]);
    await service.tasks.archiveTask(lead.id);
    await service.tasks.unarchiveTask(lead.id);
    expect(service.canvases.canvas(topic.id).nodes).toEqual([]);
    await service.tasks.addSession(lead.id, { profileId: "test", text: "开始分工" });
    expect(service.canvases.canvas(topic.id).nodes).toContainEqual(expect.objectContaining({ kind: "task", taskId: lead.id }));
    await service.topics.archiveTopic(topic.id);
    await expect(service.tasks.createTask({ ...input, topicId: topic.id })).rejects.toThrow(/archived/);
  });

  it("lets an executor recover the complete multiline contract beyond its role-card preview", async () => {
    const owner = task("完整契约"), worker = session(owner);
    const requirement = "金额必须是安全整数。";
    const description = "接口契约\n" + requirement.repeat(Math.ceil(TASK_DESCRIPTION_MAX / requirement.length)) + "\n尾部要求：200元九折支付188元。";
    store.updateTask(owner.id, { description });
    const tool = amoToolsFor(service, { sessionId: worker.id }).find((t) => t.name === "task_get")!;
    const reply = await tool.run({ taskId: owner.id }) as { content: Array<{ text: string }> };
    expect(JSON.parse(reply.content.at(-1)!.text).description).toBe(description);
    const card = roleCardFor(service, { taskId: owner.id, topicId: null, workspaceId: workspace.id, kind: "main", runtime: "codex" });
    expect(card).not.toContain("尾部要求：200元九折支付188元。");
    expect(card).toContain("task_get");
    expect(card).toContain("description");
  });

  it("restores only the active coordinator's isolated read-only main session", async () => {
    const { task: local } = await service.tasks.createTask({
      title: "主控会话验证", workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local",
    });
    const input = { profileId: "test", options: { permission: "danger-full-access" } };
    const opening = service.tasks.addSession(local.id, input);
    await expect(service.tasks.addSession(local.id, input)).rejects.toThrow(/只能有一个/);
    const original = await opening;
    expect(original.options.permission).toBe("read-only");
    expect((await service.sessions.updateSessionOptions(original.id, { model: "new-test-model" })).options).toMatchObject({ model: "new-test-model", permission: "read-only" });
    await expect(service.sessions.updateSessionOptions(original.id, { permission: "danger-full-access" })).rejects.toThrow(/只读权限/);
    expect(service.botLeads.taskView(local.id).state).toBeNull();
    expect(service.botLeads.assertTurn(original.id)).toBeUndefined();
    await service.tasks.archiveTask(local.id);
    expect(store.getSession(original.id)?.archivedAt).toBeTruthy();
    await service.tasks.unarchiveTask(local.id);
    expect(store.getSession(original.id)?.archivedAt).toBeNull();

    await service.sessions.archive(original.id);
    const replacement = await service.tasks.addSession(local.id, input);
    await expect(service.sessions.unarchive(original.id)).rejects.toThrow(/归档现有只读主会话/);
    expect(store.listSessions({ taskId: local.id }).filter((item) => !item.archivedAt).map((item) => item.id)).toEqual([replacement.id]);
  });

  it("counts the unique multi-level tree without treating a sibling or old unassigned task as owned", () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const direct = task("直属执行", false, top.id);
    const indirect = task("间接执行", false, sub.id);
    task("平级主控", true);
    task("旧任务");
    const tree = service.tasks.management(top.id);
    expect(tree.direct.map((t) => t.id).sort()).toEqual([sub.id, direct.id].sort());
    expect(tree.descendants.map((t) => t.id).sort()).toEqual([sub.id, direct.id, indirect.id].sort());
    expect(tree).toMatchObject({ directLeadCount: 1, workerCount: 2 });
    expect(service.tasks.management(sub.id).descendants.map((t) => t.id)).toEqual([indirect.id]);
  });

  it("rejects self-management, cycles, invalid managers and cross-topic assignment before mutation", () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const worker = task("执行", false, sub.id);
    const outside = store.createTask({ title: "别的专题主控", workspaceId: workspace.id, topicId: service.topics.createTopic({ title: "其他" }).id, lead: true });
    for (const managerTaskId of [top.id, sub.id]) expect(() => service.tasks.updateTask(top.id, { managerTaskId })).toThrow(/自管|环/);
    for (const managerTaskId of [worker.id, "missing", outside.id]) expect(() => service.tasks.updateTask(sub.id, { managerTaskId })).toThrow(/主控|专题/);
    expect(store.getTask(top.id)?.managerTaskId).toBeNull();
    expect(store.getTask(sub.id)?.managerTaskId).toBe(top.id);
  });

  it("allows topic assignment and in-tree transfer but refuses self-claim and cross-tree transfer", async () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const peer = task("平级主控", true);
    const worker = task("执行");
    const topSession = session(top);
    const topicSession = session(null);
    const workerSession = session(worker);
    expect(() => service.tasks.setManager(worker.id, top.id, topSession.id)).toThrow(/管理范围/);
    expect(() => service.tasks.setManager(worker.id, top.id, workerSession.id)).toThrow(/不能自行/);
    expect(() => service.tasks.setManager(top.id, peer.id, topSession.id)).toThrow(/不能自行/);
    expect(service.tasks.setManager(worker.id, top.id, topicSession.id).managerTaskId).toBe(top.id);
    expect(service.tasks.setManager(worker.id, sub.id, topSession.id).managerTaskId).toBe(sub.id);
    expect(() => service.tasks.setManager(worker.id, peer.id, topSession.id)).toThrow(/接收主控/);
    expect(service.tasks.setManager(worker.id, peer.id, topicSession.id).managerTaskId).toBe(peer.id);
    expect(managesTask(service, topSession.id, worker.id)).toBe(false);
  });

  it("rechecks cached MCP tools after transfer and never derives rights from annotation lines", async () => {
    const top = task("主控", true);
    const peer = task("平级主控", true);
    const worker = task("执行", false, top.id);
    const topSession = session(top);
    service.canvases.canvasPlaceTask(top.id, null);
    service.canvases.canvasPlaceTask(peer.id, null);
    service.canvases.canvasPlaceTask(worker.id, null);
    const doc = service.canvases.canvas(topic.id);
    const a = doc.nodes.find((n) => n.kind === "task" && n.taskId === top.id)!;
    const b = doc.nodes.find((n) => n.kind === "task" && n.taskId === peer.id)!;
    store.putCanvas({ ...doc, links: [...(doc.links ?? []), { id: "annotation", from: a.id, fromSide: "right", to: b.id, toSide: "left", label: "仅供参考" }] });
    const tools = amoToolsFor(service, { sessionId: topSession.id });
    const update = tools.find((t) => t.name === "task_update")!;
    expect(await update.run({ taskId: worker.id, column: "review" })).not.toHaveProperty("isError", true);
    expect(await update.run({ taskId: peer.id, column: "done" })).toHaveProperty("isError", true);
    service.tasks.setManager(worker.id, peer.id);
    expect(await update.run({ taskId: worker.id, column: "done" })).toHaveProperty("isError", true);
    expect(store.getTask(worker.id)?.column).toBe("review");
  });

  it("supports a lead's explicit descendants in the same project without a topic", async () => {
    const top = store.createTask({ title: "项目主控", workspaceId: workspace.id, topicId: null, lead: true });
    const worker = store.createTask({ title: "项目执行", workspaceId: workspace.id, topicId: null, managerTaskId: top.id });
    const peer = store.createTask({ title: "未分配", workspaceId: workspace.id, topicId: null });
    const topSession = session(top);
    const update = amoToolsFor(service, { sessionId: topSession.id }).find((t) => t.name === "task_update")!;
    expect(await update.run({ taskId: worker.id, column: "review" })).not.toHaveProperty("isError", true);
    expect(await update.run({ taskId: peer.id, column: "done" })).toHaveProperty("isError", true);
    expect(service.tasks.management(top.id).descendants.map((t) => t.id)).toEqual([worker.id]);
  });

  it("keeps management separate from dependencies and gives the first session its stored owner and scope", async () => {
    const top = task("持续运行的主控", true);
    store.updateTask(top.id, { column: "doing" });
    let firstCard = "";
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner, ws) => {
      expect(store.getTask(owner.taskId!)?.managerTaskId).toBe(top.id);
      expect(store.getTask(owner.taskId!)?.description).toBe("先验证归属");
      firstCard = roleCardFor(service, { ...owner, workspaceId: ws.id, kind: "main", runtime: "codex" });
      return session(store.getTask(owner.taskId!)!);
    });
    const made = await service.tasks.createTask({ title: "执行", topicId: topic.id, workspaceId: workspace.id, managerTaskId: top.id, description: "先验证归属", firstSession: { profileId: "test", text: "开工" } });
    expect(made.session).not.toBeNull();
    expect(firstCard).toContain(`直属主控：${top.title}（${top.id}）`);
    expect(firstCard).toContain("先验证归属");
    expect(service.canvases.canvas(topic.id).edges).toEqual([]);
  });

  it("blocks role removal and moves until ownership is explicitly resolved", () => {
    const top = task("总主控", true);
    const worker = task("执行", false, top.id);
    const elsewhere = service.topics.createTopic({ title: "其他专题" });
    expect(() => service.tasks.updateTask(top.id, { lead: false })).toThrow(/直属任务/);
    expect(() => service.tasks.updateTask(top.id, { topicId: elsewhere.id })).toThrow(/移动专题/);
    expect(() => service.tasks.updateTask(worker.id, { topicId: elsewhere.id })).toThrow(/移动专题/);
    service.tasks.setManager(worker.id, null);
    expect(service.tasks.updateTask(top.id, { lead: false }).lead).not.toBe(true);
    expect(service.tasks.updateTask(worker.id, { topicId: elsewhere.id }).topicId).toBe(elsewhere.id);
  });

  it("archives descendants first, requires a restored manager, and restores a topic's tree without losing ownership", async () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const worker = task("执行", false, sub.id);
    await service.orchestration.archiveTaskByUser(top.id);
    for (const member of [top, sub, worker]) expect(store.getTask(member.id)?.archivedAt).toBeTruthy();
    await expect(service.tasks.unarchiveTask(worker.id)).rejects.toThrow(/有效/);
    await service.tasks.unarchiveTask(top.id);
    await service.tasks.unarchiveTask(sub.id);
    await service.tasks.unarchiveTask(worker.id);
    const archived = await service.topics.archiveTopic(topic.id);
    expect(archived.tasks.map((t) => t.id)).toEqual([worker.id, sub.id, top.id]);
    expect(service.tasks.management(top.id).descendants).toEqual([]);
    const restored = await service.topics.unarchiveTopic(topic.id);
    expect(restored.tasks.map((t) => t.id)).toEqual([top.id, sub.id, worker.id]);
    expect(store.getTask(worker.id)?.managerTaskId).toBe(sub.id);
    expect(service.tasks.management(top.id)).toMatchObject({ directLeadCount: 1, workerCount: 1 });
  });

  it("archives only the selected branch and keeps earlier archives intact", async () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const peer = task("其他执行", false, top.id);
    const old = task("已归档", false, sub.id);
    const worker = task("执行", false, sub.id);
    const before = await service.tasks.archiveTask(old.id);
    await service.tasks.archiveTask(sub.id);
    expect(store.getTask(worker.id)?.archivedAt).toBeTruthy();
    expect(store.getTask(old.id)?.archivedAt).toBe(before.archivedAt);
    for (const member of [top, peer]) expect(store.getTask(member.id)?.archivedAt).toBeNull();
  });

  it("rechecks a pending relay's authority when the person delivers it after a transfer", async () => {
    const top = task("主控", true);
    const peer = task("接收主控", true);
    const worker = task("执行", false, top.id);
    const topSession = session(top);
    const relay = service.relays.send(topSession.id, { taskId: worker.id, text: "继续验证" });
    service.tasks.setManager(worker.id, peer.id);
    expect(await service.relays.deliver(relay.id)).toMatchObject({ state: "failed", error: expect.stringContaining("归属已变更") });
    expect(store.listSessions({ taskId: worker.id })).toEqual([]);
    expect(() => service.relays.send(topSession.id, { taskId: worker.id, text: "再次传话" })).toThrow(/管理范围/);
  });

  it("invalidates a held relay after transfer, including immediate send, Host reconstruction and retry", async () => {
    const top = task("总主控", true);
    const sub = task("下级主控", true, top.id);
    const peer = task("接收主控", true);
    const worker = task("执行", false, sub.id);
    const subSession = session(sub);
    const targetSession = session(worker);
    store.updateSession(targetSession.id, { status: "running" });
    const originalResend = vi.spyOn(service.runtime, "resend").mockResolvedValue({ mode: "start" });
    const relay = service.relays.send(subSession.id, { taskId: worker.id, text: "等当前轮结束后执行" });
    expect(await service.relays.deliver(relay.id)).toMatchObject({ state: "delivered", sessionId: targetSession.id });
    const [row] = service.sessions.inbox.held(targetSession.id);
    expect(row).toMatchObject({ type: "user", delivery: "held", relayFromSessionId: subSession.id });
    expect(originalResend.mock.calls.filter(([id]) => id === targetSession.id)).toEqual([]);
    service.tasks.setManager(worker.id, peer.id);
    await expect(service.sessions.sendNow(targetSession.id, row!.id)).rejects.toThrow(/原主控/);
    expect(store.getItem(row!.id)).toMatchObject({ type: "user", delivery: "expired", deliveryReason: expect.stringContaining("原主控"), text: expect.stringContaining("等当前轮结束后执行") });
    expect(originalResend.mock.calls.filter(([id]) => id === targetSession.id)).toEqual([]);
    // A new inbox has no in-memory knowledge of the relay: its source must come from the stored message row.
    const runtime = new CodexRuntime({ store, servers, profiles: PROFILES });
    const resumedResend = vi.spyOn(runtime, "resend").mockResolvedValue({ mode: "start" });
    const resumed = new HostService(store, runtime, PROFILES, { commonDir: join(root, "common") });
    store.updateSession(targetSession.id, { status: "idle" });
    await resumed.sessions.inbox.flush(targetSession.id);
    expect(store.getItem(row!.id)).toMatchObject({ type: "user", delivery: "expired", relayFromSessionId: subSession.id });
    await expect(resumed.sessions.resend(targetSession.id, row!.id)).rejects.toThrow(/原主控/);
    expect(store.getItem(row!.id)).toMatchObject({ delivery: "expired" });
    expect(resumedResend.mock.calls.filter(([id]) => id === targetSession.id)).toEqual([]);
    expect(originalResend.mock.calls.filter(([id]) => id === targetSession.id)).toEqual([]);
  });

  it("rejects legacy demotion of an appointed lead and revokes cached management after archive", async () => {
    const top = task("主控", true);
    const topSession = await startLeadFixture(service, top, "test");
    const cached = amoToolsFor(service, { sessionId: topSession.id });
    const createGroup = cached.find((t) => t.name === "canvas_group_create")!;
    expect(() => service.tasks.updateTask(top.id, { lead: false })).toThrow(/已有机器人任期/);
    await service.tasks.archiveTask(top.id);
    expect(await createGroup.run({ title: "失效自动批准" })).toHaveProperty("isError", true);
    expect(service.canvases.canvas(topic.id).groups).toEqual([]);
    const archivedTools = amoToolsFor(service, { sessionId: topSession.id });
    expect(archivedTools.find((t) => t.name === "canvas_group_create")?.autoApprove).not.toBe(true);
    expect(await cached.find((t) => t.name === "task_update")!.run({ title: "归档后改写" })).toHaveProperty("isError", true);
    expect(store.getTask(top.id)?.title).toBe("主控");
  });

  it("refuses restoring a project before its manager's project without partially restoring data", async () => {
    const other = store.addWorkspace({ name: "执行项目", path: join(root, "worker-project") });
    const top = task("A项目主控", true);
    const worker = store.createTask({ title: "B项目执行", workspaceId: other.id, topicId: topic.id, managerTaskId: top.id });
    await expect(service.projects.archiveWorkspace(workspace.id)).rejects.toThrow(/直属任务/);
    expect(store.getWorkspace(workspace.id)?.archivedAt).toBeFalsy();
    expect(store.getTask(top.id)?.archivedAt).toBeNull();
    await service.projects.archiveWorkspace(other.id);
    await service.projects.archiveWorkspace(workspace.id);
    const beforeWorkspace = store.getWorkspace(other.id);
    const beforeWorker = store.getTask(worker.id);
    const publish = vi.spyOn(service, "publish");
    await expect(service.projects.unarchiveWorkspace(other.id)).rejects.toThrow(/直属主控|管理链/);
    expect(store.getWorkspace(other.id)).toEqual(beforeWorkspace);
    expect(store.getWorkspace(other.id)?.archivedAt).toBeTruthy();
    expect(store.getTask(worker.id)).toEqual(beforeWorker);
    expect(publish).not.toHaveBeenCalled();
    await service.projects.unarchiveWorkspace(workspace.id);
    await service.projects.unarchiveWorkspace(other.id);
    expect(store.getWorkspace(other.id)?.archivedAt).toBeFalsy();
    expect(store.getTask(worker.id)).toMatchObject({ archivedAt: null, managerTaskId: top.id });
    expect(service.tasks.management(top.id).descendants.map((t) => t.id)).toEqual([worker.id]);
  });
});
