import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { DEFAULT_BOT_PREFERENCES, groupSendDecision, groupTopicHistory, type GroupWorkDraft, type ModelProfile, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { readTaskCheckoutMode } from "../../store/task-worktree.js";
import { isBotDelivery } from "../checkout/bot-delivery-state.js";
import { isTaskEffectivelyReadOnly } from "../../store/execution-policy.js";
import { GROUP_COLLABORATION_PREFIX } from "../../store/kv-keys.js";
import { roleCard } from "../guide/role.js";
import { writeWorktreeSettings } from "../checkout/settings.js";
import { GroupWork } from "./group-work.js";
import { discussion, returnDiscussion, sendDiscussion } from "../bots/discussion.js";
import { Experiences } from "../bots/experiences.js";
import { practiceRef } from "../botdata/experience.js";

const profiles: ModelProfile[] = [{ id: "local", label: "本机", runtime: "codex", provider: null, model: "mock" }];
let root: string, store: Store, servers: FakeServers, host: HostService, project: Workspace;
let first: StudioBot, lead: StudioBot, groupId: string;
function boot() {
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
}
async function stop() {
  await host.stopWorkflows();
  await servers.close();
  store.close();
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-group-work-"));
  boot();
  project = host.projects.addWorkspace({ name: "游戏原型", path: root });
  const bot = { purpose: "设计", profileId: "local", workspaceId: project.id, enabled: true, memory: "" };
  first = host.bots.save({ ...bot, name: "美术" });
  lead = host.bots.save({ ...bot, name: "主创" });
  groupId = host.bots.saveGroup({ name: "游戏创作", memberIds: [first.id, lead.id] }).id;
});
afterEach(async () => { vi.restoreAllMocks(); await stop(); await removeTempDir(root); });

const group = () => new GroupWork(host, groupId);
const board = () => group().board(true);
const draft = (id: string): GroupWorkDraft => ({
  operationId: "work-" + id, workspaceId: project.id, sources: [{ postId: id }], text: "保留散布",
  target: { action: "lead", botId: lead.id, title: "战车-" + id, useWorktree: false },
});
async function note(id: string) {
  await host.bots.post(groupId, { id, text: "只做 PC " + id, targetIds: [] });
  return draft(id);
}
const preview = (d: GroupWorkDraft) => group().preview({ ...d });
const apply = (d: GroupWorkDraft, revision = preview(d).revision) => group().dispatch({ ...d, revision });
const supplement = (taskId: string, id: string): GroupWorkDraft => ({
  ...draft(id), sources: [], text: "增加过热 " + id, target: { action: "append", taskId },
});

it("rejects a clipped personal post but accepts an edited full-source preview and checks its revision",async()=>{
  const prefix="交办".repeat(3000);
  const text=prefix+"禁止发布。";
  await host.bots.post(groupId,{id:"long",text,targetIds:[]});
  const old={...draft("long"),text:prefix};
  expect(()=>preview(old)).toThrow("原消息尾部可能被截断");
  expect(()=>preview({...old,text})).toThrow("6000");
  expect(()=>preview({...old,originalLength:6001})).toThrow("截断");
  const edited={...old,originalLength:text.length,text:"核对群聊交办，禁止发布。"};
  const checked=preview(edited);
  expect(checked.message).toBe(edited.text);
  expect(()=>apply({...edited,text:"另一项工作"},checked.revision)).toThrow("重新预览");
  expect(board().cards).toHaveLength(0);
  await host.bots.post(groupId,{id:"boundary",text:prefix,targetIds:[]});
  expect(preview({...draft("boundary"),text:prefix}).message).toBe(prefix);
});

it.each(["collaborate", "relay"] as const)("binds %s to one confirmed summary and enforces the chosen order", async mode => {
  vi.spyOn(host.runtime, "replyOnly").mockResolvedValue("先检查界面，再复核布局。");
  const initial = await host.bots.post(groupId, { id: "discussion", targetIds: [first.id,lead.id], text: "先讨论",
    coordination: { mode, hostId: first.id } });
  await vi.waitFor(() => expect(host.bots.posts(groupId).find(p => p.coordination?.stage === "summary")?.replies[0]).toMatchObject({
    botId: first.id, status: "completed", result: "先检查界面，再复核布局。",
  }));
  const summary = host.bots.posts(groupId).find(p => p.coordination?.stage === "summary")!;
  const d = { ...draft("summary"), coordination: mode, sources: [{ postId: summary.id, replyId: summary.replies[0]!.id }] };
  expect(() => preview({ ...d, sources: [{ postId: initial.id, replyId: initial.replies[0]!.id }] })).toThrow(/讨论汇总/);
  expect(() => preview({ ...d, sources: [{ postId: summary.id }] })).toThrow(/讨论汇总/);
  const plan = preview(d);
  expect(board().cards).toHaveLength(0);
  await expect(group().submit({ ...d, coordination: mode === "relay" ? "collaborate" : "relay", revision: plan.revision })).rejects.toThrow(/预览/);
  const { taskId } = await group().submit({ ...d, revision: plan.revision });
  const key = GROUP_COLLABORATION_PREFIX + taskId;
  expect(JSON.parse(store.getKv(key)!.value)).toMatchObject({ mode, groupId, postId: summary.id });
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 8000 });
  const manager = board().cards[0]!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(manager)?.status).toBe("idle"), { timeout: 8000 });
  expect(roleCard(host, manager)).toContain(mode === "relay" ? "群聊接力" : "群聊协作");
  const tasks = ["检查", "复核"].map((title,i) => ({ key: "step" + i, title, firstMessage: title + "界面" }));
  const propose = () => host.taskPlans.propose(manager, { operationKey: "batch", summary: "界面检查", tasks });
  if (mode === "relay") {
    await expect(propose()).rejects.toThrow(/串联/);
    const ordered = await host.taskPlans.propose(manager, { operationKey: "series", summary: "界面接力", tasks: [tasks[0]!, { ...tasks[1]!, dependsOn:["step0"] }] });
    expect(ordered.created).toHaveLength(2);
    expect(store.listSessions({ taskId: ordered.created![1]!.taskId })).toHaveLength(0);
    await expect(propose()).rejects.toThrow(/未验收/);
  } else expect((await propose()).created).toHaveLength(2);
  expect((await group().submit({ ...d, revision: plan.revision })).taskId).toBe(taskId);
}, 20000);

function checkoutFixture() {
  const path = join(root, "tracked");
  mkdirSync(join(path, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: path, windowsHide: true });
  git("init", "-qb", "main");
  for (const name of ["a","b"]) writeFileSync(join(path, "src", name), name);
  git("add", "src");
  git("commit", "-qm", "base");
  const workspace = host.projects.addWorkspace({ name: "检出项目", path });
  const limit = (maxFiles: number) => writeWorktreeSettings(store, { checkoutMode: "sparse", projects: {
    [workspace.id]: { sparsePolicy: { alwaysInclude: ["src"], maxFiles } },
  } });
  return { workspace, limit, git };
}

function autoTeam(mode: "plan" | "direct", workspace = project) {
  for (const bot of [first, lead]) host.bots.save({ ...bot, executionMode: "full" }, bot.id);
  const policy = { mode, workspaceId: workspace.id };
  host.bots.patchGroup(groupId, { ownerId: lead.id, policy });
  const candidates = () => board().projects.find(p => p.id === workspace.id)!.autoLeads;
  const send = async (operationId: string, text: string) => {
    const round=mode==="plan" ? groupTopicHistory(host.bots.posts(groupId),workspace.id).length : undefined;
    vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify({action:mode==="direct"?"assign":"approve", changesAllowed:true,round}));
    const topicId=host.bots.posts(groupId).find(p=>!p.rootPostId)?.id ?? null;
    await host.bots.post(groupId,{id:operationId,text,organize:"discuss",targetIds:[],natural:{mode,topicId}});
    await vi.waitFor(()=>expect(groupSendDecision(host.bots.posts(groupId),policy,candidates() ?? [])).toBeDefined());
    const result=groupSendDecision(host.bots.posts(groupId),policy,candidates() ?? [])!;
    if(result.target.action!=="lead") throw new Error("Expected a lead");
    return {...result,target:result.target};
  };
  return { candidates, send };
}

it("starts one isolated lead for a clear instruction and replays the same send without posting twice", async () => {
  const { workspace, limit } = checkoutFixture();
  limit(8);
  const { candidates, send } = autoTeam("direct", workspace);
  expect(candidates()).toEqual([lead.id, first.id]);
  const d = await send("auto-direct", "请实现战斗入场动画");
  const request = { ...d, revision: preview(d).revision };
  expect(host.bots.posts(groupId).filter(p=>!p.rootPostId)).toHaveLength(1);
  const [one, two] = await Promise.all([group().submit(request), group().submit(request)]);
  expect(two.taskId).toBe(one.taskId);
  expect(readTaskCheckoutMode(store, one.taskId)).toBe("sparse");
  expect(board().cards).toMatchObject([{ taskId: one.taskId, ownerId: lead.id, title: d.text, workspaceId: workspace.id }]);
  expect(host.bots.posts(groupId).filter(p=>!p.rootPostId)).toMatchObject([{ id: d.operationId, text: d.text, targetIds: [lead.id], scope: { workspaceId: workspace.id } }]);
  await expect(group().submit({ ...request, text: "请实现另一个功能" })).rejects.toThrow();
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
}, 35_000);

it("binds approval to the newest completed project summary and consumes it only once across windows", async () => {
  const { workspace, limit } = checkoutFixture();
  limit(8);
  const { send } = autoTeam("plan", workspace);
  vi.spyOn(host.runtime, "replyOnly").mockResolvedValue("入场时展示双方阵容。");
  const discuss = async (id: string) => {
    await host.bots.post(groupId, { id, targetIds: [lead.id], text: "先讨论战斗入场动画" });
    await vi.waitFor(() => expect(host.bots.posts(groupId).find(p => p.rootPostId === id && p.coordination?.stage === "summary")?.replies[0]?.status).toBe("completed"));
    return send("approve-" + id, "就按这个方案做");
  };
  const prior = await discuss("first");
  const stale = preview(prior);
  const current = await discuss("second");
  await expect(group().submit({ ...prior, revision: stale.revision })).rejects.toThrow(/最新方案/);
  const [anchor, summary] = current.sources;
  expect(summary).toMatchObject({ replyId: expect.any(String) });
  for (const sources of [[anchor!], [anchor!, { postId: summary!.postId }], [anchor!, { postId: "second", replyId: "forged" }]])
    expect(() => preview({ ...current, sources })).toThrow(/最新方案/);
  expect(() => preview({ ...current, workspaceId: project.id })).toThrow(/项目/);
  expect(() => preview({ ...current, text: "实现战斗入场动画", sources: [anchor!] })).toThrow(/讨论/);
  expect(board().cards).toHaveLength(0);
  const approval = preview(current);
  expect(approval.message).toContain("入场时展示双方阵容。");
  const other = { ...current };
  const revision = preview(other).revision;
  const receipt = await group().submit({ ...current, revision: approval.revision });
  expect((await group().submit({ ...current, revision: approval.revision })).taskId).toBe(receipt.taskId);
  store.updateTask(receipt.taskId, { title: "已更名的任务" });
  expect((await group().submit({ ...other, revision })).taskId).toBe(receipt.taskId);
  expect(() => preview({ ...current, operationId: "manual", autoStart: undefined, sources: [summary!] })).toThrow(/已经交办/);
  expect(board().cards).toHaveLength(1);
  expect(host.bots.posts(groupId).filter(p => p.id === current.operationId)).toHaveLength(1);
}, 35_000);

it("rechecks the automatic lead after permission and manual-only changes without posting a stale instruction", async () => {
  const { candidates, send } = autoTeam("direct");
  const d = await send("recheck", "修复卡牌重复显示");
  const revision = preview(d).revision;
  host.bots.save({ ...lead, executionMode: "read-only" }, lead.id);
  expect(candidates()).toEqual([first.id]);
  await expect(group().submit({ ...d, revision })).rejects.toThrow(/执行权限/);
  const fallback = await send("fallback", d.text);
  expect(preview(fallback).botId).toBe(first.id);
  host.bots.save({ ...first, executionMode: "full", preferences: { ...DEFAULT_BOT_PREFERENCES, manualAssignmentOnly: true } }, first.id);
  expect(candidates()).toEqual([]);
  expect(() => preview(fallback)).toThrow(/带队成员/);
  expect(host.bots.posts(groupId).filter(p=>!p.rootPostId)).toHaveLength(2);
  expect(board().cards).toEqual([]);
});

it("hands over the selected proposal and all later user limits, excluding a later cost estimate as the plan",async()=>{
  const {workspace,limit}=checkoutFixture();
  limit(8);
  const {candidates}=autoTeam("plan",workspace);
  const reply=vi.spyOn(host.runtime,"replyOnly");
  for (const [id,text,answer] of [["plan","先给两个标题方案，不改正文。","方案 A 放大，方案 B 加粗。"],["cost","工期多久？不能改按钮。","两个方案工期相同。"]] as const) {
    reply.mockResolvedValueOnce(answer);
    await host.bots.post(groupId,{id,targetIds:[lead.id],text,organize:"discuss"});
    await vi.waitFor(()=>expect(host.bots.posts(groupId)[0]?.replies[0]?.result).toBe(answer));
  }
  reply.mockResolvedValueOnce('{"action":"approve","changesAllowed":true,"round":1}');
  await host.bots.post(groupId,{id:"approval",text:"按 B 方案修改。",organize:"discuss",targetIds:[],natural:{mode:"plan",topicId:"cost"}});
  const pending=()=>groupSendDecision(host.bots.posts(groupId),{mode:"plan",workspaceId:workspace.id},candidates()!);
  await vi.waitFor(()=>expect(pending()).toBeDefined());
  const {message}=preview(pending()!);
  expect(message).toContain("方案 A 放大，方案 B 加粗。");
  expect(message).toContain("不改正文");
  expect(message).toContain("不能改按钮");
  expect(message).not.toContain("两个方案工期相同");
  expect(board().cards).toEqual([]);
});

it("rejects fabricated auto-starts for discussion, changed group rules, forged anchors and different work targets", async () => {
  const { send } = autoTeam("direct");
  const d = await send("guard", "实现战斗入场动画");
  const revision = preview(d).revision;
  for (const text of ["如果实现战斗入场动画呢？", "先讨论，别开工", "他说「实现战斗入场动画」", "就按这个方案做"])
    expect(() => preview({ ...d, text, target: { ...d.target, title: text } })).toThrow(/讨论|方案/);
  for (const change of [{ autoStart: "plan" }, { direct: true }, { sources: [{ postId: "foreign" }] },
    { target: { ...d.target, useWorktree: false } }, { target: { ...d.target, title: "另一项任务" } },
    { target: { ...d.target, botId: first.id } }] as const)
    expect(() => group().preview({ ...d, ...change })).toThrow();
  host.bots.patchGroup(groupId, { policy: { mode: "review", workspaceId: project.id } });
  await expect(group().submit({ ...d, revision })).rejects.toThrow();
  expect(() => preview({ ...d, once: true })).toThrow();
  expect(host.bots.posts(groupId).filter(p=>!p.rootPostId)).toHaveLength(1);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(0);
});

it.each(["lead", "local"] as const)("preflights %s group worktrees and revalidates the preview before saving", async action => {
  const d = await note(action);
  d.target = action === "lead" ? { action, botId: lead.id, title: "测试主控", useWorktree: true } :
    { action, profileId: "local", title: "测试主控", useWorktree: true };
  const request = () => ({ ...d, revision: preview(d).revision });
  await expect(group().submit(request())).rejects.toThrow(/独立工作树/);
  const { workspace, limit } = checkoutFixture();
  d.workspaceId = workspace.id;
  limit(1);
  const over = request();
  await expect(group().submit(over)).rejects.toThrow(/上限/);
  limit(8);
  await expect(group().submit(over)).rejects.toThrow(/重新预览/);
  const revoked = group().submit(request());
  setWorkspaceAllowedBots(store, workspace.id, [first.id]);
  await expect(revoked).rejects.toThrow();
  expect(board().cards).toHaveLength(0);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(0);

  setWorkspaceAllowedBots(store, workspace.id, []);
  const input = request();
  const [created, repeated] = await Promise.all([group().submit(input), group().submit(input)]);
  expect(repeated.taskId).toBe(created.taskId);
  expect(readTaskCheckoutMode(store, created.taskId)).toBe("sparse");
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
  limit(1);
  expect((await group().submit(input)).taskId).toBe(created.taskId);
}, 35_000);

it("preserves appointment replay and only permits automatic fallback for an unspecified worktree", async () => {
  const input = { intent: "create", source: { kind: "manual" }, operationId: "from-ui", workspaceId: project.id,
    title: "开工", botId: lead.id, start: false, topic: { topicTitle: "工作区" } };
  await expect(host.botLeads.appointFromUi({ ...input, useWorktree: true })).rejects.toThrow(/独立工作树/);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(0);
  const inPlace = await host.botLeads.appointFromUi(input);
  expect(readTaskCheckoutMode(store, inPlace.taskId)).toBeUndefined();
  expect(await host.botLeads.appointFromUi({ ...input, useWorktree: true })).toEqual(inPlace);

  const { workspace, limit, git } = checkoutFixture();
  const branch = { ...input, workspaceId: workspace.id, startBranch: "main", operationId: "from-branch", useWorktree: true };
  limit(1);
  await expect(host.botLeads.appointFromUi(branch)).rejects.toThrow(/上限/);
  limit(8);
  const original = host.taskPlans.worktrees.planLocalLead.bind(host.taskPlans.worktrees);
  vi.spyOn(host.taskPlans.worktrees, "planLocalLead").mockImplementationOnce(async (...args) => {
    const register = await original(...args);
    git("commit", "--allow-empty", "-qm", "new branch head");
    return register;
  });
  await expect(host.botLeads.appointFromUi(branch)).rejects.toThrow(/分支已变化/);
  const assigned = await host.botLeads.appointFromUi(branch);
  expect(readTaskCheckoutMode(store, assigned.taskId)).toBe("sparse");
  limit(1);
  expect(await host.botLeads.appointFromUi(branch)).toEqual(assigned);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(2);
}, 30_000);

async function localLead() {
  const topic = host.topics.createTopic({ title: "本机开发" });
  const { task, session } = await host.tasks.createTask({ title: "已有主控", workspaceId: project.id, topicId: topic.id, lead: true,
    leadMode: "local", leadWorktree: false, firstSession: { profileId: "local", text: "做试玩版" } }, undefined, undefined, true);
  await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"));
  return { task, session: session! };
}

it("discusses a pinned image, survives a change to the live file and blocks stale, cross-group or revoked references",async()=>{
  const {task,session}=await localLead();
  const path=join(root,"review.png");
  writeFileSync(path,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=","base64"));
  host.outcomes.captureDelivery(task,{id:"image-delivery",taskId:task.id,sessionId:session.id,summary:"[效果图](review.png)",verification:"检查",
    state:"submitted",managerTaskId:null,createdAt:task.createdAt,updatedAt:task.updatedAt});
  const version=host.outcomes.searchable(task.id,project.id,()=>true)[0]!.version;
  const selection={workspaceId:project.id,taskId:task.id,entryId:"snapshot/"+version.id};
  const lookup=(raw:Record<string,unknown>)=>host.outcomeLibrary.preview(raw);
  const pinned=lookup(selection);
  const input={groupId,postId:"image1",targetIds:[first.id],source:{...selection,kind:"outcome",revision:pinned.revision},text:"核对构图",includeImage:true};
  const plan=discussion(host,input,lookup);
  expect(plan.result.image).toBeTruthy();
  writeFileSync(path,"changed");
  await sendDiscussion(host,{...input,revision:plan.result.revision},lookup);
  await vi.waitFor(()=>expect(host.bots.posts(groupId)[0]?.replies[0]?.status).toBe("completed"),{timeout:5000});
  const post=host.bots.posts(groupId)[0]!;
  expect(post.discussion?.image).toBe(pinned.image);
  const reply=post.replies[0]!;
  expect(store.findItems(reply.sessionId!,"user",{}).some(i=>i.type==="user"&&i.images?.[0]?.id===pinned.image)).toBe(true);
  const back={groupId,postId:post.id,replyId:reply.id};
  expect(returnDiscussion(host,back,lookup)).toMatchObject({taskId:task.id,sessionId:session.id});
  expect(()=>returnDiscussion(host,{...back,groupId:"other"},lookup)).toThrow();
  expect(()=>discussion(host,{...input,source:{...input.source,revision:"stale"}},lookup)).toThrow();
  setWorkspaceAllowedBots(store,project.id,[lead.id]);
  expect(()=>returnDiscussion(host,back,lookup)).toThrow();
},15000);

it("scopes teaching to one project and checks the exact skill preview, file conflicts and redirections",async()=>{
  const task=store.createTask({title:"原作",workspaceId:project.id,column:"done"});
  const api=new Experiences(host,r=>host.outcomeLibrary.preview(r),r=>host.outcomes.preview(r));
  const entry=host.outcomeLibrary.saveConclusion({workspaceId:project.id,taskId:task.id,title:"手感",text:"连射散布逐渐增大"});
  const selection={workspaceId:project.id,taskId:task.id,entryId:entry.id};
  const d=api.draft({...selection,revision:host.outcomeLibrary.preview(selection).revision});
  const saved=api.save({...d,topics:["近防炮"],check:"核对散布截图",enabled:true,learners:[first.id],authorIds:[],operationId:"skill"});
  const exportIt={workspaceId:project.id,ref:practiceRef(saved),slug:"cannon-report",botId:first.id};
  const pending=api.skill(exportIt);
  expect(existsSync(pending.path)).toBe(false);
  expect(()=>api.skill({...exportIt,slug:"../escape"})).toThrow();
  expect(()=>api.skill({...exportIt,slug:"another",confirm:pending.revision})).toThrow();
  expect(api.skill({...exportIt,confirm:pending.revision})).toMatchObject({attached:true,saved:true});
  expect(readFileSync(pending.path,"utf8")).toBe(pending.markdown);
  const catalog=await host.bots.skillCatalog({workspaceId:project.id,profileId:first.profileId});
  expect(catalog.skills.some(s=>s.id===host.bots.bot(first.id).skills?.[0]?.id)).toBe(true);
  writeFileSync(pending.path,"local edit");
  expect(()=>api.skill({...exportIt,confirm:api.skill(exportIt).revision})).toThrow("未覆盖");
  const other=join(root,"another");
  mkdirSync(other);
  const otherProject=host.projects.addWorkspace({path:other,name:"其他"});
  expect(api.list({workspaceId:otherProject.id,botId:first.id}).records).toHaveLength(0);
  expect(()=>api.skill({...exportIt,workspaceId:otherProject.id})).toThrow();
  const escape=join(root,".agents","skills","linked");
  symlinkSync(other,escape,process.platform==="win32"?"junction":"dir");
  const link={...exportIt,slug:"linked"};
  expect(()=>api.skill({...link,confirm:api.skill(link).revision})).toThrow("重定向");
  expect(existsSync(join(other,"SKILL.md"))).toBe(false);
});

it("repairs a failed local receipt only when the original work really starts on the same card",async()=>{
  const d=await note("local-retry");
  d.target={action:"local",profileId:"local",title:"按原要求恢复",useWorktree:false};
  const input={...d,revision:preview(d).revision};
  vi.spyOn(host.runtime,"startSession").mockRejectedValueOnce(new Error("模拟离线"));
  const receipt=await group().submit(input);
  expect(receipt.state).toBe("failed");
  const opening=store.getTask(receipt.taskId)!.firstMessage!;
  const session=await host.tasks.addSession(receipt.taskId,{profileId:"local",text:opening},undefined,undefined,true);
  // Starting a session can return before the mock runtime acknowledges its deferred first turn.
  await vi.waitFor(()=>expect(store.findItems(session.id,"user",{}).some(i=>i.type==="user" && !i.delivery && i.text.includes(opening))).toBe(true),{timeout:8000});
  expect(board().cards[0]?.receipt.state).toBe("delivered");
  expect((await group().submit(input)).taskId).toBe(receipt.taskId);
},15000);

it("binds an explicit read-only group audit to the lead and its children", async () => {
  const d = await note("read-group");
  d.text = "只读核对方案可行性";
  const { taskId } = await group().submit({ ...d, revision: preview(d).revision });
  expect(isTaskEffectivelyReadOnly(store, taskId)).toBe(true);
  expect(isBotDelivery(store, taskId)).toBe(false);
});

it.each(["execute","lead"] as const)("isolates new %s work from quoted instructions and refuses to fall back without a Git base", async action => {
  const d = await note("instruction");
  await host.bots.post(groupId, { id: "quoted", text: "只读评估，不修改文件", targetIds: [] });
  d.sources.push({ postId: "quoted" });
  d.target = action === "execute" ? { action, botId: first.id, title: "制作战车" } : { action, botId: lead.id, title: "制作战车", useWorktree: true };
  d.text = "按第一版方案修改项目";
  expect(preview(d).useWorktree).toBe(true);
  expect(preview(d).message).toContain("只读评估");
  await expect(group().submit({ ...d, revision: preview(d).revision })).rejects.toThrow(/Git 提交|独立工作树/);
  expect(board().cards).toHaveLength(0);
  const { workspace } = checkoutFixture();
  d.workspaceId = workspace.id;
  const input = { ...d, revision: preview(d).revision };
  const { taskId } = await group().submit(input);
  expect((await group().submit(input)).taskId).toBe(taskId);
  expect(isBotDelivery(store, taskId)).toBe(true);
  if (action === "lead") return expect(host.taskPlans.worktrees.hasLeadTree(taskId, workspace.id)).toBe(true);
  const checkout = store.listSessions({ taskId })[0]!.cwd;
  expect(checkout).toBeTruthy();
  expect(checkout).not.toBe(workspace.path);
}, 20_000);

it.each(["local","execute"] as const)("keeps one task for explicit %s work and replays it", async action => {
  const d = await note(action);
  if (action === "execute") d.text = "只读检查，不修改任何文件";
  d.target = action==="local" ? {action, profileId:"local",title:"模型主控",useWorktree:false} : {action, botId:first.id,title:"单人检查"};
  const input = { ...d, revision:preview(d).revision };
  const result = await group().submit(input);
  expect(result.state).not.toBe("failed");
  expect((await group().submit(input)).taskId).toBe(result.taskId);
  expect(board().cards.map(c=>c.taskId)).toEqual([result.taskId]);
  const task=store.getTask(result.taskId)!;
  if (action==="local") expect(task.leadMode).toBe("local");
  else {
    expect(task.holderBot?.id).toBe(first.id);
    expect(isTaskEffectivelyReadOnly(store, task.id)).toBe(true);
    expect(isBotDelivery(store, task.id)).toBe(false);
  }
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:4000});
});

it("quotes just the selected completed reply, checks its group and separates speaking from leading", async () => {
  const other = host.bots.saveGroup({ name: "隔壁", memberIds: [first.id, lead.id] });
  await host.bots.post(other.id, { id: "foreign", targetIds: [], text: "不应送达" });
  expect(() => preview(draft("foreign"))).toThrow("本群");
  await host.bots.post(groupId, { id: "talk", targetIds: [first.id, lead.id], text: "讨论看看" });
  await vi.waitFor(() => expect(host.bots.posts(groupId)[0]?.replies.map(r => r.status)).toEqual(["completed", "completed"]));
  const [a,b] = host.bots.posts(groupId)[0]!.replies;
  const d = draft("talk");
  d.sources = [{ postId: "talk", replyId: a!.id }];
  expect(() => preview({ ...d, sources: [{ postId: "talk", replyId: "missing" }] })).toThrow();
  const p = preview(d);
  expect(p.botId).toBe(lead.id);
  expect(p.message).toContain(a!.result!.split("\n")[0]);
  expect(p.message.match(/^> /gm)).toHaveLength(a!.result!.split("\n").length);
  expect(b!.id).not.toBe(a!.id);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(0);
  expect(board().cards).toHaveLength(0);
  host.bots.patchGroup(groupId, { memberIds: [lead.id] });
  expect(() => apply(d,p.revision)).toThrow();
});

it("commits one root for concurrent confirmation, recovers the receipt, and keeps the task when deleting its group", async () => {
  const d = await note("one");
  const rev = preview(d).revision;
  const other = { ...d, operationId: "second-window" };
  const second = preview(other).revision;
  const r = apply(d,rev);
  expect(apply(other,second).taskId).toBe(r.taskId);
  expect(() => apply({ ...d, text: "改工作" },rev)).toThrow();
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 5000 });
  expect(host.bots.work.board(lead.id).cards.find(c => c.taskId === r.taskId)?.roles).toContain("lead");
  await vi.waitFor(() => expect(board().cards[0]?.blocked).toBeUndefined());
  const follow = supplement(r.taskId, "more");
  const fp = preview(follow);
  apply(follow, fp.revision);
  expect(apply(follow, fp.revision).taskId).toBe(r.taskId);
  await vi.waitFor(() => expect(board().cards[0]?.receipt).toMatchObject({ action: "append", state: "delivered" }));
  const sessionId = board().cards[0]!.sessionId!;
  expect(store.findItems(sessionId, "user", {}).filter(i => i.type === "user" && i.text.includes(follow.text))).toHaveLength(1);
  expect(host.bots.posts(groupId)).toHaveLength(1);
  await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"));
  await stop();
  boot();
  expect(apply(d, rev).taskId).toBe(r.taskId);
  expect(board().cards.map(c => c.taskId)).toEqual([r.taskId]);
  await host.bots.removeGroup(groupId);
  expect(store.getTask(r.taskId)?.lead).toBe(true);
  expect(() => board()).toThrow("找不到");
});

it("keeps child progress local to its live group card and controls only the current appointed lead", async () => {
  const { taskId } = apply(await note("progress"));
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 5000 });
  const term = host.botLeads.currentTerm(taskId)!;
  await vi.waitFor(() => expect(store.getSession(term.sessionId!)?.status).toBe("idle"));
  const expectedTerm = { termId: term.termId, generation: term.generation };
  expect(board().cards[0]?.leadControl).toEqual({ ...expectedTerm, paused: false });
  const context = { workspaceId: project.id, managerTaskId: taskId, topicId: store.getTask(taskId)!.topicId };
  const worker = store.createTask({ ...context, title: "制作界面", column: "doing" });
  const checker = store.createTask({ ...context, title: "核对界面", column: "review" });
  const hidden = store.createTask({ ...context, title: "已移除的检查" });
  store.updateTask(hidden.id, { archivedAt: new Date().toISOString() });
  store.createTask({ ...context, title: "其他任务", managerTaskId: null });
  const result = { managerTaskId: taskId, summary: "内部报告", verification: "未公开的核对记录", updatedAt: worker.updatedAt };
  store.setKv("task-results:" + worker.id, JSON.stringify([{ ...result, id: "fix", taskId: worker.id, state: "returned" }]));
  store.setKv("task-results:" + checker.id, JSON.stringify([{ ...result, id: "inspection", taskId: checker.id, state: "submitted",
    sessionId: "checker", recheck: { sourceTaskId: worker.id, sourceResultId: "fix" } }]));
  const steps = board().cards[0]!.steps!;
  expect(steps).toHaveLength(2);
  expect(steps).toContainEqual(expect.objectContaining({ taskId: worker.id, activity: "returned" }));
  expect(steps).toContainEqual(expect.objectContaining({ taskId: checker.id, recheck: "等待修复通过后复验" }));
  expect(JSON.stringify(steps)).not.toMatch(/内部报告|未公开的核对记录/);
  expect(JSON.stringify(host.bots.posts(groupId))).not.toContain("制作界面");
  host.botLeads.control(taskId, { operationId: "pause-progress", action: "pause", expectedTerm });
  expect(board().cards[0]?.leadControl).toEqual({ ...expectedTerm, paused: true });
  expect(board().cards[0]?.blocked).toBeTruthy();
  await vi.waitFor(() => expect(host.sessions.isInterrupting(term.sessionId!)).toBe(false));
  host.botLeads.control(taskId, { operationId: "resume-progress", action: "resume", expectedTerm });
  expect(board().cards[0]?.leadControl).toEqual({ ...expectedTerm, paused: false });
  expect(store.getTask(worker.id)?.column).toBe("doing");
});

it("appends to the existing local lead once, even with more than 100 posts, and never silently reopens it", async () => {
  const {task, session} = await localLead();
  const d: GroupWorkDraft = { ...await note("original"), target: { action: "append", taskId: task.id } };
  const rev = preview(d).revision;
  expect(apply(d, rev).taskId).toBe(task.id);
  expect(apply(d, rev).taskId).toBe(task.id);
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"));
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  for (let i = 0; i < 101; i++) await note("later" + i);
  expect(host.bots.posts(groupId).some(p => p.id === "original")).toBe(false);
  expect(board().cards).toHaveLength(1);
  const follow = supplement(task.id, "next");
  const before = preview(follow);
  store.updateTask(task.id, { column: "review" });
  expect(() => apply(follow, before.revision)).toThrow("原卡");
  expect(board().cards[0]?.blocked).toBeTruthy();
  expect(store.findItems(session.id, "user", {}).filter(i => i.type === "user" && i.text.includes("保留散布"))).toHaveLength(1);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
  expect(store.getTask(task.id)?.leadMode).toBe("local");
});

it("rejects paused sessions, unlinked appends, renamed recipients and project revocation before committing", async () => {
  const {task, session} = await localLead();
  expect(() => preview(supplement(task.id, "unlinked"))).toThrow();
  const d = await note("candidate");
  const p = preview(d);
  host.bots.patch(lead.id, { name: "新主创" });
  expect(() => apply(d,p.revision)).toThrow();
  const a: GroupWorkDraft = { ...d, target: { action: "append", taskId: task.id } };
  const pv = preview(a);
  host.sessions.inbox.pause(session.id);
  expect(() => apply(a,pv.revision)).toThrow("暂停");
  const fresh = preview(d);
  setWorkspaceAllowedBots(store,project.id,[first.id]);
  expect(() => apply(d, fresh.revision)).toThrow();
  expect(board().cards).toEqual([]);
});

it("invalidates a preview across handoff, then routes only to the accepted successor and hides revoked work", async () => {
  const { taskId } = apply(await note("handoff"));
  await vi.waitFor(() => expect(board().cards[0]?.blocked).toBeUndefined(), { timeout: 5000 });
  const old = board().cards[0]!;
  const d = supplement(taskId, "handoff-note");
  const start = preview(d);
  const term = host.botLeads.currentTerm(taskId)!;
  host.botLeads.control(taskId, { action: "replace", expectedTerm: term, botId: first.id, operationId: "group-work-handoff" });
  await vi.waitFor(() => {
    const card = board().cards[0]!;
    expect(card.ownerId).toBe(first.id);
    expect(card.blocked).toBeUndefined();
    expect(card.recipientKey).not.toBe(old.recipientKey);
  }, { timeout: 5000 });
  expect(() => apply(d, start.revision)).toThrow("重新预览");
  const now = board().cards[0]!;
  expect(preview(d).botId).toBe(first.id);
  apply(d);
  const sent = (session: string) => store.findItems(session, "user", {}).filter(i => i.type === "user" && !i.delivery && i.text.includes(d.text));
  await vi.waitFor(() => expect(sent(now.sessionId!)).toHaveLength(1));
  expect(sent(old.sessionId!)).toHaveLength(0);
  setWorkspaceAllowedBots(store, project.id, [lead.id]);
  expect(board().cards).toHaveLength(0);
  expect(() => preview(supplement(taskId, "no-scope"))).toThrow();
}, 15000);

it("expires a queued local follow-up if the original lead ends before the inbox can deliver it", async () => {
  const {task, session} = await localLead();
  const canDispatch = host.sessions.inbox.canAutoDispatch;
  host.sessions.inbox.canAutoDispatch = () => false;
  const d: GroupWorkDraft = { ...await note("pending"), target: { action: "append", taskId: task.id } };
  const rev = preview(d).revision;
  expect(apply(d, rev).state).toBe("queued");
  store.updateTask(task.id, { column: "done" });
  host.sessions.inbox.canAutoDispatch = canDispatch;
  await host.sessions.inbox.flush(session.id);
  expect(board().cards[0]?.receipt.state).toBe("failed");
  expect(store.findItems(session.id, "user", {}).find(i => i.type === "user" && i.text.includes(d.text))).toMatchObject({ delivery: "expired" });
});

it("checks the appointed recipient's project again when a held supplement reaches the inbox", async () => {
  const { taskId } = apply(await note("revoked"));
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 5000 });
  const session = board().cards[0]!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(session)?.status).toBe("idle"));
  const canDispatch = host.sessions.inbox.canAutoDispatch;
  host.sessions.inbox.canAutoDispatch = () => false;
  const d = supplement(taskId, "revoked-note");
  apply(d);
  const item = () => store.findItems(session, "user", {}).find(i => i.type === "user" && i.text.includes(d.text));
  await vi.waitFor(() => expect(item()).toMatchObject({ delivery: "held" }));
  setWorkspaceAllowedBots(store, project.id, [first.id]);
  host.sessions.inbox.canAutoDispatch = canDispatch;
  await host.sessions.inbox.flush(session);
  expect(item()).toMatchObject({ delivery: "expired" });
  expect(board().cards).toHaveLength(0);
}, 15000);

it("retries the first message on the same root after failed delivery", async () => {
  const d = await note("recover");
  const rev = preview(d).revision;
  vi.spyOn(host.runtime,"resend").mockRejectedValueOnce(new Error("模拟投递失败"));
  const { taskId } = apply(d, rev);
  await vi.waitFor(() => expect(host.botLeads.currentTerm(taskId)?.runState).toBe("failed"), { timeout: 5000 });
  expect(board().cards[0]?.receipt.state).toBe("failed");
  expect(apply(d, rev).taskId).toBe(taskId);
  const term = host.botLeads.currentTerm(taskId)!;
  host.botLeads.control(taskId, { operationId: "resume-group", action: "retry-start", expectedTerm: term });
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 5000 });
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
}, 15000);

// Match the observed workload, without copying the person's prompts, assets or review outcomes.
it("keeps one group card across 13 managed children and 34 submissions, including borrowed and owned work", async () => {
  const workspaceId = project.id;
  const old = store.createTask({ title: "旧原型", workspaceId, column: "done" });
  const entry = host.outcomeLibrary.saveConclusion({ workspaceId, taskId: old.id, title: "射击手感", text: "连射时逐渐扩大散布，停火后收束。" });
  const selection = { workspaceId, taskId: old.id, entryId: entry.id };
  const api = new Experiences(host, r => host.outcomeLibrary.preview(r), r => host.outcomes.preview(r));
  const practice = api.save({ ...api.draft({ ...selection, revision: host.outcomeLibrary.preview(selection).revision }),
    topics: ["近防炮"], check: "核对连射和停火的散布", enabled: true, learners: [first.id], authorIds: [], operationId: "save" });
  const opening = { ...await note("large"), text: "按原型提案开工，保留射击反馈" };
  const input = { ...opening, revision: preview(opening).revision };
  const { taskId } = await group().submit(input);
  await vi.waitFor(() => expect(board().cards[0]?.receipt.state).toBe("delivered"), { timeout: 8000 });
  const manager = board().cards[0]!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(manager)?.status).toBe("idle"), { timeout: 8000 });
  const choices = await host.botLeads.holderChoices(manager, { query: "近防炮" });
  expect(choices.bots[0]).toMatchObject({ botId: first.id, canCollaborate: true, preferred: true, examples: [{ id: practice.id, relation: "已学习" }] });
  expect(choices.experiences).toMatchObject([practiceRef(practice)]);
  const titles = ["近防炮调优", "图标", "地图", "地形", "载具", "场景", "音效", "平衡", "镜头", "结算", "说明", "打包", "验收"];
  const rounds = [8, 4, 3, 3, 3, 3, 2, 2, 2, 1, 1, 1, 1];
  const plan = await host.taskPlans.propose(manager, { summary: "拆分原型试制和验收", operationKey: "split",
    tasks: titles.map((title, i) => ({ key: "part-" + i, title, firstMessage: "核对" + title,
      ...(i === 0 ? { capabilityBotIds: [first.id] } : i === 1 ? { holderBotId: first.id, holderReason: "设计图标" } : {}),
      ...(i === 12 ? { dependsOn: ["part-0", "part-1"] } : {}) })) });
  const children = plan.created!.map(c => c.taskId);
  expect(children).toHaveLength(13);
  const session = (id: string) => store.listSessions({ taskId: id })[0];
  expect(session(children[12]!)).toBeUndefined();
  const extra = supplement(taskId, "only-for-lead");
  const revision = preview(extra).revision;
  apply(extra, revision);
  apply(extra, revision);
  await vi.waitFor(() => expect(board().cards[0]?.receipt).toMatchObject({ action: "append", state: "delivered" }), { timeout: 10000 });
  const copies = (id: string, text: string) => store.listSessions({ taskId: id }).flatMap(s =>
    store.findItems(s.id, "user", {}).filter(item => item.type === "user" && item.text.includes(text)).map(() => s.id));
  const checkMessages = () => {
    expect(copies(taskId, opening.text)).toEqual([manager]);
    expect(copies(taskId, extra.text)).toEqual([manager]);
    expect(children.flatMap(id => copies(id, extra.text))).toHaveLength(0);
  };
  const turns = (id: string) => {
    const thread = store.getSession(id)?.runtimeRef;
    return servers.fakes.get("local")!.calls.filter(c => c.method === "turn/start" &&
      (c.params as { threadId?: string }).threadId === thread).map(c => JSON.stringify(c.params));
  };
  expect(turns(manager).filter(t => t.includes(opening.text))).toHaveLength(1);
  expect(turns(manager).filter(t => t.includes(extra.text))).toHaveLength(1);
  const { orchestration } = host;
  for (const [i, id] of children.entries()) {
    if (i === 12) await host.taskPlans.startReady();
    await vi.waitFor(() => expect(session(id)?.status).toBe("idle"), { timeout: 8000 });
    const worker = session(id)!;
    const inputs = turns(worker.id);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.some(t => t.includes(extra.text))).toBe(false);
    expect(inputs.some(t => t.includes(practice.method))).toBe(i === 0);
    const uses = () => api.list({ workspaceId, taskId: id }).uses;
    if (i === 0) {
      expect(uses()).toMatchObject([{ state: "provided", ref: practiceRef(practice) }]);
      expect(store.getTask(id)?.holderBot).toBeUndefined();
      expect(store.getTask(id)?.capabilityBots?.map(b => b.id)).toEqual([first.id]);
    } else expect(uses()).toHaveLength(0);
    for (let n = 1; n <= rounds[i]!; n++) {
      const final = n === rounds[i];
      // The mock receives turn/start before the Host receives turn/started. The prior "idle" isn't a receipt for this return.
      const previousTurn = store.latestWorkTurn(worker.id)?.id;
      const result = orchestration.submit(worker.id, titles[i] + " 第 " + n + " 版", "核对了本轮记录", {
        acceptanceChecks: [{ criterion: i ? "本项要求" : practice.check, status: "verified", detail: i ? "样例逐项通过" : "连射散布扩大，停火已收束" }],
        ...(!i && final ? { practiceUses: [{ ...practiceRef(practice), applied: "沿用散布变化", checkIndex: 0 }] } : {}),
      });
      if (i === 1) expect(result.submittedByBotId).toBe(first.id);
      orchestration.review(manager, result.id, final, final ? "核对通过" : "补齐第 " + n + " 轮说明");
      if (!final) {
        // A synchronous resubmission would expire the return notice without exercising delivery.
        await vi.waitFor(() => {
          expect(turns(worker.id).some(t => t.includes("直属主控退回交付") && t.includes(result.id))).toBe(true);
          const settled = store.latestWorkTurn(worker.id);
          expect(settled?.id).not.toBe(previousTurn);
          expect(settled?.state).toBe("completed");
          expect(store.getSession(worker.id)?.status).toBe("idle");
        }, { timeout: 8000 });
      }
    }
    if (!i) {
      expect(uses()).toMatchObject([{ state: "verified", ref: practiceRef(practice) }]);
      expect(board().cards[0]?.work.progress).toEqual({ accepted: 1, total: 13 });
    }
  }
  const history = children.flatMap(id => orchestration.results(id));
  expect(history).toHaveLength(34);
  expect(history.filter(row => row.state === "returned")).toHaveLength(21);
  expect(children.filter(id => store.getTask(id)?.column === "done")).toHaveLength(13);
  expect(orchestration.results(old.id)).toHaveLength(0);
  expect(host.tasks.deliveryMode(store.getTask(taskId)!)?.mode).toBe("auto");
  orchestration.setDeliveryMode(taskId, "strict");
  const total = orchestration.submit(manager, "汇总十三项成果", "逐项核对最终版", {
    acceptanceChecks: [{ criterion: "分项验收", status: "verified", detail: "已验收十三项" }],
  });
  const progress = { accepted: 13, total: 13 };
  expect(board().cards).toMatchObject([{ taskId, work: { activity: "review", progress } }]);
  orchestration.reviewByUser(taskId, total.id, true, "整体验收通过");
  checkMessages();
  await stop();
  boot();
  expect((await group().submit(input)).taskId).toBe(taskId);
  expect(apply(extra, revision)).toMatchObject({ taskId, action: "append", state: "delivered" });
  expect(children.flatMap(id => host.orchestration.results(id))).toHaveLength(34);
  checkMessages();
  expect(board().cards).toMatchObject([{ taskId, work: { activity: "accepted", progress } }]);
  expect(host.bots.posts(groupId)).toHaveLength(1);
  expect(host.bots.list()).toHaveLength(2);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
}, 60_000);
