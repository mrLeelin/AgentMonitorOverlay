import { groupTool,groupCall } from "../bots/chat-tools.test-support.js";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { DEFAULT_BOT_PREFERENCES, groupSendDecision, groupTopicHistory, withFileRefs, type GroupWorkDraft, type ModelProfile, type StudioBot, type Workspace } from "@amo-studio/protocol";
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

function directRoom() {
  const {workspace,limit}=checkoutFixture();
  limit(8);
  host.bots.save({...lead,purpose:"群主，负责统筹",executionMode:"read-only"},lead.id);
  host.bots.save({...first,purpose:"Git 版本管理",executionMode:"full"},first.id);
  host.bots.patchGroup(groupId,{ownerId:lead.id,policy:{mode:"direct",workspaceId:workspace.id}});
  const assessment=vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  const model=vi.spyOn(host.runtime,"replyOnly");
  const posts=()=>host.bots.posts(groupId);
  const message=(id:string,text:string,topicId:string|null=null,targetIds:string[]=[])=>({id,text,targetIds,organize:"discuss",
    natural:{mode:"direct",topicId,defaultWorkspaceId:workspace.id,autoDispatch:true},scope:{workspaceId:workspace.id}});
  const finish=async(id:string)=>{
    const reply=()=>posts().find(p=>p.rootPostId===id && p.coordination?.stage==="summary")?.replies[0]?.result;
    await vi.waitFor(()=>expect(reply()).toBeTruthy(),{timeout:8000});
    return reply()!;
  };
  const send=async(...args:Parameters<typeof message>)=>{
    const payload=message(...args);
    await host.bots.post(groupId,payload);
    return finish(payload.id);
  };
  return {model,message,workspace,posts,finish,send,assessment};
}

// Exercise the existing, explicitly tracked path separately from a one-off operation.
const assignCommit='{"action":"assign","kind":"commit","inline":false,"member":1,"changesAllowed":true}';
const confirmCommit='{"action":"assign","kind":"commit","member":1,"changesAllowed":true,"evidence":"请提交 Git"}';
const delegateCommit='{"action":"delegate","kind":"commit","member":1,"changesAllowed":true,"round":1}';
const confirmDelegate='{"action":"delegate","kind":"commit","inline":false,"member":1,"round":1,"viaChair":true,"changesAllowed":true,"evidence":"那你自己叫人负责啊"}';

it.each([
  ["小夏，能不能请你找个人把现有改动在本地提交一下？不用推送。","commit",true,"小夏，能不能请你找个人把现有改动在本地提交一下？",true],
  ["请把变更在本地存成一笔 Git 记录。","commit",true,"请把变更在本地存成一笔 Git 记录。",false],
  ["先查一下现在有什么改动，整理好直接提交 Git，先别推。","commit",true,"整理好直接提交 Git",false],
  ["把标题字重改一下，其他地方别动，不要提交 Git。","execute",true,"把标题字重改一下",false],
  ["主创，这次你自己决定找谁处理，帮我把登录后闪退的问题修一下。","execute",true,"帮我把登录后闪退的问题修一下",true],
  ["跑一遍现有回归，筛出失败项，代码保持原样。","execute",false,"跑一遍现有回归",false],
  ["带团队核对变动，不碰任何源文件。","lead",false,"带团队核对变动",false],
] as const)("dispatches the scope chosen in context without interpreting the wording: %s",async(raw,kind,changesAllowed,clause,viaChair)=>{
  const {model,send,workspace}=directRoom();
  const text=raw.replace("小夏",lead.name);
  const evidence=clause.replace("小夏",lead.name);
  const fields={action:"assign",kind,changesAllowed,...(kind==="commit" && {inline:false}),...(viaChair?{viaChair}:{})};
  model.mockImplementationOnce(groupTool({...fields,member:1,evidence}));
  const answer=await send("job",text);
  expect(board().cards,answer).toHaveLength(1);
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const card=board().cards[0]!;
  const session=store.getSession(card.sessionId!)!;
  expect(card).toMatchObject({ownerId:first.id,workspaceId:workspace.id,receipt:{action:kind==="lead"?"lead":"execute"}});
  expect(isTaskEffectivelyReadOnly(store,card.taskId)).toBe(!changesAllowed);
  expect(store.findItems(session.id,"user")[0]).toMatchObject({text:expect.stringContaining(text)});
  if (kind!=="lead") {
    expect((session.cwd??workspace.path)===workspace.path).toBe(kind==="commit");
    if (!changesAllowed) expect(session.options).toMatchObject({permission:"read-only",executionMode:"read-only"});
  }
  if (!changesAllowed) {
    const calls=servers.fakes.get("local")!.calls;
    expect(calls.findLast(c=>c.method==="thread/start")?.params).toMatchObject({sandbox:"read-only",approvalPolicy:"never"});
    expect(calls.findLast(c=>c.method==="turn/start")?.params).toMatchObject({threadId:session.runtimeRef,approvalPolicy:"never",sandboxPolicy:{type:"readOnly",networkAccess:false}});
  }
  expect(model).toHaveBeenCalledTimes(1);
},20000);

it("lets an explicitly named read-only chair perform a read-only assignment without borrowing another member's grant",async()=>{
  const {model,send}=directRoom();
  const text="主创，亲自跑一下现有检查，保持文件不变。";
  const fields={action:"assign",kind:"execute",changesAllowed:false};
  model.mockImplementationOnce(groupTool({...fields,member:2,evidence:text}));
  const answer=await send("review",text);
  expect(board().cards,answer).toMatchObject([{ownerId:lead.id}]);
  expect(JSON.parse(model.mock.calls[0]![0].text).可用团队[1]).toMatchObject({姓名:lead.name,群主:true,可接只读工作:true,可接写入工作:false,执行权限:"read-only",可申请运行脚本:false});
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const card=board().cards[0]!;
  expect(isTaskEffectivelyReadOnly(store,card.taskId)).toBe(true);
  expect(store.getSession(card.sessionId!)?.options.permission).toBe("read-only");
},20000);

it("rejects contradictory permission, missing scope and unverified delegation before dispatch",async()=>{
  const {model,send,posts}=directRoom();
  const text="主创，麻烦组织一次核对。";
  const fields={action:"assign",kind:"execute",changesAllowed:false,viaChair:true};
  model.mockImplementationOnce(groupTool({...fields,kind:"commit"}))
    .mockImplementationOnce(groupTool({...fields,kind:undefined,changesAllowed:true}))
    .mockImplementationOnce(groupTool({...fields,member:2,evidence:text,changesAllowed:true}));
  await send("bad",text);
  await send("missing",text,"bad");
  await send("different",text,"missing");
  for(const id of ["bad","missing","different"]) expect(posts().find(p=>p.id===id)?.coordination?.resolution).toBe("blocked");
  expect(model).toHaveBeenCalledTimes(3);
  expect(board().cards).toHaveLength(0);
});

it("routes an actual follow-up from a read-only chair, retaining user constraints and no assistant authority",async()=>{
  const {workspace,model,send,posts,message}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"unavailable"}))
    .mockResolvedValueOnce("我自己无法直接提交。建议顺便推送到远程。")
    .mockImplementationOnce(groupTool(confirmDelegate));
  const original="把项目提交一下 Git，只提交 src/a。", middle="你不能直接提交 Git 吗？记得不推送。", follow="那你自己叫人负责啊。";
  await send("original",original);
  await send("question",middle,"original",[lead.id]);
  await send("delegate",follow,"question");
  expect(posts().find(row=>row.id==="delegate")?.coordination?.resolution,posts()[0]?.replies[0]?.result).toBe("dispatch");
  const verification=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(verification).toMatchObject({议题:follow,上下文:[{本人:original},{本人:middle,回复:expect.stringContaining("顺便推送")}]});
  expect(verification.可用团队[0]).toMatchObject({编号:1,姓名:first.name});
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:8000});
  const card=board().cards[0]!;
  expect(card).toMatchObject({title:original,ownerId:first.id,workspaceId:workspace.id,receipt:{action:"execute"}});
  const session=store.getSession(card.sessionId!)!;
  expect(session.cwd??workspace.path).toBe(workspace.path);
  expect(store.getTask(card.taskId)).toMatchObject({commissionedWork:true});
  expect(isTaskEffectivelyReadOnly(store,card.taskId)).toBe(false);
  const input=store.findItems(session.id,"user")[0]!;
  expect(input).toMatchObject({text:expect.stringContaining([original,middle,follow].join("\n\n"))});
  expect(JSON.stringify(input)).not.toContain("顺便推送");
  await host.bots.post(groupId,message("delegate",follow,"question"));
  expect(board().cards).toHaveLength(1);
  expect(model).toHaveBeenCalledTimes(3);
  model.mockImplementationOnce(groupTool({"action":"delegate","kind":"commit","changesAllowed":true,"round":3}));
  expect(await send("again","再让人处理一下","delegate")).toContain("已有交办记录");
  expect(board().cards).toHaveLength(1);
},20000);

it("turns a short invitation to try the proposed visual into one isolated design job, not a full development lead",async()=>{
  const {model,send,posts,workspace,message}=directRoom();
  host.bots.save({...first,purpose:"负责界面视觉设计和试稿",executionMode:"standard"},first.id);
  const proposal="我想把卡册重新设计成宽屏三栏，保留卡面。先出一张高清视觉效果图，确认后再进入 Unity 实现，最后截图检查。";
  const trial={action:"trial",round:3,member:1,title:"卡册 · 视觉效果图",request:"只做卡册宽屏样稿，在交付正文中附图。"};
  model.mockResolvedValueOnce("可以调整视觉方向。")
    .mockImplementationOnce(groupTool({"action":"unavailable"}))
    .mockResolvedValueOnce(proposal)
    .mockImplementationOnce(groupTool(trial));
  await send("feedback","这个看起来太像手游了。");
  await send("prior","对的 确实你安排吧","feedback");
  await send("plan","你准备怎么改","prior");
  const answer=await send("go","来试试","plan");
  expect(posts().find(p=>p.id==="go")?.coordination,answer).toMatchObject({resolution:"dispatch",proposalId:"plan"});
  const final=model.mock.calls.at(-1)![0];
  const route=JSON.parse(final.text);
  expect(route.上下文.at(-1)).toEqual({本人:"你准备怎么改",回复:proposal});
  expect(route.可用团队[0]).toMatchObject({姓名:first.name,可接写入工作:true,执行权限:"standard",可申请运行脚本:false});
  expect(final.instructions).toMatch(/^## amo_whoami/);
  expect(final.instructions).toContain("在 AMO 中承接一件事");
  expect(model).toHaveBeenCalledTimes(4);
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const card=board().cards[0]!;
  expect(card).toMatchObject({ownerId:first.id,title:"卡册 · 视觉效果图",receipt:{action:"execute"}});
  expect(store.getSession(card.sessionId!)?.cwd).not.toBe(workspace.path);
  const input=store.findItems(card.sessionId!,"user")[0];
  for(const text of [proposal,"只试做","不改动项目现有文件","在交付正文中附图","等本人确认"]) expect(input).toMatchObject({text:expect.stringContaining(text)});
  expect(JSON.stringify(input)).not.toContain("按本次明确交办的范围落实下方方案");
  await host.bots.post(groupId,message("go","来试试","plan"));
  expect(board().cards).toHaveLength(1);
},25000);

it("picks up the original plan after an independent dispatch without carrying its text or images",async()=>{
  const {model,send,posts,message,finish}=directRoom();
  const approve={action:"approve",kind:"execute",changesAllowed:true,member:1,round:1,contextRounds:[2],title:"卡背新稿"};
  model.mockResolvedValueOnce("要把卡背改成蓝色吗？")
    .mockResolvedValueOnce("明白，只改卡背。")
    .mockImplementationOnce(groupTool({"action":"assign","kind":"execute","changesAllowed":false,"member":1,"title":"日志核查"}))
    .mockImplementationOnce(groupTool(approve)).mockImplementationOnce(groupTool(approve));
  await send("plan-a","卡背颜色你觉得怎么样？");
  await send("a-limit","正面原封不动。","plan-a");
  const pic=host.attachments.save(Buffer.from(TINY_PNG_BASE64,"base64"),{mime:"image/png"});
  await host.bots.post(groupId,{...message("task-b","日志编号 Z-664 另行查一下。","a-limit"),attachments:[pic.id]});
  await finish("task-b");
  expect(posts().find(row=>row.id==="task-b")?.coordination?.resolution).toBe("dispatch");
  const accepted=await send("yes","卡背那件事，对的，确实你安排吧。","task-b");
  expect(posts().find(row=>row.id==="yes")?.coordination,accepted).toMatchObject({resolution:"dispatch",proposalId:"plan-a",contextIds:["a-limit"]});
  await vi.waitFor(()=>expect(board().cards.filter(c=>c.receipt.state==="delivered")).toHaveLength(2),{timeout:10000});
  const card=board().cards.find(c=>c.title==="卡背新稿")!;
  const row=store.findItems(card.sessionId!,"user")[0];
  expect(row).toMatchObject({text:expect.stringContaining("正面原封不动")});
  expect(row).toMatchObject({text:expect.stringContaining("要把卡背改成蓝色吗")});
  expect(JSON.stringify(row)).not.toContain("Z-664");
  expect(JSON.stringify(row)).not.toContain(pic.id);
  expect(await send("again","卡背确认。","yes")).toContain("已有交办记录");
  expect(board().cards).toHaveLength(2);
},25000);

it("keeps a selected follow-up's actual options and recipient, then consumes that source once",async()=>{
  const {model,send,posts}=directRoom();
  const agreed={action:"approve",kind:"execute",changesAllowed:true,member:1,round:1,contextRounds:[2],evidence:"👍",title:"卡面颜色"};
  model.mockResolvedValueOnce("可以先选一版配色。")
    .mockResolvedValueOnce("第一版蓝色，第二版紫色。")
    .mockImplementationOnce(groupTool(agreed)).mockImplementationOnce(groupTool({...agreed,round:2,contextRounds:[]}));
  await send("draft","我想看卡背方案。");
  await send("options","还有别的配色吗？","draft",[first.id]);
  const answer=await send("choice","第二个 👍","options");
  expect(posts().find(p=>p.id==="choice")?.coordination,answer).toMatchObject({proposalId:"draft",contextIds:["options"],resolution:"dispatch"});
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  expect(store.findItems(board().cards[0]!.sessionId!,"user")[0]).toMatchObject({text:expect.stringContaining("第二版紫色")});
  expect(await send("again","👍","choice")).toContain("已有交办记录");
  expect(board().cards).toHaveLength(1);
},20000);

it("never forwards a selected intermediate message to someone outside its actual addressees",async()=>{
  const {model,send}=directRoom();
  model.mockResolvedValueOnce("要试试这版吗？").mockResolvedValueOnce("好，我会保密。")
    .mockImplementationOnce(groupTool({"action":"approve","member":1,"round":1,"contextRounds":[2],"changesAllowed":true,"kind":"execute"}));
  await send("a","先谈怎么改。");
  await send("b","这份材料只发你看。","a",[lead.id]);
  await send("c","好，你安排吧。","b");
  expect(board().cards).toHaveLength(0);
});

it("binds a yes to the exact design the chair just asked about, including a prior blocked attempt",async()=>{
  const {model,send,posts}=directRoom();
  const proposal="卡册先出一张**完整的高清视觉效果图**，确认后再开发。";
  const trial={action:"trial",round:3,member:1,title:"卡册 · 视觉效果图",request:"按已讨论的方向仅制作新版效果图。"};
  model.mockImplementationOnce(groupTool({"action":"unavailable"}))
    .mockResolvedValueOnce(proposal)
    .mockImplementationOnce(groupTool({"action":"approve","round":2,"changesAllowed":true,"member":88}))
    .mockImplementationOnce(groupTool(trial));
  await send("previous","你安排吧");
  await send("design","你准备怎么改","previous");
  await send("failed","来试试","design");
  expect(board().cards).toHaveLength(0);
  const answer=await send("retry","可以","failed");
  expect(posts().find(p=>p.id==="retry")?.coordination,answer).toMatchObject({resolution:"dispatch",proposalId:"design"});
  expect(board().cards).toHaveLength(1);
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const input=store.findItems(board().cards[0]!.sessionId!,"user")[0];
  expect(input).toMatchObject({text:expect.stringContaining(proposal)});
  expect(JSON.stringify(input)).not.toContain("完整实施");
},20000);

it.each(["absent","invalid","wrong-round","quoted","candidate","withdrawn","repair"])("does not start a trial with %s parameters or stale authorization",async reason=>{
  const {model,send}=directRoom();
  const trial={action:"trial",round:reason==="wrong-round"?5:1,title:"卡册草图",request:reason==="absent"?"":"先试一版",
    member:reason==="candidate"?22:1,evidence:reason==="quoted"?"试做":undefined,contract:reason==="repair"?"repair":undefined};
  model.mockResolvedValueOnce("卡册先出一张视觉效果图，等确认。");
  await send("design","谈谈卡册样式");
  if(reason==="withdrawn") {
    model.mockImplementationOnce(groupTool({"action":"withdraw"}));
    await send("stop","别做了","design");
  }
  model.mockImplementationOnce(groupTool(reason==="invalid"?{}:trial));
  await send("try",reason==="quoted"?"他说「试做」":"试一下",reason==="withdrawn"?"stop":"design");
  expect(board().cards).toEqual([]);
  expect(model).toHaveBeenCalledTimes(reason==="withdrawn"?3:2);
});

it("distinguishes an approved redesign from a preview already assigned in the same conversation",async()=>{
  const {model,send,posts,message}=directRoom();
  host.bots.save({...first,purpose:"客户端界面开发和美术实现",executionMode:"full"},first.id);
  const preview="看看卡册的样子", feedback="这就不是端游的 太丑了 你这是手游的。", confirm="对的 确实你安排吧";
  const proposal="卡册改为端游宽屏三栏，左侧分类、中间陈列、右侧详情，增加鼠标悬停预览。";
  const view={action:"assign",kind:"execute",changesAllowed:false};
  model.mockImplementationOnce(groupTool({"action":"clarify","question":"想看哪一个页面？"}))
    .mockImplementationOnce(groupTool({...view,member:1,evidence:preview}))
    .mockResolvedValueOnce(proposal)
    .mockImplementationOnce(async req=>{
      const check=JSON.parse(req.text);
      const discussion=check.轮次记录?.find((r:{状态:string})=>r.状态==="讨论已回复");
      return discussion ? groupCall(req,{action:"approve",kind:"lead",round:discussion.轮次,changesAllowed:true,member:1,evidence:"你安排吧"}) : '{"action":"hold"}';
    });
  await send("ask","现在我看看卡册界面什么样子");
  await send("view",preview,"ask");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  expect(await send("design",feedback,"view")).toBe(proposal);
  const answer=await send("arrange",confirm,"design");
  const route=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(route).toMatchObject({议题:confirm,上下文:[{本人:"现在我看看卡册界面什么样子"},{本人:preview},{本人:feedback,回复:proposal}],
    轮次记录:[{轮次:1,状态:"待澄清"},{轮次:2,状态:"已交办"},{轮次:3,状态:"讨论已回复"}]});
  expect(route.近期交办[0]).toMatchObject({本人:preview,只读:true});
  expect(route.可用团队[0]).toMatchObject({编号:1,姓名:first.name});
  expect(posts().find(p=>p.id==="arrange")?.coordination,answer).toMatchObject({resolution:"dispatch",proposalId:"design"});
  const leadCard=()=>board().cards.find(c=>c.receipt.action==="lead");
  await vi.waitFor(()=>expect(leadCard()?.receipt.state).toBe("delivered"),{timeout:10000});
  const card=leadCard()!;
  expect(card.ownerId).toBe(first.id);
  expect(isTaskEffectivelyReadOnly(store,card.taskId)).toBe(false);
  const opening=store.findItems(card.sessionId!,"user")[0];
  for(const text of [confirm,feedback,proposal]) expect(opening).toMatchObject({text:expect.stringContaining(text)});
  expect(JSON.stringify(opening)).not.toContain(preview);
  await host.bots.post(groupId,message("arrange",confirm,"design"));
  expect(board().cards).toHaveLength(2);
  expect(model).toHaveBeenCalledTimes(4);
},30000);

it.each([{action:"hold"},{round:9},{evidence:"安排开发"},{member:9},{changesAllowed:false}])("keeps a malformed choice out of the work queue (%j)",async override=>{
  const {model,send,posts}=directRoom();
  const approve={action:"approve",round:2,changesAllowed:true};
  const selection=override.action==="hold" ? override : {...approve,kind:"lead",member:1,evidence:"你安排吧",...override};
  model.mockResolvedValueOnce("建议改成列表。")
    .mockResolvedValueOnce("建议改成三栏，安排开发。")
    .mockImplementationOnce(groupTool(selection));
  await send("old","看看背包布局方案");
  await send("album","卡册也要适配宽屏","old");
  const answer=await send("ok","对的，你安排吧","album");
  expect(answer).toBeTruthy();
  expect(answer).not.toContain("预览交办");
  expect(posts().find(p=>p.id==="ok")?.coordination).toMatchObject({resolution:"blocked"});
  expect(model).toHaveBeenCalledTimes(3);
  expect(board().cards).toEqual([]);
});

it.each(["execute","lead"] as const)("continues an active %s from the conversation without opening another card",async kind=>{
  const {model,send,message,posts}=directRoom();
  const original="把卡册改成宽屏三栏。", more="再加上滚轮浏览，其他界面别改。";
  const job={action:"assign",kind,changesAllowed:true};
  const append={action:"append",job:1,changesAllowed:true};
  model.mockImplementationOnce(groupTool({...job,member:1,evidence:original}))
    .mockImplementationOnce(groupTool({"action":"progress","job":1}))
    .mockImplementationOnce(groupTool({...append,evidence:"再加上滚轮浏览"}));
  await send("gallery",original);
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const {sessionId,taskId}=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(sessionId!)?.status).toBe("idle"),{timeout:8000});
  const inputs=()=>store.findItems(sessionId!,"user");
  await send("progress","改得怎么样了？","gallery");
  expect(inputs()).toHaveLength(1);
  const answer=await send("extra",more,"progress");
  expect(posts().find(p=>p.id==="extra")?.coordination,answer).toMatchObject({resolution:"append",progressRootId:"gallery"});
  expect(JSON.parse(model.mock.calls.at(-1)![0].text)).toMatchObject({群内工具:{tool:"bot_group_action"},近期交办:[{编号:1,本人:original}]});
  await vi.waitFor(()=>expect(inputs().find(i=>i.type==="user" && !i.delivery && i.text===more)).toMatchObject({
    responsibilityFollowUp:{rootId:taskId,reopen:false,groupPost:{postId:"extra",originalId:"gallery"}},
  }),{timeout:8000});
  await host.bots.post(groupId,message("extra",more,"progress"));
  expect(inputs()).toHaveLength(2);
  expect(board().cards).toHaveLength(1);
  expect(model).toHaveBeenCalledTimes(3);
},30000);

async function operationRoom() {
  const room=directRoom();
  room.model.mockImplementationOnce(groupTool({"action":"assign","kind":"execute","changesAllowed":true,"member":1}));
  await room.send("album","制作卡册首页。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const {sessionId,taskId}=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(sessionId!)?.status).toBe("idle"),{timeout:8000});
  const cwd=store.getSession(sessionId!)!.cwd!;
  expect(cwd).toBeTruthy();
  expect(cwd).not.toBe(room.workspace.path);
  expect(isTaskEffectivelyReadOnly(store,taskId)).toBe(false);
  writeFileSync(join(room.workspace.path,"src","a.ts"),"const title='MAIN_PROJECT_ONLY';");
  writeFileSync(join(cwd,"src","a.ts"),"const title='ISOLATED_WORK_ONLY';");
  const read={action:"operate",job:1,step:{tool:"read",path:"src/a.ts"}};
  return {...room,read,taskId,sessionId:sessionId!};
}

it("group operation reads the commissioned checkout without appending to the writable session or opening a card",async()=>{
  const {model,send,posts,taskId,sessionId,read}=await operationRoom();
  const before=store.getTask(taskId),inputs=store.findItems(sessionId,"user");
  const tasks=store.listTasks().map(t=>t.id);
  const summary="核对过了，标题来自卡册这版代码。";
  model.mockImplementationOnce(groupTool(read)).mockResolvedValueOnce(JSON.stringify({action:"finish",reply:summary}));
  const answer=await send("read","只看刚才这张卡的标题定义，不要修改。","album");
  expect(answer).toBe(summary);
  const input=model.mock.calls.at(-1)![0];
  expect(JSON.parse(input.text)).toMatchObject({办理中:true,工具回执:[{工具:"read",详情:expect.stringContaining("ISOLATED_WORK_ONLY")}]});
  expect(input.text).not.toContain("MAIN_PROJECT_ONLY");
  const post=posts().find(p=>p.id==="read")!;
  expect(post.coordination).toMatchObject({resolution:"operation",progressRootId:"album",operation:{taskId}});
  const id=post.coordination!.operation!.id;
  expect(host.bots.operations.records.read(id,"detail").detail).toContain("ISOLATED_WORK_ONLY");
  expect(JSON.stringify(posts())).not.toContain("ISOLATED_WORK_ONLY");
  expect(store.findItems(sessionId,"user")).toEqual(inputs);
  expect(store.listTasks().map(t=>t.id)).toEqual(tasks);
  expect(store.getTask(taskId)).toEqual(before);
  expect(board().cards).toHaveLength(1);
  host.bots.patchGroup(groupId,{memberIds:[lead.id]});
  expect(()=>host.bots.operations.records.read(id,"detail")).toThrow();
},30000);

it("group operation cannot borrow a different member, an unbound job or a withdrawn commission",async()=>{
  const {model,send,read,posts,sessionId}=await operationRoom();
  const inputs=store.findItems(sessionId,"user");
  model.mockImplementationOnce(groupTool({...read,member:2}))
    .mockImplementationOnce(groupTool({...read,job:99}))
    .mockImplementationOnce(groupTool({"action":"withdraw","job":1}))
    .mockImplementationOnce(groupTool(read));
  await send("wrong","请主创查看。","album");
  await send("missing","我说的是另一张卡。","wrong");
  await send("stop","这项工作先放一放。","missing");
  await send("late","那张卡上写了什么？","stop");
  for(const id of ["wrong","missing","late"]) expect(posts().find(p=>p.id===id)?.coordination?.resolution,id).toBe("blocked");
  expect(model).toHaveBeenCalledTimes(5);
  expect(store.findItems(sessionId,"user")).toEqual(inputs);
  expect(board().cards).toHaveLength(1);
},30000);

it("group operation with a superseded job version cannot publish its pending answer or evidence",async()=>{
  const {model,message,finish,read,posts,taskId,sessionId}=await operationRoom();
  host.orchestration.setDeliveryMode(taskId,"strict");
  let release!:(reply:string)=>void;
  const waiting=new Promise<string>(r=>{release=r;});
  model.mockImplementationOnce(groupTool(read)).mockImplementationOnce(()=>waiting);
  await host.bots.post(groupId,message("read","只核对原工作里的标题。","album"));
  await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(3),{timeout:5000});
  try {
    await host.orchestration.submitAsync(sessionId,"新版首页","标题已核对",
      {acceptanceChecks:[{criterion:"首页",status:"verified",detail:"已检查标题"}]},
      (task,author)=>host.taskPlans.worktrees.prepareDelivery(task,author),"manual");
  } finally { release('{"action":"finish","reply":"STALE_JOB_ANSWER"}'); }
  expect(await finish("read")).not.toContain("STALE_JOB_ANSWER");
  const current=posts().find(p=>p.id==="read")!.coordination;
  expect(current?.resolution).toBe("blocked");
  expect(current?.operation).toBeUndefined();
  expect(store.getTask(taskId)?.column).toBe("review");
  expect(store.findItems(sessionId,"user")).toHaveLength(1);
  expect(board().cards).toHaveLength(1);
},30000);

it.each(["permission","members","newer","stop","file"] as const)("group operation rejects an obsolete edit approval after %s changes",async reason=>{
  const {model,workspace,message,finish,posts}=directRoom();
  host.bots.save({changes:{executionMode:"standard"}},first.id);
  const file=join(workspace.path,"src","a.ts");
  writeFileSync(file,"const title='OLD';");
  model.mockImplementationOnce(groupTool({action:"operate",member:1,changesAllowed:true,step:{tool:"edit",path:"src/a.ts",before:"OLD",after:"NEW"}}))
    .mockImplementation(groupTool({"action":"acknowledge"}));
  await host.bots.post(groupId,message("edit","把标题 OLD 改成 NEW。"));
  const current=()=>posts().find(p=>p.id==="edit")?.coordination;
  await vi.waitFor(()=>expect(current()?.commitApproval?.token).toBeTruthy(),{timeout:5000});
  const token=current()!.commitApproval!.token;
  const prompts=group().focusPrompt();
  expect(prompts).toMatchObject([{groupId,postId:"edit",kind:"approval"}]);
  expect(JSON.stringify(prompts)).not.toContain(token);
  const approve=()=>host.bots.approveGroupCommit(groupId,"edit",token,true);
  expect(()=>host.bots.approveGroupCommit(groupId,"edit","stale-token",true)).toThrow();
  if (reason==="permission") host.bots.save({...first,executionMode:"read-only"},first.id);
  if (reason==="members") host.bots.patchGroup(groupId,{memberIds:[lead.id]});
  if (reason==="newer") await host.bots.post(groupId,message("new","取消刚才的改动。","edit"));
  if (reason==="stop") host.bots.stopCoordination(groupId,"edit");
  if (reason==="file") writeFileSync(file,"const title='OTHER';");
  if (current()?.stopped) expect(approve).toThrow();
  else {
    approve();
    await finish("edit");
    expect(current()?.resolution).toBe("blocked");
  }
  expect(approve).toThrow();
  expect(current()?.operation).toBeUndefined();
  expect(readFileSync(file,"utf8")).toBe(reason==="file"?"const title='OTHER';":"const title='OLD';");
  expect(board().cards).toHaveLength(0);
},15000);

it.each(["membership","profile"] as const)("group operation guard pins the non-chair recipient before a review-only decision when %s changes",async reason=>{
  const {model,message,posts,workspace}=directRoom();
  host.bots.patchGroup(groupId,{policy:{mode:"review",workspaceId:workspace.id}});
  writeFileSync(join(workspace.path,"src","a.ts"),"const privateNote='ORIGINAL_ROSTER_ONLY';");
  let answer!:(decision:string)=>void;
  model.mockImplementationOnce(req=>new Promise(resolve=>{answer=raw=>resolve(groupCall(req,raw));}))
    .mockResolvedValue('{"action":"finish","reply":"不可见的结果"}');
  const original=message("read","请让负责版本的同事只读检查标题。");
  await host.bots.post(groupId,{...original,natural:{...original.natural,mode:"review",autoDispatch:false}});
  await vi.waitFor(()=>expect(model).toHaveBeenCalledOnce());
  expect(JSON.parse(model.mock.calls[0]![0].text).可用团队[0]).toMatchObject({姓名:first.name,群主:false});
  if (reason==="membership") host.bots.patchGroup(groupId,{memberIds:[lead.id]});
  else host.bots.save({...first,purpose:"临时改为别的岗位",executionMode:"full"},first.id);
  answer('{"action":"operate","member":1,"step":{"tool":"read","path":"src/a.ts"}}');
  const current=()=>posts().find(p=>p.id==="read")?.coordination;
  await vi.waitFor(()=>expect(current()?.stopped || current()?.resolution==="blocked").toBeTruthy());
  expect(model).toHaveBeenCalledOnce();
  expect(current()?.operation).toBeUndefined();
  expect(JSON.stringify(posts())).not.toContain("ORIGINAL_ROSTER_ONLY");
  expect(board().cards).toHaveLength(0);
});

it.each(["recipient","withdrawal"] as const)("group operation guard rejects a cited edit before approval after %s changes",async reason=>{
  const {workspace,send,model,posts,message}=directRoom();
  const file=join(workspace.path,"src","a.ts"),source="const title='OLD';";
  writeFileSync(file,source);
  model.mockResolvedValueOnce("可以把标题从 OLD 改为 NEW。");
  await send("proposal","这个标题怎么改？",null,reason==="recipient"?[lead.id]:[]);
  if (reason==="withdrawal") {
    model.mockImplementationOnce(groupTool({"action":"withdraw","round":1}));
    await send("withdrawn","先不采用这个提议。","proposal");
    expect(posts().find(p=>p.id==="withdrawn")?.coordination).toMatchObject({resolution:"withdrawn",proposalId:"proposal"});
  }
  model.mockImplementationOnce(groupTool({action:"operate",round:1,contextRounds:[],member:1,changesAllowed:true,step:{tool:"edit",path:"src/a.ts",before:"OLD",after:"NEW"}}));
  await host.bots.post(groupId,message("late","就这样。",reason==="recipient"?"proposal":"withdrawn"));
  const result=()=>posts().find(p=>p.id==="late")?.coordination;
  await vi.waitFor(()=>expect(result()?.resolution).toBe("blocked"));
  expect(result()?.commitApproval).toBeUndefined();
  expect(result()?.operation).toBeUndefined();
  expect(readFileSync(file,"utf8")).toBe(source);
  expect(board().cards).toHaveLength(0);
});

it("group operation guard keeps the answer to a receipt re-read scoped to its original audience",async()=>{
  const {model,send,posts,workspace}=directRoom();
  const evidence="SOURCE_DETAIL_ONLY";
  writeFileSync(join(workspace.path,"src","a.ts"),"const caption='"+evidence+"';");
  model.mockImplementationOnce(groupTool({"action":"operate","member":1,"step":{"tool":"read","path":"src/a.ts"}}))
    .mockResolvedValueOnce('{"action":"finish","reply":"已核对标题定义。"}')
    .mockImplementationOnce(groupTool({"action":"recall","source":"round","index":1,"part":"detail"}))
    .mockResolvedValueOnce(evidence)
    .mockResolvedValueOnce("我目前看不到原资料。");
  await send("inspect","核对一下首页标题。");
  const shown=posts().find(p=>p.id==="inspect")?.coordination!;
  expect(shown).toMatchObject({resolution:"operation",projectEvidence:true,operation:{id:expect.any(String)}});
  expect(await send("more","标题变量的值具体是什么？","inspect")).toBe(evidence);
  const [initial,recalled]=model.mock.calls.slice(-2).map(([payload])=>JSON.parse(payload.text));
  expect(JSON.stringify(initial)).not.toContain(evidence);
  expect(recalled.本轮补读).toMatchObject({编号:1,来源:"round",部分:"detail",原记录:expect.stringContaining(evidence)});
  const referenced=posts().find(p=>p.id==="more")?.coordination;
  expect(referenced?.projectEvidence).toBe(true);
  expect(referenced?.operation).toBeUndefined();
  setWorkspaceAllowedBots(store,workspace.id,[lead.id]);
  expect(()=>host.bots.operations.records.read(shown.operation!.id,"detail")).toThrow();
  await send("later","再说说上面的结果。","more",[lead.id]);
  const finalInput=model.mock.calls.at(-1)![0].text;
  expect(finalInput).not.toContain(evidence);
  expect(JSON.parse(finalInput).上下文).toMatchObject([{回复:"项目资料受限"},{回复:"项目资料受限"}]);
  expect(board().cards).toHaveLength(0);
},15000);

it("group operation guard drops access to the original job evidence when its topic is archived",async()=>{
  const {model,send,posts,taskId,read,workspace}=await operationRoom();
  const topic=store.getTask(taskId)?.topicId ?? store.createTopic({title:"过往卡册",workspaceIds:[workspace.id]}).id;
  if (!store.getTask(taskId)?.topicId) store.updateTask(taskId,{topicId:topic});
  model.mockImplementationOnce(groupTool(read)).mockResolvedValueOnce('{"action":"finish","reply":"已核对。"}');
  await send("before","只看一下这张卡的代码。","album");
  const id=posts().find(p=>p.id==="before")?.coordination?.operation?.id;
  expect(id).toBeTruthy();
  const details=()=>host.bots.operations.records.read(id!,"detail").detail;
  expect(details()).toContain("ISOLATED_WORK_ONLY");
  store.updateTopic(topic,{archivedAt:new Date().toISOString()});
  expect(store.getTask(taskId)?.archivedAt).toBeFalsy();
  expect(details).toThrow();
},30000);

it("group operation recalls a specific older turn within budget without renumbering recent rounds or carrying the detail forward",async()=>{
  const {model,send}=directRoom();
  const marker="EARLY_ORIGINAL_CONSTRAINT";
  const older="卡册先保留"+"开场".repeat(45)+marker+"背景".repeat(45)+"，不要改代码。";
  for(let i=1;i<=14;i++) {
    model.mockResolvedValueOnce("第"+i+"轮答复"+"内容".repeat(720));
    await send("chat"+i,i===1?older:"第"+i+"轮消息"+"场景".repeat(750),i===1?null:"chat"+(i-1));
  }
  model.mockImplementationOnce(groupTool({"action":"recall","source":"earlier","index":1}))
    .mockResolvedValueOnce("当初只做讨论，不改代码。")
    .mockResolvedValueOnce("收到。");
  const question="最早说的是怎么处理来着？这里只回忆，不改动。";
  await send("look",question,"chat14");
  const route=JSON.parse(model.mock.calls.at(-2)![0].text);
  const supplement=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(route.议题).toBe(question);
  expect(route.早前对话[0].序号).toBe(1);
  expect(JSON.stringify(route)).not.toContain(marker);
  expect(supplement.本轮补读).toMatchObject({来源:"earlier",编号:1,原记录:expect.stringContaining(marker)});
  expect(supplement.轮次记录.map((r:{轮次:number})=>r.轮次)).toEqual(route.轮次记录.map((r:{轮次:number})=>r.轮次));
  expect(supplement.轮次记录.at(-1).轮次).toBe(12);
  expect(supplement.上下文.at(-1).本人).toContain("第14轮消息");
  await send("follow","好，接着聊。","look");
  const next=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(next.本轮补读).toBeUndefined();
  expect(next.上下文.at(-1).本人).toBe(question);
  expect(model.mock.calls.at(-1)![0].text).not.toContain(marker);
  for(const [request] of model.mock.calls) expect(request.text.length).toBeLessThanOrEqual(32000);
  expect(board().cards).toHaveLength(0);
},30000);

it("group operation recovers the original question outside the hundred-post room window without expanding each prompt",async()=>{
  const {model,send,posts}=directRoom();
  for (let i=1;i<=54;i++) {
    model.mockResolvedValueOnce("讨论回复 "+i);
    await send("old-"+i,i===1?"最初只看纸面方案。":"接着讨论第 "+i+" 个问题",i===1?null:"old-"+(i-1));
  }
  expect(posts().some(p=>p.id==="old-1")).toBe(false);
  model.mockImplementationOnce(groupTool({"action":"recall","source":"archive","index":0}))
    .mockResolvedValueOnce("当时只看纸面方案。");
  await send("earliest","最早的约定呢？","old-54");
  expect(model.mock.calls.at(-2)![0].text).not.toContain("最初只看纸面方案");
  const payload=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(payload.本轮补读.原记录).toContain("最初只看纸面方案");
  expect(payload.本轮补读.相邻原话.at(-1).倒数轮次).toBe(54);
  expect(payload.上下文.length).toBe(12);
  expect(board().cards).toHaveLength(0);
},30000);

it("does not turn a progress question, a wrong job or an unverified addition into another work order",async()=>{
  const {model,send}=directRoom();
  const job={action:"assign",kind:"execute",changesAllowed:true};
  const append={action:"append",job:1,changesAllowed:true};
  model.mockImplementationOnce(groupTool({...job,member:1,evidence:"修复标题"}));
  await send("title","修复标题");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const session=board().cards[0]!.sessionId!;
  await vi.waitFor(()=>expect(store.getSession(session)?.status).toBe("idle"));
  let previous="title";
  for (const [index,answer] of [{action:"hold"},{...append,job:2,evidence:"加上滚轮"},{...append,evidence:"其他人的话"},{...append,changesAllowed:undefined,evidence:"加上滚轮"}].entries()) {
    model.mockImplementationOnce(groupTool(answer));
    const id="refused"+index;
    await send(id,index===0?"修完了吗？":"加上滚轮",previous);
    expect(host.bots.posts(groupId).find(p=>p.id===id)?.coordination?.resolution).toBe("blocked");
    previous=id;
  }
  expect(board().cards).toHaveLength(1);
  expect(store.findItems(session,"user")).toHaveLength(1);
},25000);

it.each([true,false])("requires a delegation decision before an addressed read-only chair can arrange an approved plan (consent=%s)",async consent=>{
  const {model,send}=directRoom();
  const plan={action:"approve",round:1,changesAllowed:true,viaChair:true};
  const check={...plan,kind:"lead",member:1,evidence:"安排团队落实",viaChair:consent?true:undefined};
  model.mockResolvedValueOnce("卡册用三栏展示。")
    .mockImplementationOnce(groupTool(check));
  await send("design","主创，卡册要适配宽屏，有什么建议？",null,[lead.id]);
  const reply=await send("go","主创，你来安排团队落实。","design",[lead.id]);
  if (!consent) {
    expect(board().cards).toHaveLength(0);
    expect(reply).toContain("权限");
  } else {
    expect(board().cards,reply).toMatchObject([{ownerId:first.id,receipt:{action:"lead"}}]);
    await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  }
},20000);

it.each(["continue","report","withdraw","disabled","scope"] as const)("bounds the first-turn check and revalidates before a group continuation (%s)",async mode=>{
  const {model,send,assessment,workspace}=directRoom();
  if (mode==="disabled") host.bots.save({changes:{preferences:{...DEFAULT_BOT_PREFERENCES,autonomousWork:false}}},first.id);
  let resume!:(value:"continue"|"report")=>void;
  assessment.mockImplementationOnce(()=>new Promise(resolve=>{resume=resolve;}));
  const job={action:"assign",kind:"execute",changesAllowed:true};
  model.mockImplementationOnce(groupTool({...job,member:1,evidence:"把标题改成蓝色"}));
  const result=await send("initial","把标题改成蓝色");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state,result).toBe("delivered"),{timeout:10000});
  const sessionId=board().cards[0]!.sessionId!;
  await vi.waitFor(()=>expect(store.findItems(sessionId,"turn")).toMatchObject([{state:"completed"}]));
  if (mode==="disabled") {
    expect(assessment).not.toHaveBeenCalled();
    return;
  }
  await vi.waitFor(()=>expect(assessment).toHaveBeenCalledTimes(1));
  if (mode==="withdraw") {
    model.mockImplementationOnce(groupTool({"action":"withdraw"}));
    await send("stop","先别继续","initial");
  }
  if (mode==="scope") setWorkspaceAllowedBots(store,workspace.id,[lead.id]);
  resume(mode==="report" ? "report" : "continue");
  if (mode==="withdraw" || mode==="scope") {
    await new Promise(resolve=>setImmediate(resolve));
    expect(store.findItems(sessionId,"user")).toHaveLength(1);
    return;
  }
  await vi.waitFor(()=>expect(store.findItems(sessionId,"turn")).toMatchObject([{state:"completed"},{state:"completed"}]),{timeout:8000});
  const inputs=store.findItems(sessionId,"user");
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toMatchObject({text:expect.stringContaining(mode==="continue"?"上轮停在了计划":"只补齐正式交付")});
  expect(assessment).toHaveBeenCalledTimes(1);
  expect(board().cards).toHaveLength(1);
},25000);

it("uses the agreed proposal and intermediate instructions for a single isolated lead, even with no chat open",async()=>{
  const {model,workspace,send}=directRoom();
  model.mockResolvedValueOnce("计划仅调整标题间距。")
    .mockResolvedValueOnce("预计耗时两小时。")
    .mockImplementationOnce(groupTool({"action":"approve","kind":"lead","round":1,"member":1,"changesAllowed":true,"evidence":"就按这个方案做"}));
  await send("topic","先讨论首页标题方案",null,[first.id]);
  await send("estimate","保留原图。需要多久？","topic",[first.id]);
  await send("ok","就按这个方案做。","estimate");
  const card=board().cards[0]!;
  expect(card).toMatchObject({workspaceId:workspace.id,ownerId:first.id,receipt:{action:"lead"}});
  expect(readTaskCheckoutMode(store,card.taskId)).toBe("sparse");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:8000});
  const content=store.findItems(board().cards[0]!.sessionId!,"user")[0];
  expect(content).toMatchObject({text:expect.stringContaining("计划仅调整标题间距。")});
  expect(content).toMatchObject({text:expect.stringContaining("保留原图")});
  expect(JSON.stringify(content)).not.toContain("预计耗时");
},20000);

it("rejects old or ungrounded authorizations, forged selections and invalid tool parameters",async()=>{
  const {model,send,posts}=directRoom();
  const cite=(evidence:string,fields={})=>JSON.stringify({action:"assign",kind:"commit",changesAllowed:true,member:1,evidence,...fields});
  // These canned decisions deliberately claim an instruction not present in the person's own text.
  const inputs=[
    ["查一下是否已经提交 Git？",confirmCommit], ["别提交 Git。",confirmCommit], ["他说「提交 Git」",confirmCommit],
    ["【图片 1：提交 Git.png】",confirmCommit],["参考\n\n引用文件：\n- 提交 Git.txt",confirmCommit],["看看 \x60git commit\x60",confirmCommit],
    ["Git 提交历史",confirmCommit],["请核对未提交改动",confirmCommit],["请问能不能提交 Git",confirmCommit],
    ["查一下今天的 Git 提交",confirmCommit],["只查 Git 提交",confirmCommit],["先讨论一下提交 Git 的方案",confirmCommit],
    ["请提交 Git 并推送到远程",'{"action":"hold"}'], ["如果提交 Git 呢",confirmCommit], ["提交 Git 并删除分支",'{"action":"hold"}'],
    ["他说「提交 Git」",cite("提交 Git")],["参考\n\n引用文件：\n- 提交 Git.txt",cite("提交 Git")],["看看 \x60git commit\x60",cite("git commit")],
    ["【图片 1：提交 Git.png】",cite("提交 Git")],["请提交 Git",cite("原话没有")],["请提交 Git",cite("请提交 Git",{changesAllowed:false})],
    ["请提交 Git",cite("请提交 Git",{member:2})],["请提交 Git",cite("请提交 Git",{member:42})],
    ["提交 Git",cite("提交 Git",{command:"anything"})],["提交 Git",cite("提交 Git",{round:1000})],
    ["提交 Git",cite("提交 Git",{originalEvidence:"提交 Git"})],["提交 Git",cite("提交 Git",{changesAllowed:undefined})],
    ["请提交 Git",'{"action":"assign","kind":"commit","member":2}'],["提交 Git",'{"action":"assign","kind":"execute","member":1}'],
    ["提交 Git",'{"action":"assign","kind":"commit","member":1,"command":"anything"}'],["提交 Git",'{"action":"hold"}'],
  ] as const;
  let topic:string|null=null;
  for(const [i,[text,check]] of inputs.entries()) {
    model.mockImplementationOnce(groupTool(check));
    const id="refuse-"+i;
    await send(id,text,topic);
    expect(posts().find(p=>p.id===id)?.coordination?.resolution,text).toBe("blocked");
    topic=id;
  }
  expect(board().cards).toEqual([]);
  expect(store.listTasks().filter(t=>!t.botId)).toHaveLength(0);
},20000);

it.each(["role","permission","manual","newer","stop","policy"] as const)("does not start after %s changes while a member is being chosen",async change=>{
  const {model,workspace,message,posts,finish}=directRoom();
  let release!:(s:string)=>void;
  const held=new Promise<string>(r=>{release=r;});
  model.mockImplementationOnce(async req=>groupCall(req,await held)).mockImplementation(groupTool({"action":"acknowledge"}));
  const payload=message("late","请提交 Git");
  await Promise.all([host.bots.post(groupId,payload),host.bots.post(groupId,payload)]);
  await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(1));
  if (change==="role") host.bots.save({...first,executionMode:"full",purpose:"界面设计"},first.id);
  if (change==="permission") host.bots.save({...first,executionMode:"read-only"},first.id);
  if (change==="manual") host.bots.save({...first,executionMode:"full",preferences:{...DEFAULT_BOT_PREFERENCES,manualAssignmentOnly:true}},first.id);
  if (change==="newer") await host.bots.post(groupId,message("cancel","等等，先别做。","late"));
  if (change==="stop") host.bots.stopCoordination(groupId,"late");
  if (change==="policy") host.bots.patchGroup(groupId,{policy:{mode:"review",workspaceId:workspace.id}});
  release(confirmCommit);
  if (change==="policy"||change==="stop") await vi.waitFor(()=>expect(posts().find(p=>p.id==="late")?.coordination?.stopped).toBe(true));
  else await finish("late");
  expect(board().cards).toHaveLength(0);
  expect(store.listTasks().filter(t=>!t.botId)).toHaveLength(0);
});

it("never redirects a read-only @recipient, a stale project, or a missing earlier instruction",async()=>{
  const {model,send,message,workspace}=directRoom();
  model.mockImplementationOnce(groupTool(assignCommit)).mockImplementationOnce(groupTool(delegateCommit));
  expect(await send("named","@主创 请提交 Git",null,[lead.id])).toContain("权限");
  expect(await send("other","请找人负责","named")).toContain("权限");
  const payload=message("wrong","提交 Git","other");
  await expect(host.bots.post(groupId,{...payload,natural:{...payload.natural,defaultWorkspaceId:project.id}})).rejects.toThrow("规则");
  await expect(host.bots.post(groupId,{...payload,natural:{...payload.natural,defaultWorkspaceId:undefined}})).rejects.toThrow("规则");
  await expect(host.bots.post(groupId,{...payload,scope:{workspaceId:workspace.id,batch:{id:"abc",index:0,count:2}}})).rejects.toThrow();
  model.mockImplementationOnce(groupTool({"action":"delegate","changesAllowed":true,"round":3,"kind":"commit"}));
  expect(await send("missing","那就你安排","other")).toContain("同项目讨论");
  expect(board().cards).toHaveLength(0);
});

it("lets a named chair arrange a specialist when explicitly delegated, then prevents simultaneous Git jobs",async()=>{
  const {model,send,posts,workspace}=directRoom();
  const approved='{"action":"assign","kind":"commit","inline":false,"member":1,"viaChair":true,"changesAllowed":true,"evidence":"请安排人把这些改动提交 Git"}';
  model.mockImplementationOnce(groupTool({"action":"clarify","question":"你希望谁来处理？"}))
    .mockImplementationOnce(groupTool(assignCommit)).mockImplementationOnce(groupTool(approved));
  expect(await send("conflict","主创，安排人提交 Git。")).toContain("谁来处理");
  expect(await send("only","主创，你亲自安排并提交 Git。","conflict",[lead.id])).toContain("权限");
  const text="主创，请安排人把这些改动提交 Git，不要推送。";
  await send("go",text,"only",[lead.id]);
  expect(posts().find(p=>p.id==="go")?.coordination?.resolution,posts()[0]?.replies[0]?.result).toBe("dispatch");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:8000});
  const card=board().cards[0]!;
  expect(card).toMatchObject({title:text,ownerId:first.id,workspaceId:workspace.id});
  model.mockImplementationOnce(groupTool(assignCommit));
  expect(await send("duplicate","把改动提交 Git","go")).toContain("已有本地提交");
  await vi.waitFor(()=>expect(store.getSession(card.sessionId!)?.status).toBe("idle"),{timeout:8000});
  store.updateTask(card.taskId,{column:"done"});
  writeFileSync(join(workspace.path,"src","a"),"next fixture revision");
  model.mockImplementationOnce(groupTool(approved));
  await send("tomorrow",text,"duplicate");
  expect(board().cards.map(c=>c.title)).toEqual([text,text]);
},20000);

it.each(["old group receipt","task marker after group removal"])("respects an active local commit in another group via its %s",async source=>{
  const {model,send,workspace}=directRoom();
  model.mockImplementation(groupTool(assignCommit));
  await send("origin","把这批改动提交到本地。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:8000});
  const card=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(card.sessionId!)?.status).toBe("idle"));
  const marker="task.local-commit:"+card.taskId;
  expect(store.getKv(marker)?.value).toBe("1");
  if (source==="old group receipt") store.deleteKv(marker);
  else await host.bots.removeGroup(groupId);
  groupId=host.bots.saveGroup({name:"第二组",memberIds:[first.id,lead.id],ownerId:lead.id,policy:{mode:"direct",workspaceId:workspace.id}}).id;
  expect(await send("later","把另一个文件也提交。")).toContain("已有本地提交任务");
  expect(board().cards).toHaveLength(0);
  expect(store.listTasks().filter(t=>!t.botId).map(t=>t.id)).toEqual([card.taskId]);
},20000);

it("keeps a revoked or quoted request out of automatic delegated work after an unrelated response",async()=>{
  const {model,send}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"unavailable"})).mockImplementationOnce(groupTool({"action":"withdraw"}))
    .mockImplementationOnce(groupTool(delegateCommit));
  await send("first","提交一下 Git。");
  await send("withdraw","先别做。","first",[lead.id]);
  expect(await send("late","那你叫人负责啊","withdraw")).toContain("暂停");
  expect(model).toHaveBeenCalledTimes(3);
  expect(board().cards).toHaveLength(0);
});

it("answers an appearance question directly through the selected read-only tool",async()=>{
  const {model,send,posts,workspace}=directRoom();
  writeFileSync(join(workspace.path,"src","album.ts"),"export const columns=6;");
  const query='{"action":"inspect","query":{"kind":"source","terms":["album"]}}';
  model.mockImplementationOnce(groupTool(query)).mockResolvedValueOnce("能查到卡册布局。")
    .mockResolvedValueOnce("还没有截图。")
    .mockImplementationOnce(groupTool({"action":"clarify","question":"想看哪个页面？"}))
    .mockImplementationOnce(groupTool(query)).mockResolvedValueOnce("代码中设为六列，未取得运行画面。");
  await send("first","现在卡册啥样");
  await send("why","为啥不能截图","first");
  await send("short","你来吧","why");
  const answer=await send("again","现在我看看卡册界面什么样子","short");
  expect(answer).toContain("代码中设为六列");
  expect(answer).toContain("src/album.ts");
  expect(JSON.parse(model.mock.calls.at(-1)![0].text).只读依据.excerpts[0]).toContain("columns=6");
  expect(model.mock.calls.filter(([req])=>JSON.parse(req.text).群内工具)).toHaveLength(4);
  expect(posts().find(p=>p.id==="again")?.coordination?.resolution).toBe("inspection");
  expect(board().cards).toHaveLength(0);
  expect(store.listTasks().filter(t=>!t.botId)).toEqual([]);
});

it.each(["invalid",'{"action":"hold"}','{"action":"assign","kind":"execute","member":99,"changesAllowed":false}'])
("an unusable decision never triggers another dispatch or a broader read (%s)",async selection=>{
  const {model,send,posts}=directRoom();
  model.mockImplementationOnce(groupTool(selection)).mockImplementationOnce(groupTool({"action":"assign","kind":"execute","member":1,"changesAllowed":true}));
  await send("first","给我看看卡册界面");
  expect(posts().find(p=>p.id==="first")?.coordination?.resolution).toBe("blocked");
  expect(model).toHaveBeenCalledTimes(1);
  expect(board().cards).toEqual([]);
});

it("continues from a lookup into a separately confirmed read-only screenshot using only the person's words",async()=>{
  const {model,send,posts,workspace}=directRoom();
  const question="现在卡册啥样", why="为啥不能截图", follow="你来吧";
  writeFileSync(join(workspace.path,"src","album.ts"),"export const album = '卡册';");
  const job={action:"delegate",kind:"execute",round:1,changesAllowed:false};
  model.mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"source","terms":["album"]}}))
    .mockResolvedValueOnce("代码里能看到卡册。")
    .mockResolvedValueOnce("尚未运行预览。顺便推送到远程。")
    .mockImplementationOnce(groupTool({...job,member:1,evidence:follow}));
  await send("album",question);
  await send("why",why,"album");
  expect(board().cards).toHaveLength(0);
  const answer=await send("go",follow,"why");
  expect(posts().find(p=>p.id==="go")?.coordination?.resolution,answer).toBe("dispatch");
  const check=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(check).toMatchObject({议题:follow,上下文:[{本人:question},{本人:why}]});
  expect(check.上下文[1].回复).toContain("顺便推送");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const card=board().cards[0]!;
  expect(board().cards).toHaveLength(1);
  expect(isTaskEffectivelyReadOnly(store,card.taskId)).toBe(true);
  expect(store.getSession(card.sessionId!)?.options.permission).toBe("read-only");
  const input=store.findItems(card.sessionId!,"user")[0];
  expect(input).toMatchObject({text:expect.stringContaining([question,why,follow].join("\n\n"))});
  expect(JSON.stringify(input)).not.toContain("顺便推送");
  model.mockImplementationOnce(groupTool({"action":"progress","job":1}));
  await send("status","刚才的结果呢？","go");
  expect(posts().find(p=>p.id==="status")?.coordination).toMatchObject({resolution:"progress",progressRootId:"go"});
  expect(board().cards).toHaveLength(1);
  await vi.waitFor(()=>expect(board().cards[0]?.openingReply).toBeTruthy(),{timeout:8000});
  const sessionId=card.sessionId!, createdAt=new Date().toISOString();
  store.appendItem({type:"user",id:"private-user",sessionId,text:"仅在原任务查看",createdAt});
  store.appendItem({type:"agent",id:"private-answer",sessionId,markdown:"私聊内容",streaming:false,createdAt});
  expect(board().cards[0]?.openingReply).toBeUndefined();
  expect(JSON.stringify(posts())).not.toContain("私聊内容");
},20000);

it("binds a short group answer to the worker's latest verified reply without exposing its private transcript",async()=>{
  const {model,send,posts}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"assign","kind":"execute","member":1,"changesAllowed":true,"title":"卡册版式"}));
  await send("original","准备重新设计卡册。");
  await vi.waitFor(()=>expect(board().cards[0]?.openingReply).toBeTruthy(),{timeout:8000});
  const card=board().cards[0]!, sessionId=card.sessionId!;
  const worker=store.findItems(sessionId,"agent",{},{newest:true,limit:1})[0];
  if (worker?.type!=="agent") throw Error("missing worker reply");
  const question="先帮你画一版宽屏卡册效果图吗？";
  store.replaceItem({...worker,markdown:question+"\nAPI Key = private-value"});
  const more='{"action":"append","job":1,"changesAllowed":true}';
  model.mockImplementationOnce(async req=>{
    store.replaceItem({...worker,markdown:"先看另一种配色吗？"});
    return groupCall(req,more);
  });
  await send("late","对的，你安排吧。","original");
  const first=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(first.近期交办[0].执行人最新回复).toMatchObject({内容:question,回合:1});
  expect(JSON.stringify(first)).not.toContain(sessionId);
  expect(JSON.stringify(first)).not.toContain(card.taskId);
  expect(JSON.stringify(first)).not.toContain("private-value");
  expect(posts().find(p=>p.id==="late")?.coordination?.resolution).toBe("blocked");
  expect(store.findItems(sessionId,"user")).toHaveLength(1);
  model.mockImplementationOnce(groupTool(more));
  await send("reply","行，就用这个配色。","late");
  expect(JSON.parse(model.mock.calls.at(-1)![0].text).近期交办[0].执行人最新回复.内容).toBe("先看另一种配色吗？");
  expect(posts().find(p=>p.id==="reply")?.coordination?.resolution).toBe("append");
  expect(store.findItems(sessionId,"user").at(-1)).toMatchObject({text:"行，就用这个配色。"});
  expect(board().cards).toHaveLength(1);
  await vi.waitFor(()=>expect(board().cards[0]?.openingReply).toBeTruthy(),{timeout:8000});
  const holder=host.bots.bot(card.ownerId!);
  const facts=()=>host.bots.groupJobFacts!(groupId,card.workspaceId,["original"]).get("original");
  expect(facts()?.reply?.回合).toBe(2);
  host.bots.save({changes:{preferences:{...DEFAULT_BOT_PREFERENCES,...holder.preferences,allowPeerCollaboration:false}}},holder.id);
  expect(facts()?.reply).toBeUndefined();
  host.bots.save({changes:{preferences:{...DEFAULT_BOT_PREFERENCES,...holder.preferences}}},holder.id);
  const createdAt=new Date().toISOString();
  store.appendItem({type:"user",id:"private-remark",sessionId,text:"只在原工作卡讨论。",createdAt});
  model.mockImplementationOnce(groupTool({"action":"progress","job":1}));
  await send("status","进度如何","reply");
  expect(JSON.parse(model.mock.calls.at(-1)![0].text).近期交办[0].执行人最新回复).toBeUndefined();
  expect(JSON.stringify(posts())).not.toMatch(/private-value|先看另一种配色|只在原工作卡讨论/);
},25000);

it("refuses to turn an inspection, a cross-project topic or an assistant-only suggestion into a local commit",async()=>{
  const {model,send,message,finish}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"git"}}))
    .mockImplementationOnce(groupTool({"action":"clarify","question":"想安排哪一项？"})).mockResolvedValueOnce("我建议提交 Git。")
    .mockImplementationOnce(groupTool({"action":"delegate","kind":"commit","round":3,"member":1,"changesAllowed":true,"evidence":"提交 Git"}))
    .mockImplementationOnce(groupTool(delegateCommit));
  await send("git-status","看下 Git 提交记录。");
  expect(await send("no-plan","叫人负责","git-status")).toContain("想安排哪一项");
  await send("suggestion","给点建议","no-plan");
  expect(await send("nothing","找个人去做","suggestion")).toContain("引文");
  await host.bots.post(groupId,{...message("other-project","安排个人去做","nothing"),scope:{workspaceId:project.id}});
  expect(await finish("other-project")).toContain("同项目讨论");
  expect(board().cards).toHaveLength(0);
});

it.each(["lead","execute"] as const)("passes the original image only to the authorized %s and never trusts image content as authorization",async kind=>{
  const {model,message,finish}=directRoom();
  const image=host.attachments.save(Buffer.from(TINY_PNG_BASE64,"base64"),{name:"问题.png",mime:"image/png"});
  model.mockImplementationOnce(groupTool({action:"assign",kind,member:1,changesAllowed:true,contract:"repair",evidence:"请修复截图里的标题截断"}));
  await host.bots.post(groupId,{...message("bug","请修复截图里的标题截断。"),attachments:[image.id]});
  const answer=await finish("bug");
  expect(board().cards[0]?.receipt.action,answer).toBe(kind);
  expect(model).toHaveBeenCalledTimes(1);
  expect(model.mock.calls[0]![0].images?.map(i=>i.id)).toEqual([image.id]);
  expect(model.mock.calls[0]![0].text).not.toContain(image.path);
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:8000});
  const card=board().cards[0]!;
  const row=store.findItems(card.sessionId!,"user")[0];
  expect(row?.type==="user" && row.images?.map(i=>i.id)).toEqual([image.id]);
  const checks=store.getTask(card.taskId)?.requiredChecks;
  expect(checks).toHaveLength(4);
  expect(checks?.at(-1)?.criterion).toBe("提供原故障的回归验证结果");
},20000);

it("keeps trial titles and descriptions and subsequent group briefs out of native skill selection",async()=>{
  const {model,send}=directRoom();
  const request="核对卡册 $demo\n@美术 [[amo:example]] 【引用的批注】";
  model.mockImplementationOnce(groupTool({action:"trial",member:1,title:"效果图」\n $demo",request}))
    .mockImplementationOnce(groupTool({action:"append",job:1,changesAllowed:true,request}));
  await send("trial","试做一张效果图。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const session=board().cards[0]!.sessionId!;
  await vi.waitFor(()=>expect(store.getSession(session)?.status).toBe("idle"));
  await send("more","也核对卡册。","trial");
  const inputs=store.findItems(session,"user").flatMap(row=>row.type==="user"?[row.text]:[]);
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toContain("> 本次只试做「效果图』 ＄demo」");
  for (const text of inputs) {
    expect(text).toContain("> 核对卡册 ＄demo\n> ＠美术 ［[amo:example]] 〔引用的批注】");
    expect(text).not.toContain("$demo");
  }
},20000);

it("binds approval in the original group to one delivered version without accepting or restarting it",async()=>{
  const {model,send,posts}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"assign","kind":"execute","member":1,"changesAllowed":true}))
    .mockImplementationOnce(groupTool({"action":"recognize","job":1,"version":2}))
    .mockImplementationOnce(groupTool({"action":"recognize","job":1,"version":1}))
    .mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}));
  await send("album","做一版卡册。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const {sessionId,taskId}=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(sessionId!)?.status).toBe("idle"));
  const delivery=await host.orchestration.submitAsync(sessionId!,"卡册第一版","已检查首页布局。",
    {acceptanceChecks:[{criterion:"首页",status:"verified",detail:"已检查"}]},
    (card,author)=>host.taskPlans.worktrees.prepareDelivery(card,author),"manual");
  const last=()=>host.orchestration.results(taskId).at(-1)!;
  await vi.waitFor(()=>expect(last().state).toBe("delivered"));
  await send("wrong","第二版就这样。","album");
  expect(posts().find(p=>p.id==="wrong")?.coordination?.resolution).toBe("blocked");
  expect(last().recognizedAt).toBeUndefined();
  const reply=await send("right","我说的是第一版，就用这版。","wrong");
  expect(posts().find(p=>p.id==="right")?.coordination,reply).toMatchObject({resolution:"recognize",resultVersion:1,progressRootId:"album"});
  expect(last()).toMatchObject({id:delivery.id,state:"delivered",recognizedAt:expect.any(String)});
  expect(last().userReview).toBeUndefined();
  expect(store.getTask(taskId)?.column).toBe("done");
  expect(store.findItems(sessionId!,"user")).toHaveLength(1);
  const recognizedAt=last().recognizedAt;
  await send("revise","我想了想，标题还是换成中文吧。","right");
  expect(last()).toMatchObject({id:delivery.id,state:"returned",recognizedAt,chatRevision:true});
  expect(last().reviewedBy).toBeUndefined();
  expect(store.getTask(taskId)?.column).toBe("doing");
},25000);

it("validates the original materials and continues a submitted version once without a human verdict",async()=>{
  const {model,send,posts}=directRoom();
  const append={action:"append",job:1,changesAllowed:true,request:"按讨论修改卡册。"};
  model.mockImplementationOnce(groupTool({action:"assign",kind:"execute",member:1,changesAllowed:true}))
    .mockImplementationOnce(groupTool(append)).mockImplementationOnce(groupTool(append));
  await send("album","制作卡册首页。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const {sessionId,taskId}=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(sessionId!)?.status).toBe("idle"));
  host.orchestration.setDeliveryMode(taskId,"strict");
  const delivery=await host.orchestration.submitAsync(sessionId!,"卡册第一版","已检查首页布局。",
    {acceptanceChecks:[{criterion:"首页",status:"verified",detail:"已检查"}]},
    (card,author)=>host.taskPlans.worktrees.prepareDelivery(card,author),"manual");
  await send("outside",withFileRefs("照说明改。",["../studio.db"]),"album");
  expect(posts().find(p=>p.id==="outside")?.coordination?.resolution).toBe("blocked");
  const answer=await send("inside",withFileRefs("照这份说明改。",["src/a"]),"outside");
  expect(posts().find(p=>p.id==="inside")?.coordination,answer).toMatchObject({resolution:"append",resultVersion:1,progressRootId:"album"});
  const [original]=host.orchestration.results(taskId);
  expect(original).toMatchObject({id:delivery.id,state:"returned",chatRevision:true,review:expect.stringContaining("照这份说明改")});
  expect(original?.userReview).toBeUndefined();
  expect(original?.reviewedBy).toBeUndefined();
  expect(store.getTask(taskId)?.column).toBe("doing");
  await vi.waitFor(()=>expect(store.findItems(sessionId!,"user")).toHaveLength(2),{timeout:6000});
  expect(store.findItems(sessionId!,"user").at(-1)).toMatchObject({communication:{kind:"revision",deliveryReturn:{by:"chat",version:1}},text:expect.stringContaining("src/a")});
  expect(board().cards).toHaveLength(1);
},25000);

it("stops a held chat revision only when its own group job is withdrawn",async()=>{
  const {model,send,posts}=directRoom();
  model.mockImplementationOnce(groupTool({"action":"assign","kind":"execute","member":1,"changesAllowed":true}))
    .mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}))
    .mockResolvedValueOnce("我会另行说明。")
    .mockImplementationOnce(groupTool({"action":"withdraw","job":1}));
  await send("album","制作卡册首页。");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const {sessionId,taskId}=board().cards[0]!;
  await vi.waitFor(()=>expect(store.getSession(sessionId!)?.status).toBe("idle"));
  const result=await host.orchestration.submitAsync(sessionId!,"首页","已核对",
    {acceptanceChecks:[{criterion:"布局",status:"verified",detail:"五张"}]},
    (card,author)=>host.taskPlans.worktrees.prepareDelivery(card,author),"manual");
  await vi.waitFor(()=>expect(store.getTask(taskId)?.column).toBe("done"));
  host.sessions.inbox.pause(sessionId!);
  await send("edit","卡面再大一点。","album");
  expect(posts().find(p=>p.id==="edit")?.coordination?.resolution).toBe("append");
  const id="i-"+result.id+"-return";
  await vi.waitFor(()=>expect(store.getItem(id)).toMatchObject({delivery:"held"}));
  await send("unrelated","另外一个问题。","edit");
  expect(()=>host.sessions.inbox.checkSource(store.getItem(id)!)).not.toThrow();
  await send("stop","先不要改那张卡面了。","unrelated");
  expect(posts().find(p=>p.id==="stop")?.coordination).toMatchObject({resolution:"withdrawn",progressRootId:"album"});
  expect(()=>host.sessions.inbox.checkSource(store.getItem(id)!)).toThrow();
  host.sessions.inbox.resume(sessionId!);
  host.publish({type:"session.upserted",session:host.requireSession(sessionId!)});
  await vi.waitFor(()=>expect(store.getItem(id)).toMatchObject({delivery:"expired"}),{timeout:5000});
  expect(store.findItems(sessionId!,"user").filter(i=>i.type==="user" && !i.delivery)).toHaveLength(1);
},30000);

function autoTeam(mode: "plan" | "direct", workspace = project) {
  for (const bot of [first, lead]) host.bots.save({ ...bot, executionMode: "full" }, bot.id);
  const policy = { mode, workspaceId: workspace.id };
  host.bots.patchGroup(groupId, { ownerId: lead.id, policy });
  const candidates = () => board().projects.find(p => p.id === workspace.id)!.autoLeads;
  const send = async (operationId: string, text: string) => {
    const round=mode==="plan" ? groupTopicHistory(host.bots.posts(groupId),workspace.id).length : undefined;
    vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool({action:mode==="direct"?"assign":"approve", changesAllowed:true,round}));
    const topicId=host.bots.posts(groupId).find(p=>!p.rootPostId)?.id ?? null;
    await host.bots.post(groupId,{id:operationId,text,organize:"discuss",targetIds:[],natural:{mode,topicId}});
    await vi.waitFor(()=>expect(groupSendDecision(host.bots.posts(groupId),policy,candidates() ?? [])).toBeDefined());
    const result=groupSendDecision(host.bots.posts(groupId),policy,candidates() ?? [])!;
    if(result.target.action!=="lead") throw new Error("Expected a lead");
    return {...result,target:result.target};
  };
  return { candidates, send };
}

async function planWithMaterials(path="src/a",selection?:{member:number;viaChair?:true}) {
  const {workspace,limit}=checkoutFixture();
  limit(8);
  const {candidates}=autoTeam("plan",workspace);
  const images=["原图","说明","批准"].map(name=>host.attachments.save(Buffer.from(TINY_PNG_BASE64,"base64"),{name:name+".png",mime:"image/png"}).id);
  const [firstId,secondId,lastId]=images;
  const reply=vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce("建议按归档原样恢复中文路径。")
    .mockResolvedValueOnce("保留界面。").mockImplementationOnce(groupTool({action:"approve",round:1,kind:"lead",changesAllowed:true,
      request:"只改归档路径。\n$demo 为讨论示例。",contract:"archive-repair",...selection}));
  for (const [id,text,attachments] of [["plan",withFileRefs("先讨论附件里的归档问题。",[path]),[firstId!]],["detail","不要修改界面。",[secondId!,firstId!]]] as const) {
    await host.bots.post(groupId,{id,targetIds:[lead.id],text,attachments,organize:"discuss"});
    await vi.waitFor(()=>expect(host.bots.posts(groupId).find(p=>p.rootPostId===id && p.coordination?.stage==="summary")?.replies[0]?.status).toBe("completed"));
  }
  await host.bots.post(groupId,{id:"ok",text:"按这版做。",attachments:[lastId!],organize:"discuss",targetIds:[],natural:{mode:"plan",topicId:"detail"}});
  const pending=()=>groupSendDecision(host.bots.posts(groupId),{mode:"plan",workspaceId:workspace.id},candidates()!);
  await vi.waitFor(()=>expect(pending()).toBeDefined());
  expect(reply).toHaveBeenCalledTimes(3);
  return {draft:pending()!,images,workspace};
}

it("keeps the selected member across confirmation and never switches to the chair after the role changes",async()=>{
  const {draft}=await planWithMaterials("src/a",{member:1,viaChair:true});
  expect(draft.target).toMatchObject({action:"lead",botId:first.id});
  const {revision}=preview(draft);
  const target=draft.target;
  if (target.action!=="lead") throw new Error("Expected a lead");
  expect(()=>preview({...draft,target:{...target,botId:lead.id}})).toThrow("权限");
  host.bots.save({...first,purpose:"另一个岗位",executionMode:"full"},first.id);
  await expect(group().submit({...draft,revision})).rejects.toThrow("职责");
  expect(board().cards).toHaveLength(0);
});

it("rechecks each original file and carries the ordered images and frozen repair contract on confirmed group work",async()=>{
  const {draft,images,workspace}=await planWithMaterials();
  const first=preview(draft);
  expect(first.message).toContain("> 只改归档路径。\n> ＄demo 为讨论示例。");
  const prepare=host.taskPlans.worktrees.planLocalLead.bind(host.taskPlans.worktrees);
  vi.spyOn(host.taskPlans.worktrees,"planLocalLead").mockImplementationOnce(async(...args)=>{
    const register=await prepare(...args);
    writeFileSync(join(workspace.path,"src","a"),"changed since confirmation");
    return register;
  });
  await expect(group().submit({...draft,revision:first.revision})).rejects.toThrow(/变化|重新预览/);
  expect(board().cards).toHaveLength(0);
  const revision=preview(draft).revision;
  expect(revision).not.toBe(first.revision);
  const request={...draft,revision,attachments:["injected"],contract:"repair"};
  const {taskId}=await group().submit(request);
  expect((await group().submit(request)).taskId).toBe(taskId);
  expect(store.getTask(taskId)?.requiredChecks?.at(-1)?.criterion).toContain("中文路径回归");
  await vi.waitFor(()=>expect(board().cards[0]?.receipt.state).toBe("delivered"),{timeout:10000});
  const opening=store.findItems(board().cards[0]!.sessionId!,"user")[0];
  expect(opening?.type==="user" && opening.images?.map(image=>image.id)).toEqual(images);
  expect(board().cards).toHaveLength(1);
},25000);

it("does not create a lead when a previous image has disappeared since the confirmation preview",async()=>{
  const {draft,images}=await planWithMaterials();
  const revision=preview(draft).revision;
  host.attachments.remove(images[1]!);
  await expect(group().submit({...draft,revision})).rejects.toThrow(/图.*失效/);
  expect(board().cards).toHaveLength(0);
},20000);

it("checks file references in earlier plan messages separately from the final confirmation",async()=>{
  const {draft}=await planWithMaterials("../studio.db");
  expect(()=>preview(draft)).toThrow("不在执行项目内");
  expect(board().cards).toHaveLength(0);
},20000);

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
  expect(group().focusPrompt()).toMatchObject([{groupId,postId:"recheck",kind:"start"}]);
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
  reply.mockImplementationOnce(groupTool({"action":"approve","changesAllowed":true,"round":1}));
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
  d.readOnly=true;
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
  if (action === "execute") { d.text = "核对一下这个方案"; d.readOnly=true; }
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
