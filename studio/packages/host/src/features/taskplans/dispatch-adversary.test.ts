import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { roleCard } from "../guide/role.js";

const profiles: ModelProfile[] = [{ id: "mock-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "mock" }];
const bot = { name: "美术助手", profileId: "mock-ds", purpose: "复核近防炮光照", memory: "", workspaceId: null, enabled: true };
let root: string, store: Store, servers: FakeServers, host: HostService;
let project: Workspace, lead: Task, session: Session;

function bind(task: Task) {
  return bindLeadFixture(host, store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
    profileId: "mock-ds", workspaceId: project.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-" + task.id }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-dispatch-adversary-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  mkdirSync(join(root, "project"));
  project = store.addWorkspace({ path: join(root, "project"), name: "project" });
  const topic = host.topics.createTopic({ title: "主控选人" });
  lead = store.createTask({ title: "总主控", workspaceId: project.id, topicId: topic.id, lead: true });
  session = bind(lead);
  const now = new Date().toISOString();
  store.appendItem({ id: "lead-turn", sessionId: session.id, createdAt: now, type: "turn", turnId: "lead-turn", state: "running", startedAt: now });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await host.stopWorkflows();
  await servers.close();
  store.close();
  removeTempDir(root);
});

async function dispatch(extra: Record<string, unknown> = {}) {
  const plan = await host.taskPlans.propose(session.id, { summary: "制作武器", tasks: [{ key: "a", title: "改进光照", firstMessage: "检查炮台", ...extra }] });
  return store.getTask(plan.created![0]!.taskId)!;
}

it("stops supplying borrowed capabilities after the member loses access to the project", async () => {
  const artist = host.bots.save(bot);
  const child = await dispatch({ capabilityBotIds: [artist.id] });
  const worker = store.listSessions({ taskId: child.id })[0]!;
  const turns = () => servers.fakes.get("mock-ds")!.calls.filter(call => call.method === "turn/start");
  expect(JSON.stringify(turns().at(-1)?.params)).toContain(bot.purpose);
  await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"));
  host.bots.save({ ...artist, preferences: { ...DEFAULT_BOT_PREFERENCES, workProjectIds: [] } }, artist.id);
  expect((await host.botLeads.holderChoices(session.id, { taskId: child.id })).bots.find(b => b.botId === artist.id)?.canCollaborate).toBe(false);
  const count = turns().length;
  await host.sessions.sendMessage(worker.id, "继续复查");
  expect(turns().length).toBe(count + 1);
  expect(JSON.stringify(turns().at(-1)?.params)).not.toContain(bot.purpose);
});

it("honors a person's explicit manual collaborator selection while a model-owned card waits to start", async () => {
  const artist = host.bots.save({ ...bot, preferences: { ...DEFAULT_BOT_PREFERENCES, manualAssignmentOnly: true } });
  vi.spyOn(host.taskPlans.worktrees, "prepare").mockImplementationOnce(async (taskId) => {
    host.tasks.changeCapability(taskId, { add: artist.id });
    return null;
  });
  const child = await dispatch();
  expect(child.capabilityBots?.map(b => b.id)).toEqual([artist.id]);
  expect(host.taskPlans.pendingStartError(child.id)).toBeUndefined();
  expect(store.listSessions({ taskId: child.id })).toHaveLength(1);
});

it("rejects moving a worker under a manager who already borrows the same member", async () => {
  const artist = host.bots.save(bot);
  host.tasks.changeCapability(lead.id, { add: artist.id });
  const { task } = await host.tasks.createTask({ title: "独立光照", workspaceId: project.id, topicId: lead.topicId, capabilityBotIds: [artist.id] });
  expect(() => host.tasks.updateTask(task.id, { managerTaskId: lead.id })).toThrow();
});

it("keeps an upper-level collaborator out of the middle lead role during a replacement", () => {
  const artist = host.bots.save(bot);
  host.tasks.changeCapability(lead.id, { add: artist.id });
  const middle = store.createTask({ title: "二级主控", workspaceId: project.id, topicId: lead.topicId, lead: true, managerTaskId: lead.id });
  bind(middle);
  const expectedTerm = host.botLeads.currentTerm(middle.id)!;
  expect(() => host.botLeads.control(middle.id, { operationId: "switch", action: "replace", expectedTerm, botId: artist.id })).toThrow();
});

it("does not advertise a project-scoped Bot without write access as a write-card holder", async () => {
  const artist = host.bots.save({ ...bot, assignmentPolicy: { mode: "project", workspaceIds: [] } });
  const candidate = (await host.botLeads.holderChoices(session.id, { permission: "workspace-write" })).bots.find(b => b.botId === artist.id)!;
  await expect(dispatch({ permission: "workspace-write", holderBotId: artist.id, holderReason: "擅长光照" })).rejects.toThrow(/授权|权限/);
  expect(candidate.canHold).toBe(false);
});

const proof = { acceptanceChecks: [{ criterion: "确认光照", status: "verified" as const, detail: "查阅了光照记录" }] };

it("rechecks an automatically appointed middle lead's scope after waiting for a prerequisite", async () => {
  const artist = host.bots.save(bot);
  const plan = await host.taskPlans.propose(session.id, { summary: "先核实再交给中控", tasks: [
    { key: "check", title: "核实光照" },
    { key: "middle", title: "改进光照", leadBotId: artist.id, dependsOn: ["check"] },
  ] });
  const [check, middle] = plan.created!.map(row => row.taskId);
  await host.botLeads.flush();
  expect(host.botLeads.currentTerm(middle!)?.sessionId).toBeNull();
  host.bots.save({ ...artist, preferences: { ...DEFAULT_BOT_PREFERENCES, workProjectIds: [] } }, artist.id);
  expect(host.botLeads.middleLeadChoices(lead.id).some(b => b.id === artist.id)).toBe(false);
  const worker = store.listSessions({ taskId: check! })[0]!;
  const result = host.orchestration.submit(worker.id, "光照检查", "已核实", proof);
  host.orchestration.review(session.id, result.id, true, "通过");
  await host.botLeads.flush();
  expect(host.botLeads.currentTerm(middle!)?.sessionId).toBeNull();
  expect(store.listSessions({ taskId: middle! })).toHaveLength(0);
});

it("prevents appointing a previous collaborator to review its pending delivery after removal", async () => {
  const artist = host.bots.save(bot);
  const child = await dispatch({ capabilityBotIds: [artist.id] });
  const worker = store.listSessions({ taskId: child.id })[0]!;
  await vi.waitFor(() => expect(store.getTask(child.id)?.botParticipation?.map(b => b.id)).toContain(artist.id));
  host.tasks.changeCapability(child.id, { remove: artist.id });
  const result = host.orchestration.submit(worker.id, "光照检查", "已核实", proof);
  expect(result.participatingBots?.map(b => b.id)).toContain(artist.id);
  const expectedTerm = host.botLeads.currentTerm(lead.id)!;
  expect(() => host.botLeads.control(lead.id, { operationId: "replacement", action: "replace", expectedTerm, botId: artist.id })).toThrow();
});

it("does not offer collaborators for a project the lead cannot dispatch into", async () => {
  const artist = host.bots.save(bot);
  mkdirSync(join(root, "new"));
  const other = store.addWorkspace({ path: join(root, "new"), name: "other" });
  await expect(dispatch({ project: other.id, capabilityBotIds: [artist.id] })).rejects.toThrow("授权范围");
  const choices = await host.botLeads.holderChoices(session.id, { project: other.id }).catch(error => {
    expect(error.message).toMatch(/项目|授权范围/);
    return { bots: [] };
  });
  const choice = choices.bots.find(b => b.botId === artist.id);
  expect(choice?.canCollaborate).not.toBe(true);
  expect(choice?.canHold).not.toBe(true);
});

it("never counts a read-only Bot as an eligible developer on a project with no explicit execution rule", async () => {
  const artist = host.bots.save({ ...bot, assignmentPolicy: { mode: "read-only", workspaceIds: [] } });
  const candidate = (await host.botLeads.holderChoices(session.id, { permission: "workspace-write" })).bots.find(b => b.botId === artist.id)!;
  expect.soft(candidate.canHold).toBe(false);
  await expect(dispatch({ permission: "workspace-write", holderBotId: artist.id, holderReason: "熟悉近防炮" })).rejects.toThrow(/只读|授权|权限/);
});

it("keeps an explicitly manual Bot out of the role, the hold and collaboration choices, and automatic appointments", async () => {
  const artist = host.bots.save({ ...bot, preferences: { ...DEFAULT_BOT_PREFERENCES, manualAssignmentOnly: true } });
  expect(roleCard(host, session.id)).not.toContain(artist.id);
  const candidate = (await host.botLeads.holderChoices(session.id, { query: "近防炮" })).bots.find(b => b.botId === artist.id);
  expect(candidate).toMatchObject({ canCollaborate: false, canHold: false });
  await expect(dispatch({ leadBotId: artist.id })).rejects.toThrow("点名");
  await expect(dispatch({ holderBotId: artist.id, holderReason: "擅长光照" })).rejects.toThrow("点名");
  await expect(dispatch({ capabilityBotIds: [artist.id] })).rejects.toThrow("点名");
  expect(servers.fakes.get("mock-ds")?.calls.filter(call => call.method === "turn/start") ?? []).toHaveLength(0);
});

it("marks a configured Bot route unavailable once its Bot becomes an upper-level collaborator", async () => {
  const artist = host.bots.save(bot);
  host.config.updateSettings({ routingConfig: {
    behaviors: [{ id: "art", key: "art", name: "美术", description: "灯光" }],
    groups: [{ id: "graphics", name: "图形", lanes: [{ id: "fb", profileId: "mock-ds", model: null, isFallback: true, behaviorIds: [] }],
      botRoutes: [{ behaviorId: "art", botId: artist.id }] }],
    defaultGroupId: "graphics",
  } });
  host.tasks.changeCapability(lead.id, { add: artist.id });
  await expect(dispatch({ route: "art" })).rejects.toThrow(/主控|验收/);
  const route = roleCard(host, session.id).split("\n").find(line => line.includes('route: "art"'));
  expect(route).toMatch(/不可用|不能|冲突|不可指派/);
});

it("rechecks manual-only status when the last model lookup overlaps a lead's holder switch", async () => {
  const artist = host.bots.save(bot);
  const child = await dispatch();
  const worker = store.listSessions({ taskId: child.id })[0]!;
  await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"));
  const resolve = host.config.resolveDispatchPermission.bind(host.config);
  let calls = 0;
  vi.spyOn(host.config, "resolveDispatchPermission").mockImplementation(async (...args) => {
    const permission = await resolve(...args);
    if (++calls === 2) host.bots.save({ ...artist, preferences: { ...DEFAULT_BOT_PREFERENCES, manualAssignmentOnly: true } }, artist.id);
    return permission;
  });
  await host.botLeads.leadHolderSet(session.id, { taskId: child.id, botId: artist.id, operationId: "handoff", reason: "擅长光照" });
  await host.botLeads.flush();
  expect(host.bots.bot(artist.id).preferences?.manualAssignmentOnly).toBe(true);
  expect(store.getTask(child.id)?.holderBot).toBeUndefined();
  expect(store.getSession(worker.id)?.archivedAt).toBeNull();
  expect(store.listSessions({ taskId: child.id })).toHaveLength(1);
});

it("keeps a directly selected group's original eligible members as suggestions only, without extra turns", async () => {
  const artist = host.bots.save(bot);
  const other = host.bots.save({ ...bot, name: "后加入的成员" });
  const group = host.bots.saveGroup({ name: "图形组", memberIds: [artist.id] });
  const { task, session: local } = await host.tasks.createTask({
    title: "本人新建主控", workspaceId: project.id, topicId: lead.topicId, lead: true, leadMode: "local", leadWorktree: false,
    preferredBotGroupId: group.id, firstSession: { profileId: "mock-ds" },
  });
  expect(local?.profileId).toBe("mock-ds");
  expect(task.capabilityBots).toBeUndefined();
  expect(task.holderBot).toBeUndefined();
  const preferred = async () => (await host.botLeads.holderChoices(local!.id, { query: "近防炮" })).bots.filter(b => b.preferred).map(b => b.botId);
  expect(await preferred()).toEqual([artist.id]);
  expect(roleCard(host, local!.id)).toContain("群内优先");
  host.bots.patchGroup(group.id, { memberIds: [artist.id, other.id] });
  expect(await preferred()).toEqual([artist.id]);
  await host.bots.removeGroup(group.id);
  expect(await preferred()).toEqual([]);
  expect(store.getTask(task.id)?.botParticipation).toBeUndefined();
  expect(servers.fakes.get("mock-ds")?.calls.filter(call => call.method === "turn/start") ?? []).toHaveLength(0);
});
