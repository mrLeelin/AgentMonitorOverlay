import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { assertDistinctLeadChain } from "../../core/bot-lead-access.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setTaskDispatchRoute } from "../../store/task-dispatch-route.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { team, teamRoles } from "../bots/team.js";
import { rememberGroup } from "../botdata/team-choice.js";
import { Experiences } from "../bots/experiences.js";
import { practiceRef, bindings, currentPractices } from "../botdata/experience.js";

// 主控怎么选持卡人 (Bot 持卡 step 3, 2026-12-11, plans/bot-card-holder.md): holderBotId on dispatch, task_bots and
// task_holder_set, all through the same 持卡人硬检查.
const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-claude", label: "Claude", runtime: "claude", provider: null, model: null },
];
const bot = { profileId: "p-ds", purpose: "改 Host 代码\n第二行不进候选", memory: "", workspaceId: null, enabled: true };

let root: string, store: Store, servers: FakeServers, service: HostService;
let alpha: Workspace, topic: Topic, leadTask: Task, leadSession: Session;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-holder-dispatch-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  mkdirSync(join(root, "alpha"));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
  topic = service.topics.createTopic({ title: "持卡" });
  leadTask = store.createTask({ title: "持卡主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
  leadSession = bindLeadFixture(service, store.createSession({ taskId: leadTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: `thr-${leadTask.id}` }));
  const now = new Date().toISOString();
  store.appendItem({ id: "lead-turn", sessionId: leadSession.id, createdAt: now, type: "turn", turnId: "lead-turn", state: "running", startedAt: now });
});

afterEach(async () => {
  service.taskPlans.stop();
  await service.taskPlans.startReady();
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  removeTempDir(root);
});

const card = (extra: Record<string, unknown>) => ({ summary: "派一张卡", tasks: [{ key: "a", title: "改 Host", firstMessage: "改 holder.ts", permission: "workspace-write", ...extra }] });
const leadBotId = () => `fixture-bot-${leadTask.id}`;

async function dispatch(extra: Record<string, unknown>) {
  const plan = await service.taskPlans.propose(leadSession.id, card(extra));
  return store.getTask(plan.created!.find((item) => item.key === "a")!.taskId)!;
}

it("checks roster changes, cycles and duplicate confirmation before creating team cards", async () => {
  const coder = service.bots.save({ ...bot, name:"实现" });
  const checker = service.bots.save({ ...bot, name:"检查" });
  const roles = (await team(service,leadTask.id,{action:"board"})).draft.slice(-2);
  roles[0]!.needs = [];
  roles[0]!.candidates = [coder.id]; roles[1]!.candidates = [checker.id];
  expect(() => teamRoles([{...roles[0],needs:["r3"]}, roles[1]])).toThrow("成环");
  expect(() => teamRoles([{...roles[0],input:"token=secret"}])).toThrow("私密");
  const run = {name:"固定小组",operation:"test",request:"只测本次",roles,members:{r2:coder.id,r3:checker.id},write:["r2"]};
  const preview = await team(service,leadTask.id,{action:"preview",run});
  expect(preview.issues).toEqual([]);
  service.bots.save({...checker,enabled:false},checker.id);
  const input = {action:"run",run,revision:preview.revision};
  await expect(team(service,leadTask.id,input)).rejects.toThrow();
  expect(store.listTaskPlans()).toHaveLength(0);
  service.bots.save({...checker,enabled:true},checker.id);
  input.revision = (await team(service,leadTask.id,{action:"preview",run})).revision;
  const [a,b] = await Promise.all([team(service,leadTask.id,input),team(service,leadTask.id,input)]);
  expect(a.receipt).toBeTruthy();
  expect(b.receipt).toBe(a.receipt);
  expect(store.listTaskPlans()).toHaveLength(1);
  expect(store.listTaskPlans()[0]!.created).toHaveLength(2);
  await expect(team(service,leadTask.id,{...input,run:{...run,request:"改派另一件事"}})).rejects.toThrow("操作编号");
});

it("dispatches an execution card held by the named Bot on that Bot's model", async () => {
  const coder = service.bots.save({ ...bot, name: "写码", model: "bot-model", effort: "high" });
  const task = await dispatch({ holderBotId: coder.id, holderReason: "它熟 Host" });
  expect(task).toMatchObject({ holderBot: { id: coder.id }, holderSource: "lead", holderReason: "它熟 Host", holderGeneration: 1 });
  await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(1));
  expect(store.listSessions({ taskId: task.id })[0]).toMatchObject({ profileId: "p-ds", options: { model: "bot-model", effort: "high", permission: expect.any(String) } });
});

it("commits one set of cards when concurrent Bot dispatches retry the same operation", async () => {
  const coder = service.bots.save({ ...bot, name: "写码" });
  const input = { ...card({ holderBotId: coder.id, holderReason: "熟悉这里", ownedPaths: ["src/holder.ts"] }), operationKey: "same-dispatch" };
  const [first, second] = await Promise.all([service.taskPlans.propose(leadSession.id, input), service.taskPlans.propose(leadSession.id, input)]);
  expect(second.id).toBe(first.id);
  expect(store.listTaskPlans()).toHaveLength(1);
  expect(store.listTasks().filter((task) => task.managerTaskId === leadTask.id)).toHaveLength(1);
  expect(store.listSessions({ taskId: first.created![0]!.taskId })).toHaveLength(1);
});

it("starts with the latest holder when a switch completes during checkout preparation", async () => {
  const coder = service.bots.save({ ...bot, name: "接手", model: "new-model" });
  const addSession = vi.spyOn(service.tasks, "addSession");
  vi.spyOn(service.taskPlans.worktrees, "prepare").mockImplementationOnce(async (taskId) => {
    await service.botLeads.holders.request(taskId, { botId: coder.id, operationId: "during-checkout" });
    await vi.waitFor(() => expect(store.getTask(taskId)?.holderBot?.id).toBe(coder.id));
    return null;
  });
  const task = await dispatch({});
  expect(addSession).toHaveBeenCalledWith(task.id, expect.objectContaining({ options: expect.objectContaining({ model: "new-model" }) }), expect.any(Function));
  expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
  expect(service.taskPlans.isPending(task.id)).toBe(false);
});

it("refuses holderBotId without a reason, with a model, or for a Bot that cannot hold the card", async () => {
  const coder = service.bots.save({ ...bot, name: "写码" });
  await expect(service.taskPlans.propose(leadSession.id, card({ holderBotId: coder.id }))).rejects.toThrow("holderReason");
  await expect(service.taskPlans.propose(leadSession.id, card({ holderReason: "没有 Bot" }))).rejects.toThrow("holderBotId");
  await expect(service.taskPlans.propose(leadSession.id, card({ holderBotId: coder.id, holderReason: "r", model: "DS" }))).rejects.toThrow("自己的模型");
  // The lead's own Bot would review its own delivery.
  await expect(service.taskPlans.propose(leadSession.id, card({ holderBotId: leadBotId(), holderReason: "r" }))).rejects.toThrow("直属主控");
  service.bots.save({ ...bot, name: "写码", enabled: false }, coder.id);
  await expect(service.taskPlans.propose(leadSession.id, card({ holderBotId: coder.id, holderReason: "r" }))).rejects.toThrow();
  const claude = service.bots.save({ ...bot, name: "联网", profileId: "p-claude" });
  await expect(service.taskPlans.holderExecutor(claude.id, { workspaceId: alpha.id, managerTaskId: leadTask.id, executionPermission: "workspace-write", networkAccess: true }, "lead")).rejects.toThrow();
  expect(store.listTasks().filter((task) => !task.lead)).toEqual([]);
});

it("matches only the current model and route for eligible takeover candidates", async () => {
  const first = service.bots.save({ ...bot, name: "原执行" });
  const next = service.bots.save({ ...bot, name: "候选" });
  const task = await dispatch({ holderBotId: first.id, holderReason: "熟悉项目" });
  setTaskDispatchRoute(store, task.id, "debug");
  const same = { model: "p-ds / ds-model", routeKey: "debug", accepted: 2, returned: 1 };
  vi.spyOn(service.bots, "deliveryRecord").mockReturnValue({ accepted: 22, returned: 3, byModel: [
    { ...same, routeKey: "other", accepted: 10 }, { ...same, model: "p-ds / old", accepted: 10 }, same,
  ] });
  const view = await service.botLeads.holderChoices(leadSession.id, { taskId: task.id });
  expect(view.bots.find(b => b.botId === next.id)?.sameRouteRecord).toEqual(same);
  expect(view.bots.find(b => b.botId === first.id)?.sameRouteRecord).toBeUndefined();
});

it("lists candidates with why a Bot cannot hold the card and whose cards write the same paths", async () => {
  const coder = service.bots.save({ ...bot, name: "写码" });
  await dispatch({ holderBotId: coder.id, holderReason: "它熟 Host", ownedPaths: ["src/holder.ts"] });
  const view = await service.botLeads.holderChoices(leadSession.id, { permission: "workspace-write", ownedPaths: ["src"] });
  const byId = new Map(view.bots.map((item) => [item.botId, item]));
  expect(byId.get(coder.id)).toMatchObject({ canHold: true, purpose: "改 Host 代码", heldCards: [{ title: "改 Host", overlap: expect.any(Array) }], alreadyWorking: expect.stringContaining("改 Host") });
  expect(byId.get(leadBotId())).toMatchObject({ canHold: false, reason: expect.stringContaining("直属主控") });
  // The role card's short list leaves out the lead's own Bot.
  const short = service.botLeads.holderCandidates(leadTask.id).map((item) => item.id);
  expect(short).toContain(coder.id);
  expect(short).not.toContain(leadBotId());
});

it("prefers current members of the original group without waking them or borrowing reviewers", async () => {
  const artist = service.bots.save({ ...bot, name:"武器美术", purpose:"近防炮射击表现" });
  const userOnly = service.bots.save({ ...bot, name:"生图", purpose:"仅在本人点名时使用。禁止自动调用。" });
  const other = service.bots.save({ ...bot, name:"后来加入" });
  const group = service.bots.saveGroup({ name:"游戏", memberIds:[artist.id,userOnly.id] });
  rememberGroup(store,leadTask,group.id);
  expect(service.botLeads.holderCandidates(leadTask.id)[0]).toMatchObject({id:artist.id,preferred:true});
  expect(store.getTask(leadTask.id)?.capabilityBots).toBeUndefined();
  expect(service.bots.requests(null)).toHaveLength(0);
  const choices = await service.botLeads.holderChoices(leadSession.id,{ query:"调整近防炮" });
  expect(choices.bots[0]).toMatchObject({botId:artist.id,preferred:true,matches:["近防炮"]});
  expect(choices.bots.find(b => b.botId===userOnly.id)).toMatchObject({canCollaborate:false,canHold:false});
  await expect(dispatch({capabilityBotIds:[userOnly.id]})).rejects.toThrow("点名");
  service.bots.patchGroup(group.id,{memberIds:[other.id,userOnly.id]});
  expect(service.botLeads.holderCandidates(leadTask.id).some(b=>b.preferred)).toBe(false);
  service.tasks.changeCapability(leadTask.id,{add:artist.id});
  expect(service.botLeads.holderCandidates(leadTask.id).some(b=>b.id===artist.id)).toBe(false);
  await expect(dispatch({capabilityBotIds:[artist.id]})).rejects.toThrow("直属主控");
});

it("attaches collaborators before startup, preserving the worker model, and fingerprints the choice", async () => {
  const a = service.bots.save({ ...bot, name:"战斗", profileId:"p-claude" });
  const other = service.bots.save({ ...bot, name:"场景" });
  const data = { ...card({capabilityBotIds:[a.id,a.id]}), operationKey:"caps" };
  const plan = await service.taskPlans.propose(leadSession.id,data);
  const task = store.getTask(plan.created![0]!.taskId)!;
  expect(task.capabilityBots).toEqual([{id:a.id,name:a.name,delegated:true}]);
  expect(task.holderBot).toBeUndefined();
  expect(plan.tasks[0]?.profileId).toBe("p-ds");
  await expect(service.taskPlans.propose(leadSession.id,{...card({capabilityBotIds:[other.id]}),operationKey:"caps"})).rejects.toThrow("operationKey");
  await expect(dispatch({holderBotId:other.id,holderReason:"one",capabilityBotIds:[a.id]})).rejects.toThrow("不能同时");
});

it("lets only the card's direct lead switch its holder, with a reason", async () => {
  const first = service.bots.save({ ...bot, name: "甲" });
  const second = service.bots.save({ ...bot, name: "乙", model: "b-model" });
  const task = await dispatch({ holderBotId: first.id, holderReason: "先给甲" });
  await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(1));
  await expect(service.botLeads.leadHolderSet(leadSession.id, { taskId: task.id, botId: second.id, operationId: "x" })).rejects.toThrow("reason");
  const other = store.createTask({ title: "别的卡", workspaceId: alpha.id, topicId: topic.id });
  await expect(service.botLeads.leadHolderSet(leadSession.id, { taskId: other.id, botId: second.id, reason: "r", operationId: "y" })).rejects.toThrow("直属主控");
  await service.botLeads.leadHolderSet(leadSession.id, { taskId: task.id, botId: second.id, reason: "乙更熟", operationId: "z" });
  await vi.waitFor(() => expect(store.getTask(task.id)).toMatchObject({ holderBot: { id: second.id }, holderSource: "lead", holderReason: "乙更熟", holderGeneration: 2 }));
  await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(2));
  const [old, fresh] = store.listSessions({ taskId: task.id });
  expect(old).toMatchObject({ holderRetired: true, archivedAt: expect.any(String) });
  expect(fresh!.holderRetired).toBeUndefined();
});

it("offers only matching versioned project practices and verifies only actual accepted evidence", async () => {
  const task=store.createTask({title:"攻击版",workspaceId:alpha.id,column:"done"});
  const api=new Experiences(service,r=>service.outcomeLibrary.preview(r),r=>service.outcomes.preview(r));
  const note=service.outcomeLibrary.saveConclusion({workspaceId:alpha.id,taskId:task.id,title:"连射手感",text:"射击散布逐渐增大"});
  const pick={workspaceId:alpha.id,taskId:task.id,entryId:note.id};
  const source={...pick,revision:service.outcomeLibrary.preview(pick).revision};
  const student=service.bots.save({...bot,name:"测试学习者"});
  const input={...api.draft(source),topics:["近防炮","连射散布"],check:"比较前后画面",operationId:"remember",enabled:true,learners:[student.id],authorIds:[]};
  expect(()=>api.save({...input,authorIds:[student.id]})).toThrow("未参与");
  const saved=api.save(input);
  expect(api.save(input)).toEqual(saved);
  expect(service.orchestration.results(task.id)).toHaveLength(0);
  const choices=await service.botLeads.holderChoices(leadSession.id,{query:"调优近防炮表现"});
  expect(choices.experiences.map(x=>x.method)).toEqual([input.method]);
  expect(choices.bots.find(b=>b.botId===student.id)?.examples).toMatchObject([{relation:"已学习"}]);
  const unrelated=await dispatch({title:"地图",firstMessage:"调整地图",ownedPaths:["map"]});
  expect(bindings(store,unrelated.id)).toEqual([]);
  const child=await dispatch({title:"调优近防炮",firstMessage:"保持连射散布",ownedPaths:["tank"]});
  expect(child.holderBot).toBeUndefined();
  expect(bindings(store,child.id).map(r=>r.id)).toEqual([saved.id]);
  const view=()=>api.list({workspaceId:alpha.id,taskId:child.id}).uses[0];
  await vi.waitFor(()=>expect(view()?.state).toBe("provided"),{timeout:8000});
  const worker=store.listSessions({taskId:child.id})[0]!;
  const ref=practiceRef(saved);
  const checks=[{criterion:input.check,status:"verified" as const,detail:"已对照两次取样"}];
  const submit=(checkIndex:number)=>service.orchestration.submit(worker.id,"武器效果","已附逐帧结果",{
    acceptanceChecks:checks,practiceUses:[{...ref,applied:"按建议处理连射扩散",checkIndex}],
  });
  expect(()=>submit(8)).toThrow("检查项");
  const result=submit(0);
  expect(view()?.state).toBe("adopted");
  service.orchestration.review(leadSession.id,result.id,true,"逐项核对已通过");
  expect(view()).toMatchObject({state:"verified",proof:expect.stringContaining("取样")});
  const second=api.save({...input,operationId:"disable",expected:ref,enabled:false});
  expect(second.history).toHaveLength(1);
  expect(view()?.state).toBe("disabled");
  expect(currentPractices(store,child)?.live).toEqual([]);
  expect(()=>api.save({...input,expected:ref,operationId:"stale"})).toThrow();
  await expect(dispatch({title:"另一个武器",practiceRefs:[ref]})).rejects.toThrow("停用");
},20000);

// Bot 持卡 step 4 (2026-12-11): a 主控派工组 route handed to a Bot puts that Bot on the card.
function routeToBot(botId: string) {
  service.config.updateSettings({ routingConfig: {
    behaviors: [{ id: "beh-ui", key: "ui", name: "复杂 UI", description: "界面布局和交互" }, { id: "beh-code", key: "code", name: "常规开发", description: "" }],
    groups: [{ id: "grp", name: "界面组", lanes: [{ id: "lane-fb", profileId: "p-ds", model: null, isFallback: true, behaviorIds: ["beh-code"] }], botRoutes: [{ behaviorId: "beh-ui", botId }] }],
    defaultGroupId: "grp",
  } });
}

it("hands a card on a Bot route to that Bot, or to the Bot the lead names instead", async () => {
  const ui = service.bots.save({ ...bot, name: "UI 助手", model: "ui-model" });
  const other = service.bots.save({ ...bot, name: "备选" });
  routeToBot(ui.id);
  const task = await dispatch({ route: "ui" });
  expect(task).toMatchObject({ holderBot: { id: ui.id }, holderSource: "route", holderReason: "派工组「界面组」· 复杂 UI" });
  expect(store.getKv(`task.dispatch-route:${task.id}`)?.value).toBe("beh-ui");
  await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(1));
  const worker = store.listSessions({ taskId: task.id })[0]!;
  expect(worker.options).toMatchObject({ model: "ui-model" });
  expect(service.sessions.peerRoutes(worker.id)).toMatchObject({ group: null, routes: [], note: expect.stringContaining("持卡模型") });
  await expect(service.sessions.startPeer(worker.id, { text: "使用普通开发路线", route: "code" })).rejects.toThrow(/须沿用持卡模型/);
  expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
  turn("lead-turn-2");
  const switched = await dispatch({ route: "ui", holderBotId: other.id, holderReason: "备选手上没活" });
  expect(switched).toMatchObject({ holderBot: { id: other.id }, holderSource: "lead", holderReason: "备选手上没活" });
  // A lane route stays unheld.
  turn("lead-turn-3");
  expect((await dispatch({ route: "code" })).holderBot).toBeUndefined();
});

it("runs a Bot route on the fallback lane with holderBotId: null, and refuses an unavailable route Bot", async () => {
  const ui = service.bots.save({ ...bot, name: "UI 助手", model: "ui-model" });
  routeToBot(ui.id);
  const plain = await dispatch({ route: "ui", holderBotId: null, holderReason: "这次只改一行样式" });
  expect(plain.holderBot).toBeUndefined();
  expect(plain.holderReason).toBe("这次只改一行样式");
  expect(store.getKv(`task.dispatch-route:${plain.id}`)?.value).toBe("beh-ui");
  await vi.waitFor(() => expect(store.listSessions({ taskId: plain.id })).toHaveLength(1));
  expect(store.listSessions({ taskId: plain.id })[0]!.options.model).not.toBe("ui-model");
  turn("lead-turn-2");
  await expect(service.taskPlans.propose(leadSession.id, card({ route: "ui", holderBotId: null }))).rejects.toThrow("holderReason");
  await expect(service.taskPlans.propose(leadSession.id, card({ route: "code", holderBotId: null, holderReason: "r" }))).rejects.toThrow("交给 Bot 的路线");
  service.bots.save({ ...bot, name: "UI 助手", enabled: false }, ui.id);
  await expect(service.taskPlans.propose(leadSession.id, card({ route: "ui" }))).rejects.toThrow(/路线「ui（复杂 UI）」交给的 Bot 接不了这张卡.*holderBotId: null/);
});

function turn(id: string) {
  const now = new Date().toISOString();
  store.appendItem({ id, sessionId: leadSession.id, createdAt: now, type: "turn", turnId: id, state: "running", startedAt: now });
}

it("refuses making a Bot the lead above cards it holds", async () => {
  const coder = service.bots.save({ ...bot, name: "写码" });
  await dispatch({ holderBotId: coder.id, holderReason: "它熟 Host" });
  expect(() => assertDistinctLeadChain(store, { id: leadTask.id, managerTaskId: null }, coder.id)).toThrow("持有这条管理链下的执行卡");
});

// Bot 持卡 step 5 (2026-12-11): a project's 可接卡 Bot 名单 (编辑项目). Empty means every Bot may hold its cards.
it("saves a project's 可接卡 list, checks the ids and drops it with the project", () => {
  const coder = service.bots.save({ ...bot, name: "写码" });
  expect(() => service.projects.updateWorkspace(alpha.id, { allowedBotIds: "x" })).toThrow("array");
  expect(() => service.projects.updateWorkspace(alpha.id, { allowedBotIds: [coder.id, "nobody"] })).toThrow("nobody");
  expect(service.projects.updateWorkspace(alpha.id, { allowedBotIds: [coder.id, coder.id] }).allowedBotIds).toEqual([coder.id]);
  expect(store.getWorkspace(alpha.id)!.allowedBotIds).toEqual([coder.id]);
  expect(store.listWorkspaces().find((w) => w.id === alpha.id)!.allowedBotIds).toEqual([coder.id]);
  // Leaving allowedBotIds out keeps the list; an empty list clears it.
  expect(service.projects.updateWorkspace(alpha.id, { name: "alpha2" }).allowedBotIds).toEqual([coder.id]);
  expect(service.projects.updateWorkspace(alpha.id, { allowedBotIds: [] }).allowedBotIds).toBeUndefined();
  mkdirSync(join(root, "beta"));
  const beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
  service.projects.updateWorkspace(beta.id, { allowedBotIds: [coder.id] });
  service.projects.removeWorkspace(beta.id);
  expect(store.getKv(`projects.allowedBots:${beta.id}`)).toBeUndefined();
});

it("refuses a Bot off the project's 可接卡 list on dispatch, 换持卡人, candidates and the person's pick, and keeps cards it holds", async () => {
  const first = service.bots.save({ ...bot, name: "甲" });
  const second = service.bots.save({ ...bot, name: "乙" });
  const task = await dispatch({ holderBotId: first.id, holderReason: "先给甲" });
  await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(1));
  service.projects.updateWorkspace(alpha.id, { allowedBotIds: [first.id] });
  // The card 甲 already holds stays with it.
  expect(store.getTask(task.id)!.holderBot).toMatchObject({ id: first.id });
  await expect(service.taskPlans.propose(leadSession.id, { summary: "再派", tasks: [{ key: "b", title: "改 UI", firstMessage: "改", permission: "workspace-write", holderBotId: second.id, holderReason: "r" }] })).rejects.toThrow("可接卡 Bot 名单里没有「乙」");
  await expect(service.botLeads.leadHolderSet(leadSession.id, { taskId: task.id, botId: second.id, reason: "r", operationId: "z" })).rejects.toThrow("可接卡");
  const view = await service.botLeads.holderChoices(leadSession.id, { permission: "workspace-write" });
  expect(view.bots.find((item) => item.botId === second.id)).toMatchObject({ canHold: false, reason: expect.stringContaining("可接卡") });
  expect(view.bots.find((item) => item.botId === first.id)).toMatchObject({ canHold: true });
  // A planned card in another project is checked against that project's list (empty: every Bot).
  mkdirSync(join(root, "beta"));
  const beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
  // A different project's roster only applies after it joins this management tree.
  store.createTask({title:"授权范围内的另一项目",workspaceId:beta.id,topicId:topic.id,managerTaskId:leadTask.id});
  const there = await service.botLeads.holderChoices(leadSession.id, { project: beta.name, permission: "workspace-write" });
  expect(there.bots.find((item) => item.botId === second.id)).toMatchObject({ canHold: true });
  await expect(service.tasks.createTask({ title: "人选乙", workspaceId: alpha.id, executorBotId: second.id, firstSession: { profileId: "p-ds", text: "做" } })).rejects.toThrow("可接卡");
  expect(store.listTasks().filter((t) => t.title === "人选乙")).toEqual([]);
});
