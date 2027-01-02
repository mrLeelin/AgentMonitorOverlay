import { groupTool } from "./chat-tools.test-support.js";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupApprovalRounds, groupSendDecision, latestGroupTopic, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

function team() {
  const root = mkdtempSync(join(tmpdir(),"amo-project-followup-"));
  const profiles:ModelProfile[] = [{id:"mock",label:"Mock",runtime:"codex",model:null,provider:null}];
  const store = new Store(join(root,"test.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({store,servers,profiles});
  const host = new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  cleanup.push(async()=>{ await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root); });
  const path = join(root,"example");
  mkdirSync(join(path,"Assets"),{recursive:true});
  const project = host.projects.addWorkspace({name:"样例",path});
  const chair = host.bots.save({name:"制作人",purpose:"项目统筹",enabled:true,profileId:"mock",workspaceId:project.id,memory:""});
  const policy = {mode:"direct",workspaceId:project.id} as const;
  const group = host.bots.saveGroup({name:"样例团队",memberIds:[chair.id],policy});
  const posts = () => host.bots.posts(group.id);
  const model = vi.spyOn(runtime,"replyOnly");
  const turn = async (id:string,text:string,decision:object,answer?:string) => {
    const topicId = latestGroupTopic(posts())?.id ?? null;
    if (decision!==discuss) model.mockImplementationOnce(groupTool(decision));
    if (answer) model.mockResolvedValueOnce(answer);
    await host.bots.post(group.id,{id,text,organize:"discuss",targetIds:[],natural:{mode:policy.mode,topicId}});
    const result = () => posts().find(p=>p.rootPostId===id && p.coordination?.stage==="summary" && p.replies[0]?.status==="completed");
    await vi.waitFor(()=>expect(result()).toBeDefined());
    return result()!;
  };
  const draft = () => groupSendDecision(posts(),policy,[chair.id]);
  return {turn,draft,store,model,posts};
}

const approval = {action:"approve",changesAllowed:true,round:1};
const discuss = {action:"discuss"};

it("retains earlier questions and answers in one consistently numbered conversation",async()=>{
  const {turn,model,draft}=team();
  await turn("a","先聊手牌，别动代码",discuss,"可以先聊出牌手感。");
  for(const id of ["b","c","d","e"]) await turn(id,"还有呢？",discuss,"接着聊。");
  const context=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(context.上下文[0]).toEqual({本人:"先聊手牌，别动代码",回复:"可以先聊出牌手感。"});
  expect(context.上下文).toHaveLength(4);
  expect(draft()).toBeUndefined();
});

it("binds a decision after a cost question to the selected proposal, not the cost answer",async()=>{
  const {turn,draft,store,posts} = team();
  const proposal = await turn("plan","只允许调整大厅标题，不能修改按钮。先给两个方案。",discuss,"方案 A 放大标题，方案 B 调整颜色。");
  const costs = await turn("cost","两种改法需要多久？按钮还是别动。",discuss,"前者半小时，后者一小时。");
  await turn("apply","那就 A 吧，现在改。",approval);
  const work = draft();
  expect(work?.sources[1]?.postId).toBe(proposal.id);
  expect(work?.sources[1]?.postId).not.toBe(costs.id);
  const rows = posts();
  const approvalRoot = latestGroupTopic(rows)!;
  const original = groupApprovalRounds(rows,approvalRoot,approvalRoot.scope!.workspaceId!);
  expect(original.map(r=>r.rootId)).toEqual(["plan","cost"]);
  expect(original[1]?.question).toContain("按钮还是别动");
  expect(store.listTasks().filter(t=>t.lead)).toHaveLength(0);
});

it("retains the user's final restriction when the prior request is longer than the history excerpt",async()=>{
  const {turn,model} = team();
  const constraint = "只解释目录的含义，严禁实际查看本地目录。";
  await turn("long","我在想是否看看项目目录。背景材料如下。"+"章节说明。".repeat(640)+constraint,discuss,"可以仅说明概念。");
  await turn("follow","就照刚才说的来。",discuss,"目录用于组织文件。");
  const prompt = model.mock.calls[1]![0].text;
  expect(prompt).toContain(constraint);
});

it("refuses to prepare work when the selected proposal number is outside the available history",async()=>{
  const {turn,draft,store} = team();
  await turn("plan","给我个标题方案。",discuss,"方案 A 放大标题。");
  await turn("apply","按刚才说的做。",{...approval,round:2});
  expect(draft()).toBeUndefined();
  expect(store.listTasks().filter(t=>t.lead)).toHaveLength(0);
});

it("does not silently bind an unnumbered confirmation to an intervening cost answer",async()=>{
  const {turn,draft} = team();
  await turn("plan","先给两个大厅标题的方案。",discuss,"方案 A 放大标题，方案 B 调整颜色。");
  const costs = await turn("cost","两种改法需要多久？",discuss,"前者半小时，后者一小时。");
  await turn("apply","采用 A，现在开工。",{action:"approve",changesAllowed:true});
  expect(draft()?.sources[1]?.postId).not.toBe(costs.id);
});

it("accepts the user's answer to a clarification while retaining the original proposal",async()=>{
  const {turn,draft} = team();
  const proposal = await turn("plan","给个标题改版方案，不要调整正文。",discuss,"方案 A 增大标题，方案 B 换颜色。");
  await turn("question","那就改吧。",{action:"clarify",question:"选择方案 A 还是 B？"});
  expect(draft()).toBeUndefined();
  await turn("apply","B，照这个改。",approval);
  expect(draft()?.sources[1]?.postId).toBe(proposal.id);
});

it("does not convert an actual directory report into an executable development proposal",async()=>{
  const {turn,draft} = team();
  await turn("read","列顶层目录就好。",{action:"directories",depth:1},"[]");
  await turn("apply","好。",approval);
  expect(draft()).toBeUndefined();
});
