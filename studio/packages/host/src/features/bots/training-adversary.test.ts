import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile, type ProjectExperience, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostError } from "../../core/shared.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { practiceRef, PROJECT_CONCLUSIONS } from "../botdata/experience.js";
import { portableSkillId } from "../botdata/skills.js";
import { Experiences } from "./experiences.js";

let root: string, project: Workspace, store: Store, host: HostService, servers: FakeServers, runtime: CodexRuntime;
let student: StudioBot, practice: ProjectExperience, api: Experiences, profiles: ModelProfile[];
const config = (name:string) => ({ name, profileId:"mock", purpose:"核对", workspaceId:project.id, memory:"", enabled:true,
  preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[project.id]} });
const skill = () => ({ workspaceId:project.id, ref:practiceRef(practice), slug:"cannon-check", botId:student.id });
const update = () => ({...practice,expected:practiceRef(practice),operationId:"update"});
const train = () => ({workspaceId:project.id,ref:practiceRef(practice),draft:config("新学习者"),operationId:"train1"});
const readPath = (path:string) => path.replaceAll("\\","/");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(),"amo-studio-test-training-"));
  vi.stubEnv("AMO_STUDIO_TEST","1");
  vi.stubEnv("AMO_STUDIO_TEST_CODEX_HOME",join(root,"fake-codex"));
  vi.stubEnv("AMO_STUDIO_TEST_PROVIDER_URL","fixture-only");
  profiles = [{id:"mock",label:"本机",runtime:"codex",provider:null,model:null}];
  store = new Store(join(root,"studio.db"));
  servers = new FakeServers(profiles);
  runtime = new CodexRuntime({store,servers,profiles});
  host = new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  const path = join(root,"original");
  mkdirSync(path);
  project = host.projects.addWorkspace({path,name:"开发"});
  student = host.bots.save(config("学习者"));
  api = new Experiences(host,raw=>host.outcomeLibrary.preview(raw),raw=>host.outcomes.preview(raw));
  const source = store.createTask({title:"武器原作",workspaceId:project.id,column:"done"});
  const note = host.outcomeLibrary.saveConclusion({workspaceId:project.id,taskId:source.id,title:"连射处理",text:"持续连射时扩大散布"});
  const selection = {workspaceId:project.id,taskId:source.id,entryId:note.id};
  const draft = api.draft({...selection,revision:host.outcomeLibrary.preview(selection).revision});
  practice = api.save({...draft,topics:["近防炮"],check:"固定角度检查收束",boundary:"尚未实机测试",enabled:true,learners:[student.id],authorIds:[],operationId:"create"});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
  vi.unstubAllEnvs();
});

it("rechecks saved skills, project access and the exact practice revision before creating any files", () => {
  const plan = api.skill(skill());
  const original = {id:"another",name:"other",source:"global",label:"本机"};
  host.bots.save({changes:{skills:[original]}},student.id);
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow();
  expect(host.bots.bot(student.id).skills).toEqual([original]);
  const current = api.skill(skill());
  const second = host.bots.save(config("其他人"));
  host.projects.updateWorkspace(project.id,{allowedBotIds:[second.id]});
  expect(()=>api.skill({...skill(),confirm:current.revision})).toThrow();
  host.projects.updateWorkspace(project.id,{allowedBotIds:[student.id]});
  api.save({...update(),enabled:false});
  expect(()=>api.skill({...skill(),confirm:current.revision})).toThrow();
  expect(existsSync(plan.path)).toBe(false);
});

it("leaves an unrelated skill directory untouched when another tool writes between preview and confirmation", () => {
  const plan = api.skill(skill());
  mkdirSync(dirname(plan.path),{recursive:true});
  const file = join(dirname(plan.path),"README.md");
  writeFileSync(file,"其他工具正在编辑");
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow();
  expect(existsSync(plan.path)).toBe(false);
  expect(readFileSync(file,"utf8")).toBe("其他工具正在编辑");
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
});

it("resolves the exported project skill in the session directory and does not fall back to the source checkout", async () => {
  const plan = api.skill(skill());
  api.skill({...skill(),confirm:plan.revision});
  const {task} = await host.tasks.createTask({title:"其他工作",workspaceId:project.id,capabilityBotIds:[student.id]});
  const context = async (path:string) => {
    const session = await host.tasks.startSession({taskId:task.id,topicId:null},project,{profileId:"mock"},path);
    return (await host.bots.botTurnContext(session.id))?.join("\n");
  };
  expect(await context(project.path)).toContain(readPath(plan.path));
  const checkout = join(root,"empty-worktree");
  mkdirSync(checkout);
  const missing = await context(checkout);
  expect(missing).toContain("未加载");
  expect(missing).not.toContain(readPath(plan.path));
  const copied = join(root,"new-worktree",".agents","skills",skill().slug,"SKILL.md");
  mkdirSync(dirname(copied),{recursive:true});
  writeFileSync(copied,plan.markdown);
  expect(await context(join(root,"new-worktree"))).toContain(readPath(copied));
});

it("refreshes an existing session after restoring a missing skill that was already configured", async () => {
  const link = {id:portableSkillId(join(skill().slug,"SKILL.md"),project.id),name:skill().slug,source:"project",label:"项目 · 公共 Agent"};
  host.bots.save({changes:{skills:[link]}},student.id);
  const {task} = await host.tasks.createTask({title:"其他工作",workspaceId:project.id,capabilityBotIds:[student.id]});
  const session = await host.tasks.startSession({taskId:task.id,topicId:null},project,{profileId:"mock"},project.path);
  const context = async () => (await host.bots.botTurnContext(session.id))?.join("\n");
  expect(await context()).toContain("未加载");
  const plan = api.skill(skill());
  expect(api.skill({...skill(),confirm:plan.revision})).toMatchObject({saved:true,attached:true});
  expect(host.bots.bot(student.id).skills).toEqual([link]);
  expect(await context()).toContain(readPath(plan.path));
});

it("keeps the assignment distinct from availability when the simulated channel disables the skill", async () => {
  const plan = api.skill(skill());
  vi.stubEnv("AMO_STUDIO_TEST_PROVIDER_URL",undefined);
  const lookup = vi.spyOn(runtime,"listProfileCommands").mockResolvedValue({commands:[
    {group:"skill",name:skill().slug,description:practice.title,skillPath:plan.path,skillDisabled:true},
  ]});
  api.skill({...skill(),confirm:plan.revision});
  const {task} = await host.tasks.createTask({title:"其他工作",workspaceId:project.id,capabilityBotIds:[student.id]});
  const session = await host.tasks.startSession({taskId:task.id,topicId:null},project,{profileId:"mock"},project.path);
  const context = (await host.bots.botTurnContext(session.id))?.join("\n");
  expect(lookup).toHaveBeenCalled();
  expect(context).toContain("未加载");
  expect(context).not.toContain(readPath(plan.path));
});

it("does not leave a discoverable skill when its target model becomes unavailable after preview", () => {
  const plan = api.skill(skill());
  profiles[0]!.unavailable = "模拟渠道已停用";
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow();
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
  expect(existsSync(plan.path)).toBe(false);
});

it("rolls back a newly written file after a failed attachment and allows a fresh confirmation", () => {
  const plan = api.skill(skill());
  const save = vi.spyOn(host.bots,"save").mockImplementationOnce(()=>{throw new HostError("conflict","模拟挂载失败");});
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow(HostError);
  expect(save).toHaveBeenCalledOnce();
  expect(existsSync(plan.path)).toBe(false);
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
  save.mockRestore();
  expect(api.skill({...skill(),confirm:api.skill(skill()).revision})).toMatchObject({saved:true,attached:true});
  expect(readFileSync(plan.path,"utf8")).toBe(plan.markdown);
  expect(host.bots.bot(student.id).skills?.map(s=>s.name)).toEqual([skill().slug]);
});

it("keeps a pre-existing identical file when saving the Bot fails, then attaches it once on retry", () => {
  const plan = api.skill(skill());
  mkdirSync(dirname(plan.path),{recursive:true});
  writeFileSync(plan.path,plan.markdown);
  const save = vi.spyOn(host.bots,"save").mockImplementationOnce(()=>{throw new HostError("conflict","另一个窗口正在写入");});
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow();
  expect(save).toHaveBeenCalledOnce();
  expect(readFileSync(plan.path,"utf8")).toBe(plan.markdown);
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
  save.mockRestore();
  api.skill({...skill(),confirm:api.skill(skill()).revision});
  expect(host.bots.bot(student.id).skills?.map(s=>s.name)).toEqual([skill().slug]);
  expect(readFileSync(plan.path,"utf8")).toBe(plan.markdown);
});

it("preserves a concurrent change to a newly exported skill if attaching the Bot fails", () => {
  const plan = api.skill(skill());
  vi.spyOn(host.bots,"save").mockImplementationOnce(()=>{
    writeFileSync(plan.path,"人工补充的说明");
    throw new HostError("conflict","模拟挂载失败");
  });
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow(HostError);
  expect(readFileSync(plan.path,"utf8")).toBe("人工补充的说明");
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
});

it("rejects a skill below an existing root-level skill that would stop discovery of that child", () => {
  const parent = join(project.path,".agents","skills","SKILL.md");
  mkdirSync(dirname(parent),{recursive:true});
  writeFileSync(parent,"---\nname: other\ndescription: 其他技能\n---\n");
  const plan = api.skill(skill());
  expect(()=>api.skill({...skill(),confirm:plan.revision})).toThrow();
  expect(existsSync(plan.path)).toBe(false);
  expect(host.bots.bot(student.id).skills ?? []).toEqual([]);
  expect(readFileSync(parent,"utf8")).toContain("其他技能");
});

it("drops a previously attached capability after the learner opts out of this project", async () => {
  const plan = api.skill(skill());
  api.skill({...skill(),confirm:plan.revision});
  const {task} = await host.tasks.createTask({title:"其他工作",workspaceId:project.id,capabilityBotIds:[student.id]});
  const session = await host.tasks.startSession({taskId:task.id,topicId:null},project,{profileId:"mock"},project.path);
  host.bots.save({changes:{preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[]}}},student.id);
  expect(()=>api.skill(skill())).toThrow();
  expect((await host.bots.botTurnContext(session.id))?.join("\n")).not.toContain(readPath(plan.path));
});

it("does not create an orphan learner when the project already has a fixed roster", () => {
  host.projects.updateWorkspace(project.id,{allowedBotIds:[student.id]});
  expect(()=>api.train(train())).toThrow(HostError);
  expect(host.bots.list().map(b=>b.id)).toEqual([student.id]);
  expect(api.list({workspaceId:project.id}).records[0]?.learners).toEqual([student.id]);
});

it("rejects a stale training request before creating a new Bot", () => {
  const request = train();
  const edited = api.save({...update(),method:"修改后的做法"});
  expect(()=>api.train(request)).toThrow(HostError);
  expect(host.bots.list().map(b=>b.id)).toEqual([student.id]);
  expect(api.list({workspaceId:project.id}).records[0]).toEqual(edited);
});

it("rolls back the Bot profile directory as well as the database if storing the learning record fails", () => {
  const before = readdirSync(join(root,"bots"));
  const write = store.setKv.bind(store);
  const failure = vi.spyOn(store,"setKv").mockImplementation((key,value)=>{
    if (key===PROJECT_CONCLUSIONS+practice.source.taskId) throw new Error("模拟经验保存失败");
    return write(key,value);
  });
  expect(()=>api.train(train())).toThrow("模拟经验保存失败");
  failure.mockRestore();
  expect(host.bots.list().map(b=>b.id)).toEqual([student.id]);
  expect(api.list({workspaceId:project.id}).records).toEqual([practice]);
  expect(readdirSync(join(root,"bots"))).toEqual(before);
});

it("does not inherit another workspace, private memory or assignment grants from a training draft", () => {
  const otherPath = join(root,"other");
  mkdirSync(otherPath);
  const other = host.projects.addWorkspace({path:otherPath,name:"另一项目"});
  const request = train();
  const result = api.train({...request,draft:{...request.draft,memory:"本地测试记忆",workspaceId:other.id,
    preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[other.id],directWork:true},assignmentPolicy:{mode:"follow",workspaceIds:[other.id]}}});
  const bot = host.bots.bot(result.bot.id);
  expect(bot.workspaceId).toBe(project.id);
  expect(bot.memory).toBe("");
  expect(bot.preferences?.workProjectIds).toEqual([project.id]);
  expect(bot.preferences?.directWork).toBeFalsy();
  expect(bot.assignmentPolicy).toBeUndefined();
  expect(api.list({workspaceId:other.id}).records).toEqual([]);
});

it("replays a successful training operation without duplicating the Bot, its credit or the learning record", () => {
  const request = train();
  api.train(request);
  const learner = host.bots.list().find(b=>b.name===request.draft.name)!;
  expect(learner).toMatchObject({workspaceId:project.id,preferences:{workProjectIds:[project.id]},memory:"",permission:"read-only"});
  const first = api.list({workspaceId:project.id}).records[0]!;
  expect(first.learners.toSorted()).toEqual([student.id,learner.id].sort());
  expect(first.authorIds).toEqual([]);
  api.train(request);
  expect(host.bots.list()).toHaveLength(2);
  expect(api.list({workspaceId:project.id}).records).toEqual([first]);
  expect(()=>api.train({...request,draft:config("另一学习者")})).toThrow(HostError);
  expect(host.bots.list()).toHaveLength(2);
});

it("does not re-export a disabled project practice via the standard outcome library", () => {
  const selection = {workspaceId:project.id,taskId:practice.source.taskId,entryId:"conclusion/"+practice.id};
  const active = host.outcomeLibrary.preview(selection);
  expect(active.text).toContain(practice.method);
  api.save({...update(),enabled:false});
  const target = store.createTask({title:"新任务",workspaceId:project.id,column:"todo"});
  expect(()=>host.outcomeLibrary.reference({...selection,targetTaskId:target.id,revision:active.revision})).toThrow();
  expect(()=>host.outcomeLibrary.preview(selection)).toThrow();
});
