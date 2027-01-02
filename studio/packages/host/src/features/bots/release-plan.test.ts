import { assignmentPermission } from "../botdata/data.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile, type ReleaseRequest } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { startHostServer } from "../../http/server.js";
import { Store } from "../../store/store.js";
import { readExecutionPolicy, relayExecutionLimit, saveExecutionPolicy } from "../../store/execution-policy.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { ReleasePlans, releaseRequest } from "./release-plan.js";
import { ResponsibilitySnapshot } from "../responsibility/service.js";
import * as ops from "./release-operations.js";
import { missingDetails } from "./collaboration-report.js";
import { isBotDelivery } from "../checkout/bot-delivery-state.js";

it.each([
  ["在 SuperCards 项目中 @修复员 先分析故障，再 @提交员 评审结果。只读分析。", "修复员", "SuperCards"],
  ["请 SuperCards美化大师 先分析故障，再 提交员 评审结果。只读分析。", "SuperCards美化大师", "Demo"],
  ["在默认项目中 @修复员 先检查文档 SuperCards.md，再 @提交员 评审结果。只读分析。", "修复员", "Demo"],
  ["项目 MissingRepo， @修复员 先分析故障，再 @提交员 评审结果。只读分析。", "修复员", ""],
])("binds the direct read-only relay to the requested project in %s",async(text, name, expected)=>{
  const {host,plan,store,request,project}=await setup();
  const path=join(project.path,"SuperCards");
  mkdirSync(path);
  const target=host.projects.addWorkspace({path,name:"SuperCards"});
  const home=await host.bots.home(request.members.publish);
  if (name !== "修复员") host.bots.save({changes:{name}},request.members.fix);
  store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const before=store.listTasks().length;
  const send=()=>plan.propose(home.id,{project:expected==="Demo" ? undefined : expected || "MissingRepo",jobs:[{bot:name,instruction:"分析故障"},{bot:"提交员",instruction:"评审结果"}]});
  if (!expected) {
    await expect(send()).rejects.toThrow(/接力项目/);
    expect(store.listTasks()).toHaveLength(before);
    return;
  }
  const receipt=await send();
  const progress=await plan.command(home.id,{action:"status"});
  expect(receipt.error).toBeUndefined();
  expect(receipt.taskIds).toHaveLength(1);
  expect(progress?.managerId).toBeUndefined();
  expect(store.listTasks()).toHaveLength(before+1);
  expect(store.getTask(receipt.taskIds[0]!)?.workspaceId).toBe(expected === "Demo" ? project.id : target.id);
  expect(host.bots.bot(request.members.publish).workspaceId).toBe(project.id);
},30000);

it("hands verified evidence back to the original bot, then reuses the affected cards after an amendment",async()=>{
  const {host,plan,store,request,idle}=await setup();
  const home=await host.bots.home(request.members.publish);
  const send=(text:string)=>store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  send("请修复员先分析新手引导，再由提交员根据修复员的建议评估可行性。只读分析。");
  const before=store.listTasks().length;
  const r=await plan.propose(home.id,{jobs:[{bot:"修复员",instruction:"提出三条引导建议"},{bot:"提交员",instruction:"评估三条建议"}]});
  expect(r.error).toBeUndefined();
  expect(r.taskIds).toHaveLength(1);
  const first=r.taskIds[0]!;
  const status=async()=> (await plan.command(home.id,{action:"status"}))!;
  const control=(action:string,resultId?:string)=>plan.propose(home.id,{relay:{action,operation:r.operation,resultId,review:"核对通过"}});
  const submit=async(taskId:string,text:string)=>{
    const session=await idle(taskId);
    const expected=store.findItems(session,"user").length || 1;
    await vi.waitFor(()=>expect(store.findItems(session,"turn").filter(t=>t.type==="turn" && t.state==="completed")).toHaveLength(expected),{timeout:5000});
    await idle(taskId);
    expect(store.getSession(session)?.options.permission).toBe("read-only");
    const result=host.orchestration.submit(session,text,"核对原文",{acceptanceChecks:[{criterion:"材料",status:"verified",detail:"原文一致"}]});
    await vi.waitFor(()=>expect(store.getTask(taskId)?.column,JSON.stringify(host.orchestration.results(taskId).at(-1))).toBe("done"),{timeout:8000});
    await vi.waitFor(()=>expect(store.findItems(home.id,"user").some(i=>i.type==="user" && i.text.includes(result.id))).toBe(true),{timeout:8000});
    await idle(home.taskId!);
    return result.id;
  };
  const original=await submit(first,"最初的三条建议");
  const noticeIds=()=>store.findItems(home.id,"user").filter(i=>i.id.startsWith("i-relay-review-")).map(i=>i.id);
  expect(noticeIds()).toHaveLength(1);
  new ReleasePlans(host).observe();
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(noticeIds()).toHaveLength(1);
  expect((await status()).managerId).toBeUndefined();
  expect((await status()).stages[0]?.status).toBe("待原机器人核对");
  await expect(control("accept","wrong")).rejects.toThrow();
  await control("accept",original);
  await vi.waitFor(async()=>expect((await status()).stages).toHaveLength(2),{timeout:8000});
  const second=(await status()).stages[1]!.taskId;
  const secondSession=await idle(second);
  await vi.waitFor(()=>expect(store.findItems(secondSession,"user")[0]).toMatchObject({text:expect.stringContaining("最初的三条建议")}),{timeout:5000});
  await idle(second);
  send("补充要求，所有方案都支持跳过引导");
  await control("amend");
  await vi.waitFor(()=>expect(store.findItems(store.listSessions({taskId:first})[0]!.id,"user")).toHaveLength(2),{timeout:8000});
  expect(store.findItems(secondSession,"user")).toHaveLength(1);
  await expect(control("accept",original)).rejects.toThrow();
  await vi.waitFor(()=>expect(store.getTask(first)?.column).toBe("doing"),{timeout:6000});
  const revised=await submit(first,"调整后含跳过引导的三条建议");
  await control("accept",revised);
  await vi.waitFor(()=>expect(store.findItems(secondSession,"user").at(-1)).toMatchObject({text:expect.stringContaining("调整后含跳过引导的三条建议")}),{timeout:8000});
  const partial=await submit(second,"新版可行性核对");
  await plan.propose(home.id,{relay:{action:"return",operation:r.operation,resultId:partial,review:"补充验证风险"}});
  await vi.waitFor(()=>expect(store.findItems(secondSession,"user")).toHaveLength(3),{timeout:8000});
  expect(store.findItems(store.listSessions({taskId:first})[0]!.id,"user")).toHaveLength(2);
  const final=await submit(second,"已补充风险");
  await control("accept",final);
  expect((await status()).stages.map(s=>s.status)).toEqual(["已验收","已验收"]);
  expect(plan.focusOperations()).toEqual(expect.arrayContaining([
    {taskId:first,operation:r.operation}, {taskId:second,operation:r.operation},
  ]));
  expect(store.listTasks()).toHaveLength(before+2);
},45000);

it("reports a failed direct stage once to its origin and never advances or reassigns a stopped sequence",async()=>{
  const {host,plan,store,request,idle}=await setup();
  const home=await host.bots.home(request.members.publish);
  store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text:"请修复员先分析故障，再由提交员评审结果。只读分析。",fromPerson:true,createdAt:new Date().toISOString()});
  const receipt=await plan.propose(home.id,{jobs:[{bot:"修复员",instruction:"分析故障"},{bot:"提交员",instruction:"评审"}]});
  const first=receipt.taskIds[0]!;
  const worker=await idle(first);
  await vi.waitFor(()=>expect(store.findItems(worker,"turn").at(-1)).toMatchObject({state:"completed"}));
  store.updateSession(worker,{status:"error"});
  plan.observe();
  await vi.waitFor(()=>expect(reports(store,home.id).join(" ")).toContain("第 1 步执行中断"));
  plan.observe();
  await plan.command(home.id,{action:"stop",operation:receipt.operation});
  await expect(plan.propose(home.id,{relay:{action:"amend",operation:receipt.operation}})).rejects.toThrow();
  expect(reports(store,home.id)).toHaveLength(1);
  expect((await plan.command(home.id,{action:"status"}))?.stages).toHaveLength(1);
},20000);

const reports=(store:Store,source:string)=>store.findItems(source,"notice").flatMap(i=>i.type==="notice" && i.id.startsWith("i-collaboration-")?[i.message]:[]);

const dispose:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of dispose.splice(0))await close();vi.restoreAllMocks();});
const input:ReleaseRequest={operation:randomUUID(),request:"修复验证后发布",members:{fix:"a",git:"b",publish:"c"},paths:["src/main.ts"],commit:true,push:true,notes:"修复启动问题",
  releases:[{product:"android",version:"1.2.3",publish:true,promote:true},{product:"studio",version:"2.3.4",publish:true,promote:true}]};
it("keeps the independent grants, file scope and product order",()=>{
  expect(releaseRequest(input).releases[0]?.product).toBe("studio");
  for(const change of [{commit:false},{push:false},{members:{...input.members,git:"a"}},{paths:["../outside"]},{paths:["src/*"]},{notes:""},{releases:[{...input.releases[0],publish:false}]}])
    expect(()=>releaseRequest({...input,...change})).toThrow();
});
async function setup(disablePeer?:string, withRepository=false, isolatedTask=false) {
  const root=mkdtempSync(join(tmpdir(),"amo-release-test-")), store=new Store(join(root,"studio.db"));
  const profiles:ModelProfile[]=[{id:"work-mock",label:"Mock",runtime:"codex",provider:null,model:null}];
  const servers=new FakeServers(profiles);
  let changed=false;
  vi.spyOn(ops,"releaseCheckout").mockImplementation(cwd=>({cwd,repository:"owner/fixture",base:"a".repeat(40),branch:"main"}));
  vi.spyOn(ops,"snapshot").mockImplementation(()=>changed?"verified-files":"");
  const git=vi.spyOn(ops,"executeGit").mockImplementation(async(run,guard,save)=>{guard();run.sha=run.pushed="b".repeat(40);save();});
  const release=vi.spyOn(ops,"executeRelease").mockImplementation(async(run,guard,save)=>{
    for (const r of run.request.releases) {
      guard();
      if (run.proofs[r.product]) continue;
      run.proofs[r.product]={status:"published",url:"https://example.invalid/"+r.product,assets:[]};
      save();
    }
  });
  const host=new HostService(store,new CodexRuntime({store,servers,profiles}),profiles,{commonDir:join(root,"common")});
  // Simulate the scoped permission reply, including denied requests and retry references.
  // The fixture never classifies conversation text.
  const approve=(scope:{retry?:number;followUp?:string}={})=>async({text}:{text:string})=>{
    const input=JSON.parse(text);
    expect(input.接力授权).toBe(true);
    return JSON.stringify({permit:true,evidence:input.本人,...scope});
  };
  const authorization=vi.spyOn(host.runtime,"replyOnly").mockImplementation(approve());
  const refuse=(reason="本人没有授权这次操作")=>authorization.mockResolvedValueOnce(JSON.stringify({permit:false,reason}));
  const allow=(scope:Parameters<typeof approve>[0])=>authorization.mockImplementationOnce(approve(scope));
  dispose.push(async()=>{await host.stopWorkflows();await servers.close();store.close();removeTempDir(root);});
  const path=withRepository?join(root,"project"):root;
  if (withRepository) {
    mkdirSync(path);
    const run=(...args:string[])=>execFileSync("git",args,{cwd:path,windowsHide:true,stdio:"ignore"});
    run("init","-q");
    writeFileSync(join(path,"work.txt"),"version one");
    run("add","work.txt");
    run("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","initial");
  }
  const project=host.projects.addWorkspace({path,name:"Demo"});
  const bot=(name:string)=>host.bots.save({name,profileId:"work-mock",purpose:"测试",workspaceId:project.id,enabled:true,memory:"",
    preferences:name===disablePeer?{...DEFAULT_BOT_PREFERENCES,allowPeerCollaboration:false}:undefined}).id;
  const members={fix:bot("修复员"),git:bot("提交员"),publish:bot("发版员")};
  const {session,task}=await host.tasks.createTask({workspaceId:project.id,title:"原发版任务",...(isolatedTask ? {worktree:{sparse:false}} : {executorBotId:members.publish}),firstSession:{profileId:"work-mock",text:"准备发版"}});
  const source=session!.id;
  const idle=async(taskId:string)=>{
    await vi.waitFor(()=>expect(store.listSessions({taskId})[0]?.status).toBe("idle"),{timeout:6000});
    return store.listSessions({taskId})[0]!.id;
  };
  await idle(task.id);
  const request={...input,members};
  const plan=host.releasePlans, cmd=(action:string,more={})=>plan.command(source,{action,operation:input.operation,...more});
  return {servers,project,host,plan,source,cmd,store,task,idle,request,git,release,authorization,allow,refuse,change:()=>{changed=true;}};
}
it("carries the failure, applies the project grant to the actual turn and blocks missing or unverified checks",async()=>{
  const {host,store,source,project,cmd,request,idle,servers,change}=await setup();
  const itemId=randomUUID();
  store.appendItem({id:itemId,sessionId:source,type:"agent",markdown:"tar.exe 解压中文路径失败 Invalid empty pathname\nAuthorization: Bearer sensitive",streaming:false,createdAt:new Date().toISOString()});
  const policy={mode:"follow",workspaceIds:[project.id]};
  host.bots.save({changes:{permission:"full-auto",assignmentPolicy:policy}},request.members.fix);
  const {preview}=(await cmd("preview",{input:request}))!;
  const progress=(await cmd("confirm",{input:request,preview}))!;
  const manager=await idle(progress.managerId!);
  await host.taskPlans.startReady();
  const fix=progress.stages[0]!.taskId!, session=await idle(fix), task=store.getTask(fix)!;
  expect(task.originBrief?.itemId).toBe(itemId);
  expect(task.originBrief?.summary).not.toContain("sensitive");
  expect(task.requiredChecks?.[0]?.criterion).toContain("Invalid empty pathname");
  expect(task.requiredChecks?.at(-1)?.criterion).toContain("原故障的回归验证");
  expect(store.getSession(session)?.options.permission).toBe("full-auto");
  expect(servers.fakes.get("work-mock")!.calls.filter(c=>c.method==="turn/start").map(c=>c.params)).toContainEqual(expect.objectContaining({
    threadId:store.getSession(session)?.runtimeRef,sandboxPolicy:{type:"dangerFullAccess"}
  }));
  change();
  expect(()=>host.orchestration.submit(session,"完成","定向测试",{acceptanceChecks:[{criterion:"其他",status:"verified",detail:"通过"}]})).toThrow(/逐项/);
  const checks=task.requiredChecks!.map(row=>({requiredId:row.id,criterion:row.criterion,status:"unverified" as const,detail:"尚未实测"}));
  const result=host.orchestration.submit(session,"调查","归档",{acceptanceChecks:checks});
  expect(()=>host.orchestration.review(manager,result.id,true,"通过")).toThrow(/尚未验证/);
  host.orchestration.review(manager,result.id,false,"补测");
  host.bots.save({changes:{executionMode:"read-only"}},request.members.fix);
  expect(()=>assignmentPermission(store,fix)).toThrow(/接单权限已变化/);
},30000);
async function fixture() {
  const {host,plan,source,cmd,store,task,idle,request,git,release,change}=await setup();
  const {preview}=(await cmd("preview",{input:request}))!;
  const confirm=()=>cmd("confirm",{input:request,preview});
  const progress=(await confirm())!;
  expect(progress.error).toBeUndefined();
  const [fix,push,publish]=progress.stages.map(s=>s.taskId) as [string,string,string];
  expect(publish).toBe(task.id);
  const manager=await idle(progress.managerId!);
  await host.taskPlans.startReady();
  const fixSession=await idle(fix);
  const deliver=(s:string)=>{
    const checks=store.getTask(store.getSession(s)!.taskId!)!.requiredChecks;
    return host.orchestration.submit(s,"完成","已验证",{acceptanceChecks:checks?.map(row=>({requiredId:row.id,criterion:row.criterion,status:"verified" as const,detail:"使用当前候选重跑并核验文件"})) ?? [{criterion:"验收",status:"verified",detail:"通过"}]});
  };
  const accept=async(s:string)=>{
    const result=deliver(s);
    host.orchestration.review(manager,result.id,true,"证据符合");
    await host.taskPlans.startReady();
    return result;
  };
  change();
  return {host,plan,store,cmd,confirm,progress,fixSession,source,accept,idle,push,git,release,deliver,manager};
}
it("refuses a changed release candidate at review time",async()=>{
  const {host,deliver,fixSession,manager}=await fixture();
  const result=deliver(fixSession);
  vi.mocked(ops.snapshot).mockReturnValue("changed-after-submission");
  expect(()=>host.orchestration.review(manager,result.id,true,"通过")).toThrow(/交付版本/);
},30000);
it("preserves the original release session and resumes it once after two accepted results",async()=>{
  const {host,plan,cmd,confirm,progress,fixSession,source,accept,idle,push,git,release,deliver,store}=await fixture();
  expect((await confirm())?.stages.map(s=>s.taskId)).toEqual(progress.stages.map(s=>s.taskId));
  expect(store.listSessions({taskId:push})).toHaveLength(0);
  await expect(plan.step(source,input.operation)).rejects.toThrow();
  await accept(fixSession);
  const session=await idle(push);
  expect(()=>deliver(session)).toThrow(/release_step/);
  await plan.step(session,input.operation);
  expect(git).toHaveBeenCalledTimes(1);
  await accept(session);
  await vi.waitFor(()=>expect(store.findItems(source,"user",{},{}).filter(i=>i.id.startsWith("i-release-"))).toHaveLength(1));
  await cmd("retry");
  const resumes=store.findItems(source,"user",{},{}).filter(i=>i.id.startsWith("i-release-"));
  expect(resumes).toHaveLength(1);
  expect(store.latestWorkTurn(source)?.seq).toBeGreaterThan(resumes[0]!.seq);
  const recovered=new ReleasePlans(host);
  await recovered.step(source,input.operation);
  expect(release).toHaveBeenCalledTimes(1);
  await idle(progress.stages[2]!.taskId);
  await accept(source);
  expect((await cmd("status"))?.stages.map(s=>s.status)).toEqual(["已验收","已验收","已验收"]);
  await idle(progress.managerId!);
  const review={acceptanceChecks:[{criterion:"核对回执",status:"verified" as const,detail:"两端已核对"}]};
  const submit=()=>host.orchestration.submit(store.listSessions({taskId:progress.managerId})[0]!.id,"已交付两个安装包","两端核对通过",review);
  host.orchestration.setDeliveryMode(progress.managerId!, "strict");
  const first=submit();
  await vi.waitFor(()=>expect(reports(store,source).filter(m=>m.includes("待你验收"))).toHaveLength(1));
  expect(reports(store,source).some(m=>m.includes("协作已完成"))).toBe(false);
  host.orchestration.reviewByUser(progress.managerId!,first.id,true,"核对通过");
  await vi.waitFor(()=>expect(reports(store,source).some(m=>m.includes("协作已完成"))).toBe(true));
  new ReleasePlans(host).observe();
  await Promise.resolve();
  expect(reports(store,source).filter(m=>m.includes("协作已完成"))).toEqual([expect.stringContaining("已交付两个安装包。验证记录：两端核对通过")]);
  expect(reports(store,source).at(-1)).toContain("https://example.invalid/android");
  expect(store.getSession(source)?.collaborationNoticeAt).toEqual(expect.any(String));
},30000);
it("does not publish from a queued continuation while the original session is paused",async()=>{
  const {host,plan,source,accept,fixSession,push,idle,release,store}=await fixture();
  await accept(fixSession);
  const git=await idle(push);
  await plan.step(git,input.operation);
  host.sessions.inbox.pause(source);
  await accept(git);
  const queued=()=>store.findItems(source,"user").filter(item=>item.id.startsWith("i-release-"));
  await vi.waitFor(()=>expect(queued()).toMatchObject([{delivery:"held"}]));
  await expect(plan.step(source,input.operation)).rejects.toThrow(/启动回执/);
  expect(release).not.toHaveBeenCalled();
  expect(host.sessions.inbox.isPaused(source)).toBe(true);
  host.sessions.inbox.resume(source);
  await vi.waitFor(()=>expect(store.latestWorkTurn(source)?.seq).toBeGreaterThan(queued()[0]!.seq),{timeout:6000});
  await plan.step(source,input.operation);
  expect(release).toHaveBeenCalledTimes(1);
  expect(queued()).toHaveLength(1);
},30000);
it("expires a held release wake-up after stop without silencing the original conversation",async()=>{
  const {host,plan,source,accept,fixSession,push,idle,release,store,cmd}=await fixture();
  await accept(fixSession);
  const git=await idle(push);
  await plan.step(git,input.operation);
  host.sessions.inbox.pause(source);
  await accept(git);
  const queued=()=>store.findItems(source,"user").find(item=>item.id.startsWith("i-release-"));
  await vi.waitFor(()=>expect(queued()).toMatchObject({delivery:"held"}));
  await cmd("stop");
  const turn=store.latestWorkTurn(source)?.id;
  host.sessions.inbox.resume(source);
  await vi.waitFor(()=>expect(queued()).toMatchObject({delivery:"expired"}));
  expect(store.latestWorkTurn(source)?.id).toBe(turn);
  expect(release).not.toHaveBeenCalled();
  const personal=retryChat(store,source).send("刚才哪个环节暂停了？");
  expect(()=>host.sessions.inbox.checkSource(personal)).not.toThrow();
  expect(()=>plan.checkWork(store.getSession(source)!.taskId!)).not.toThrow();
},30000);
it("stops a queued Git card after a member loses permission",async()=>{
  const {host,plan,progress,fixSession,accept,push,store}=await fixture();
  const result=await accept(fixSession);
  expect(result.state).toBe("submitted");
  const bot=host.bots.bot(progress.request.members.git);
  await host.bots.patch(bot.id,{enabled:false});
  expect(plan.canStart(push)).toBe(false);
  await vi.waitFor(()=>expect(reports(store,store.listSessions({taskId:progress.original})[0]!.id)).toContainEqual(expect.stringContaining("无项目权限")));
  const target=store.listSessions({taskId:push})[0];
  if (target) await expect(plan.step(target.id,input.operation)).rejects.toThrow(/停用|权限/);
},30000);
it("restores just Android after a partial result and blocks competing launches",async()=>{
  const {plan,cmd,source,accept,fixSession,push,idle,release,store}=await fixture();
  await accept(fixSession);
  const git=await idle(push);
  await plan.step(git,input.operation);
  await accept(git);
  await vi.waitFor(()=>expect(store.findItems(source,"user",{},{}).some(i=>i.id.startsWith("i-release-"))).toBe(true));
  release.mockImplementationOnce(async(run,guard,save)=>{
    guard();
    run.proofs.studio={status:"published",assets:[],releaseId:501};
    save();
    throw Error("Android 超时");
  });
  await expect(plan.step(source,input.operation)).rejects.toThrow(/超时/);
  await vi.waitFor(()=>expect(reports(store,source).filter(m=>m.includes("Android 超时"))).toHaveLength(1));
  const retry=plan.step(source,input.operation);
  await expect(plan.step(source,input.operation)).rejects.toThrow(/已有操作/);
  const result=await retry;
  expect(result.publications.studio?.releaseId).toBe(501);
  expect(result.publications.android?.status).toBe("published");
  expect((await cmd("status"))?.error).toBeUndefined();
  await plan.step(source,input.operation);
  expect(release).toHaveBeenCalledTimes(2);
},30000);
it("ignores a late receipt after a person cancels during a Git operation",async()=>{
  const {plan,cmd,accept,fixSession,push,idle,git}=await fixture();
  await accept(fixSession);
  const session=await idle(push);
  git.mockImplementationOnce(async(run,guard,save)=>{
    guard();
    await cmd("stop");
    run.pushed="c".repeat(40);
    save();
  });
  await expect(plan.step(session,input.operation)).rejects.toThrow(/停止/);
  expect((await cmd("status"))?.pushed).toBeUndefined();
},30000);
it("rejects a revoked grant and never treats a returned delivery as accepted",async()=>{
  const {plan,cmd,source,host,deliver,fixSession,manager,push,git,release}=await fixture();
  host.orchestration.review(manager,deliver(fixSession).id,false,"请重新验证");
  expect(plan.canStart(push)).toBe(false);
  await cmd("stop");
  await expect(plan.step(source,input.operation)).rejects.toThrow(/停止/);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it.each(["修复员","发版员"])("respects peer opt-out for %s when choosing automatically",async disabled=>{
  const {plan,source,store}=await setup(disabled);
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"排查启动失败",fromPerson:true,createdAt:new Date().toISOString()});
  await expect(plan.propose(source,{jobs:[{bot:"修复员",instruction:"分析故障"},{bot:"提交员",instruction:"复核"}]})).rejects.toThrow(/主动协作/);
},30000);

it("chooses peers for a direct goal without granting Git or publication via ordinary jobs",async()=>{
  const {plan,source,store,git,release,request,refuse}=await setup();
  const send=(text:string)=>store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const jobs=[{bot:"修复员",instruction:"修复启动问题",write:true},{bot:"提交员",instruction:"验证修复结果"},{bot:"发版员",instruction:"核对版本"}];
  for (const text of ["能否修复一下？","只分析启动问题","请分析启动问题","请修复启动问题，再让发版员核对版本","请修复启动问题，交给 @未知 复核"]) {
    send(text);
    refuse();
    await expect(plan.propose(source,{jobs})).rejects.toThrow();
  }
  send("那你修复一下，提交推送后继续发版。");
  await expect(plan.propose(source,{fix:"修复员",git:"提交员",push:true,paths:request.paths,notes:request.notes,releases:request.releases})).rejects.toThrow(/文件/);
  refuse("提交需核对专用步骤的授权");
  await expect(plan.propose(source,{jobs:[jobs[0],{bot:"提交员",instruction:"提交并推送"}]})).rejects.toThrow(/专用步骤/);
  const receipt=await plan.propose(source,{jobs});
  expect(receipt.status).toBe("已派卡");
  expect(receipt.taskIds.map(id=>id && store.getTask(id)?.holderBot?.id)).toEqual([request.members.fix,request.members.git,request.members.publish]);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it.each(["clean","modified","untracked","hidden","in-place","release","checkout"] as const)("keeps the right input for a newly coordinated repair and review (%s)",async mode=>{
  const {host,store,plan,source,idle,project,git,release,cmd,request,refuse}=await setup(undefined,true,mode==="checkout");
  if (mode==="checkout") {
    const cwd=store.getSession(source)!.cwd!;
    writeFileSync(join(cwd,"work.txt"),"uncommitted input");
    await expect(cmd("preview",{input:request})).rejects.toThrow("工作树不一致");
  }
  if (mode==="hidden") execFileSync("git",["update-index","--assume-unchanged","work.txt"],{cwd:project.path,windowsHide:true});
  if (mode==="modified" || mode==="hidden") writeFileSync(join(project.path,"work.txt"),"existing change");
  if (mode==="untracked") writeFileSync(join(project.path,"other.txt"),"existing input");
  const text=mode==="in-place"?"请在原目录安排机器人修复启动问题，再验证。":mode==="release"?"安排机器人修复启动问题，提交推送后继续发版。":"请安排机器人修复启动问题，再验证。";
  if (mode==="in-place") {
    store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请在原目录只读分析启动问题，不改文件。",fromPerson:true,createdAt:new Date().toISOString()});
    refuse();
    await expect(plan.propose(source,{jobs:[{bot:"修复员",instruction:"修复启动问题",write:true},{bot:"提交员",instruction:"验证修复结果"}]})).rejects.toThrow();
  }
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const receipt=await plan.propose(source,{jobs:[{bot:"修复员",instruction:"修复启动问题",write:true},{bot:"提交员",instruction:"验证修复结果"}]});
  expect(receipt.status).toBe("已派卡");
  const first=receipt.taskIds[0]!, second=receipt.taskIds[1]!;
  const manager=store.getTask(first)!.managerTaskId!;
  const lead=await idle(manager);
  await host.taskPlans.startReady();
  const worker=await idle(first);
  const cwd=store.getSession(worker)!.cwd??project.path;
  expect(host.taskPlans.worktrees.hasLeadTree(manager,project.id)).toBe(mode==="checkout");
  if (mode==="checkout") {
    expect(cwd).not.toBe(project.path);
    expect(cwd).toBe(store.getSession(source)!.cwd);
    expect(isBotDelivery(store,manager)).toBe(false);
    expect(host.taskPlans.worktrees.managedCheckouts().filter(row=>row.cwd===cwd).map(row=>row.taskId)).toEqual([store.getSession(source)!.taskId]);
    expect(store.getSession(lead)?.cwd).toBe(cwd);
    expect(readFileSync(join(cwd,"work.txt"),"utf8")).toBe("uncommitted input");
    writeFileSync(join(cwd,"work.txt"),"verified change");
    writeFileSync(join(project.path,"work.txt"),"parallel change");
    const checks=store.getTask(first)!.requiredChecks?.map(c=>({requiredId:c.id,criterion:c.criterion,status:"verified" as const,detail:"通过"}));
    const result=host.orchestration.submit(worker,"已修复","检查", {acceptanceChecks:checks?.length?checks:[{criterion:"修复",status:"verified",detail:"通过"}]});
    host.orchestration.review(lead,result.id,true,"已验证");
    await host.taskPlans.startReady();
    const reviewer=store.getSession(await idle(second))!;
    expect(reviewer.cwd).toBe(cwd);
    expect(readFileSync(join(reviewer.cwd!,"work.txt"),"utf8")).toBe("verified change");
    expect(readFileSync(join(project.path,"work.txt"),"utf8")).toBe("parallel change");
  } else expect(cwd).toBe(project.path);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30_000);

it("queues the delegated repair first and starts read-only verification only after acceptance",async()=>{
  const {host,plan,source,store,idle,git,release,request,refuse,allow}=await setup();
  const send=(text:string)=>store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const jobs=[{bot:"修复员",instruction:"处理上一轮查出的故障",write:true,contract:"archive-repair"},{bot:"提交员",instruction:"验证中文路径回归用例"}];
  for (const text of ["安排机器人分析是否需要修复","请安排机器人只读检查","安排机器人修复一下，全程只读","别安排机器人修复","能否安排机器人修复一下？","安排机器人修复一下，交给 @未知 验证"]) {
    send(text);
    refuse();
    await expect(plan.propose(source,{jobs})).rejects.toThrow();
  }
  store.appendItem({id:randomUUID(),sessionId:source,type:"agent",markdown:"tar.exe 解压中文路径失败",streaming:false,createdAt:new Date().toISOString()});
  const text="那你安排机器人修复一下，提交推送后继续发版。";
  send(text);
  store.updateSession(source,{status:"running"});
  refuse("仅允许用 jobs 承接修复和验证");
  await expect(plan.propose(source,{fix:"修复员",git:"提交员",push:true,paths:request.paths,notes:request.notes,releases:request.releases})).rejects.toThrow(/jobs/);
  refuse("提交需核对专用步骤的授权");
  await expect(plan.propose(source,{jobs:[jobs[0],{bot:"提交员",instruction:"提交并推送"}]})).rejects.toThrow(/专用步骤/);
  allow({followUp:"请只补充允许提交的文件范围、是否允许公开发布、发布产品、版本号、正式版或测试版、公开发布说明。"});
  const receipt=await plan.propose(source,{jobs,includePreviousAnswer:true});
  expect(receipt.status).toContain("本轮结束后自动派卡");
  expect(receipt.note).toContain("只追问缺失的授权");
  expect(await plan.propose(source,{jobs})).toEqual(receipt);
  store.updateSession(source,{status:"idle"});
  plan.observe();
  const progress=await vi.waitFor(async()=>{
    const run=await plan.command(source,{action:"status"});
    expect(run?.stages).toHaveLength(2);
    return run!;
  },{timeout:6000});
  const [fix,verify]=progress.stages.map(s=>s.taskId) as [string,string];
  const manager=await idle(progress.managerId!);
  expect(store.listItems(manager).some(i=>i.type==="user" && i.text.includes("只追问缺失的授权"))).toBe(true);
  await host.taskPlans.startReady();
  const session=await idle(fix), task=store.getTask(fix)!;
  expect(store.getSession(session)?.options.permission).toBe("full-auto");
  expect(task.originBrief?.goal).toBe(text);
  expect(task.originBrief?.summary).toContain("解压中文路径失败");
  expect(task.requiredChecks?.map(row=>row.criterion)).toEqual(expect.arrayContaining([
    expect.stringContaining("中文路径"),"按分工交付成果和验证证据。"
  ]));
  const result=host.orchestration.submit(session,"已修复","回归通过",{acceptanceChecks:task.requiredChecks!.map(row=>({
    requiredId:row.id,criterion:row.criterion,status:"verified" as const,detail:"重跑中文路径用例通过"
  }))});
  expect(plan.canStart(verify)).toBe(false);
  host.orchestration.review(manager,result.id,true,"通过");
  await host.taskPlans.startReady();
  const next=await idle(verify);
  expect(store.getSession(next)?.options.permission).toBe("read-only");
  expect(store.listItems(next).some(i=>i.type==="user" && i.text.includes("缺失的授权"))).toBe(true);
  await expect(plan.step(next,receipt.operation)).rejects.toThrow(/仅本次受管/);
  const reviewed=host.orchestration.submit(next,"验证归档通过","隔离环境核对",{acceptanceChecks:[{criterion:"核对中文路径",status:"verified",detail:"通过"}]});
  host.orchestration.review(manager,reviewed.id,true,"复核通过");
  await vi.waitFor(()=>expect(reports(store,source)).toContainEqual(expect.stringContaining("请只补充允许提交的文件范围、是否允许公开发布、发布产品、版本号、正式版或测试版、公开发布说明")));
  expect(reports(store,source).join("")).not.toMatch(/是否允许提交|是否允许推送|协作已完成/);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

const retryJobs=[{bot:"修复员",instruction:"修复中文路径解压失败",write:true},{bot:"提交员",instruction:"只读验证中文路径回归用例"}];

it("gives the permission check the bot's last question and never dispatches a malformed or stale grant",async()=>{
  const {host,plan,store,request,authorization,refuse}=await setup(undefined,true);
  const home=await host.bots.home(request.members.publish);
  const {send,answer}=retryChat(store,home.id);
  const count=store.listTasks().length;
  const propose=()=>plan.propose(home.id,{jobs:retryJobs});
  answer("这次只讨论解压失败的原因，可以吗？");
  send("好");
  refuse("本人只同意讨论");
  await expect(propose()).rejects.toThrow(/只同意讨论/);
  answer("我把解压问题修好，再让同事独立验证，可以吗？");
  send("好");
  authorization.mockResolvedValueOnce("没问题").mockResolvedValueOnce(JSON.stringify({permit:true,evidence:"不存在的原话"}));
  await expect(propose()).rejects.toThrow(/未能核实/);
  await expect(propose()).rejects.toThrow(/未能核实/);
  const input=authorization.mock.calls.at(-1)![0];
  expect(input.instructions).toContain("amo_whoami");
  expect(input.instructions).toContain("发版员");
  expect(JSON.parse(input.text)).toMatchObject({本人:"好",对话:expect.arrayContaining([
    {回复:"这次只讨论解压失败的原因，可以吗？"},{回复:"我把解压问题修好，再让同事独立验证，可以吗？"}
  ])});
  authorization.mockImplementationOnce(async()=>{
    send("等一下，我要换项目。");
    return JSON.stringify({permit:true,evidence:"好"});
  });
  await expect(propose()).rejects.toThrow(/原消息已变化/);
  expect(store.listTasks()).toHaveLength(count);
  expect(plan.history(home.id)).toEqual([]);
  answer("确认仍用刚才的项目，着手修复并独立验证吗？");
  const consent=send("好");
  store.updateSession(home.id,{status:"running"});
  const accepted=await propose();
  expect(plan.history(home.id)).toMatchObject([{operation:accepted.operation,messageId:consent.id,queued:true}]);
  await plan.command(home.id,{action:"stop",operation:accepted.operation});
},30000);

it("lets the source model stop only the active relay in its own chat, with a new personal message",async()=>{
  const {plan,store,source,authorization}=await setup();
  const {send}=retryChat(store,source);
  send("先排查再复核。");
  const receipt=await plan.propose(source,{jobs:[{bot:"修复员",instruction:"排查"},{bot:"提交员",instruction:"复核"}]});
  const relay=(action:string,operation=receipt.operation)=>plan.propose(source,{relay:{action,operation}});
  await expect(relay("stop")).rejects.toThrow(/本人本轮/);
  send("这个流程到此为止。");
  await expect(relay("stop",randomUUID())).rejects.toThrow(/当前会话/);
  await expect(relay("retry")).rejects.toThrow(/等待恢复/);
  expect(await relay("status")).toMatchObject({status:"已派卡",note:""});
  expect((await relay("stop")).status).toBe("已停止");
  expect(plan.history(source)[0]?.stopped).toBe(true);
  expect(authorization).not.toHaveBeenCalled();
},30000);

async function relayFixture(existingLead=false, withRepository=false) {
  const base=await setup(undefined,withRepository);
  const {host,project,request,store,idle,plan}=base;
  const projectMode=(mode:"standard"|"read-only")=>saveExecutionPolicy(store,{
    expected:readExecutionPolicy(store),value:{ownerBased:true,defaultMode:mode,projects:[]}
  });
  projectMode("standard");
  host.bots.save({changes:{executionMode:"standard", assignmentPolicy:{mode:"project",workspaceIds:[project.id]}}},request.members.fix);
  const topicId=host.topics.createTopic({title:"接力权限",workspaceIds:[project.id]}).id;
  const create=async(title:string,lead=false)=>{
    const {task}=await host.tasks.createTask({workspaceId:project.id,topicId,title,...(lead?{lead:true,leadMode:"local" as const,leadWorktree:false}:{}),
      firstSession:{profileId:"work-mock",text:title}});
    await idle(task.id);
    return task.id;
  };
  const managerId=existingLead?await create("已有主控",true):undefined;
  const original=await create("核对中文路径问题");
  const source=await idle(original);
  const authorization={operation:randomUUID(),request:"修复中文路径解压问题并复核",managerId,members:{fix:"",git:"",publish:""},
    jobs:retryJobs.map((job,i)=>({botId:i?request.members.git:request.members.fix,instruction:job.instruction,write:!!job.write})),
    paths:[],commit:false,push:false,notes:"",releases:[]};
  const command=(action:string,preview?:string)=>plan.command(source,{action,input:authorization,operation:authorization.operation,preview});
  const tighten=()=>host.tasks.updateExecutionSetting(original,{choice:"read-only",revision:host.tasks.executionSetting(original).revision});
  const restore=()=>host.tasks.updateExecutionSetting(original,{choice:"inherit",confirmElevation:true,revision:host.tasks.executionSetting(original).revision});
  return {...base,source,original,managerId,command,projectMode,tighten,restore};
}

it.each([false,true])("refuses writable collaboration from a read-only task in a standard project (existing lead %s)",async existing=>{
  const {plan,source,store,command,tighten,git,release}=await relayFixture(existing);
  const count=store.listTasks().length;
  const preview=(await command("preview"))!.preview;
  tighten();
  await expect(command("confirm",preview)).rejects.toThrow(/原任务只读/);
  await expect(command("preview")).rejects.toThrow(/原任务只读/);
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请安排机器人修复中文路径解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  await expect(plan.propose(source,{jobs:retryJobs})).rejects.toThrow(/原任务只读/);
  expect(store.listTasks()).toHaveLength(count);
  expect(plan.history(source)).toEqual([]);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it("invalidates an old preview and persisted queue after restoring the task permission",async()=>{
  const {plan,source,store,host,command,tighten,restore}=await relayFixture();
  const revoke=()=>{
    tighten();
      if (store.getSession(source)?.status === "running") {
        expect(restore).toThrow(/停止|收紧/);
        store.updateSession(source,{status:"idle"});
      }
      restore();
  };
  const count=store.listTasks().length;
  const preview=(await command("preview"))!.preview;
  revoke();
  await expect(command("confirm",preview)).rejects.toThrow(/已变化/);
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请安排机器人修复中文路径解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  store.updateSession(source,{status:"running"});
  const queued=await plan.propose(source,{jobs:retryJobs});
  expect(queued.taskIds).toEqual([]);
  revoke();
  store.updateSession(source,{status:"idle"});
  const recovered=new ReleasePlans(host);
  recovered.observe();
  await vi.waitFor(()=>expect(recovered.history(source)).toMatchObject([{queued:false,stopped:true,error:expect.stringContaining("授权"),stages:[]}]));
  await expect(recovered.command(source,{action:"retry",operation:queued.operation})).rejects.toThrow(/撤销/);
  expect(store.listTasks()).toHaveLength(count);
},30000);

it("still permits a read-only handoff from a read-only origin",async()=>{
  const {plan,source,host,store,tighten,idle,servers}=await relayFixture();
  tighten();
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请 @修复员 先诊断再交给 @提交员 复核",fromPerson:true,createdAt:new Date().toISOString()});
  const receipt=await plan.propose(source,{jobs:[{bot:"修复员",instruction:"诊断"},{bot:"提交员",instruction:"复核"}]});
  expect(receipt.error).toBeUndefined();
  expect(receipt.taskIds.map(id=>taskExecutionPermission(store,id!))).toEqual(["read-only","read-only"]);
  await host.taskPlans.startReady();
  const worker=store.getSession(await idle(receipt.taskIds[0]!))!;
  expect(servers.fakes.get("work-mock")!.calls.filter(c=>c.method==="turn/start").map(c=>c.params)).toContainEqual(expect.objectContaining({
    threadId:worker.runtimeRef,sandboxPolicy:expect.objectContaining({type:"readOnly"})
  }));
},30000);

it("never upgrades a legacy queued repair with no source authorization stamp on recovery",async()=>{
  const {plan,source,host,store}=await relayFixture();
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"修复解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  store.updateSession(source,{status:"running"});
  const queued=await plan.propose(source,{jobs:retryJobs});
  const count=store.listTasks().length;
  const key="bots.release-plans";
  const rows=JSON.parse(store.getKv(key)!.value);
  expect(rows[0]).toMatchObject({queued:true,sourceStamp:expect.any(String)});
  delete rows[0].sourceStamp;
  store.setKv(key,JSON.stringify(rows));
  store.updateSession(source,{status:"idle"});
  const restart=new ReleasePlans(host);
  restart.observe();
  await vi.waitFor(()=>expect(restart.history(source)).toMatchObject([{operation:queued.operation,stopped:true,stages:[]}]));
  expect(store.listTasks()).toHaveLength(count);
},30000);

it("rechecks the origin inside the dispatch transaction and before retrying an empty plan",async()=>{
  const {host,store,source,command,tighten,restore}=await relayFixture(true);
  const count=store.listTasks().length;
  const preview=(await command("preview"))!.preview;
  const propose=host.taskPlans.propose.bind(host.taskPlans);
  vi.spyOn(host.taskPlans,"propose").mockImplementationOnce((...args)=>{
    tighten();
    restore();
    return propose(...args);
  });
  const result=(await command("confirm",preview))!;
  expect(result.error).toMatch(/授权已变化/);
  expect(result.stages).toEqual([]);
  await expect(new ReleasePlans(host).command(source,{action:"retry",operation:result.operation})).rejects.toThrow(/授权已变化/);
  expect(store.listTasks()).toHaveLength(count);
},30000);

it.each([false,true])("limits each delivery and only a newly created lead after revocation (existing lead %s)",async existing=>{
  const {plan,host,store,command,idle,tighten,restore,source,servers}=await relayFixture(existing);
  const progress=(await command("confirm",(await command("preview"))!.preview))!;
  expect(progress.error).toBeUndefined();
  const [worker,review]=progress.stages.map(s=>s.taskId) as [string,string];
  await idle(progress.managerId!);
  await host.taskPlans.startReady();
  const session=store.getSession(await idle(worker))!;
  expect(servers.fakes.get("work-mock")!.calls.filter(c=>c.method==="turn/start").map(c=>c.params)).toContainEqual(expect.objectContaining({
    threadId:session.runtimeRef,approvalPolicy:"on-request",sandboxPolicy:expect.objectContaining({type:"readOnly"})
  }));
  expect(taskExecutionPermission(store,review)).toBe("read-only");
  expect(plan.canStart(worker)).toBe(true);
  tighten();
  expect(relayExecutionLimit(store,progress.managerId!)).toBe(existing?"standard":"read-only");
  expect(relayExecutionLimit(store,worker)).toBe("read-only");
  expect(plan.canStart(worker)).toBe(false);
  restore();
  const recovered=new ReleasePlans(host);
  expect(recovered.canStart(worker)).toBe(false);
  expect(()=>recovered.checkWork(worker)).toThrow(/授权|只读/);
  await expect(recovered.command(source,{action:"retry",operation:progress.operation})).rejects.toThrow(/授权|只读/);
  expect(store.listSessions({taskId:review})).toHaveLength(0);
},30000);

it("preserves an explicit Bot restriction when the default changes",async()=>{
  const {host,store,plan,request,projectMode,idle}=await relayFixture(false,true);
  host.bots.save({changes:{permission:"read-only"}},request.members.publish);
  const home=await host.bots.home(request.members.publish);
  expect(home.options.permission).toBe("read-only");
  store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text:"修复解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  projectMode("read-only");
  await expect(plan.propose(home.id,{jobs:retryJobs})).rejects.toThrow(/当前机器人只读/);
  projectMode("standard");
  await expect(plan.propose(home.id,{jobs:retryJobs})).rejects.toThrow(/只读/);
  host.bots.save({changes:{executionMode:"standard"}},request.members.publish);
  const receipt=await plan.propose(home.id,{jobs:retryJobs});
  expect(receipt.status).toBe("已派卡");
  await host.taskPlans.startReady();
  expect(store.getSession(await idle(receipt.taskIds[0]!))?.options.permission).toBe("workspace-write");
  expect(taskExecutionPermission(store,receipt.taskIds[1]!)).toBe("read-only");
},30000);

it("rejects the accepted Git step and its recovery after the original release task was tightened and restored",async()=>{
  const {host,source,store,accept,fixSession,push,idle,git,release}=await fixture();
  await accept(fixSession);
  const session=await idle(push);
  const original=store.getSession(source)!.taskId!;
  host.tasks.updateExecutionSetting(original,{choice:"read-only",revision:host.tasks.executionSetting(original).revision});
  host.tasks.updateExecutionSetting(original,{choice:"inherit",confirmElevation:true,revision:host.tasks.executionSetting(original).revision});
  const recovered=new ReleasePlans(host);
  await expect(recovered.step(session,input.operation)).rejects.toThrow(/授权|只读/);
  await expect(recovered.command(source,{action:"retry",operation:input.operation})).rejects.toThrow(/授权|只读/);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it("renders only the question supplied with the authorized plan, independent of the words in the request",()=>{
  const ask=(request:string,followUp?:string)=>missingDetails({...input,request,followUp,jobs:[{botId:"a",instruction:"修复",write:true}]});
  expect(ask("修复发版工具并验证")).toBe("");
  expect(ask("修复后推送通知")).toBe("");
  expect(ask("修复并提交")).toBe("");
  expect(ask("修复并提交","准备提交哪些文件？")).toBe("准备提交哪些文件？");
  expect(ask("按刚才那样办。","公开发布说明怎么写？")).toBe("公开发布说明怎么写？");
});
it("does not start a writable relay from a bot chat without a project baseline",async()=>{
  const {host,plan,store,request}=await setup();
  const home=await host.bots.home(request.members.publish);
  store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text:"修复解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  const before=store.listTasks().length;
  await expect(plan.propose(home.id,{jobs:retryJobs})).rejects.toThrow(/Git 基准/);
  expect(store.listTasks()).toHaveLength(before);
},30000);

it("recovers a missed blocker only in the originating Bot chat and leaves approvals with the worker",async()=>{
  const {host,plan,store,idle,request,source}=await setup(undefined,true);
  const home=await host.bots.home(request.members.publish);
  store.appendItem({id:randomUUID(),sessionId:home.id,type:"user",text:"修复解压问题并复核",fromPerson:true,createdAt:new Date().toISOString()});
  const receipt=await plan.propose(home.id,{jobs:retryJobs});
  await host.taskPlans.startReady();
  const worker=await idle(receipt.taskIds[0]!);
  const progress=await plan.command(home.id,{action:"status"});
  const manager=await idle(progress!.managerId!);
  expect(isBotDelivery(store,progress!.managerId!)).toBe(true);
  expect(store.getSession(manager)?.cwd).toBeTruthy();
  expect(store.getSession(worker)?.cwd).toBe(store.getSession(manager)?.cwd);
  const userItems=store.findItems(home.id,"user");
  expect(plan.history(home.id)).toEqual([progress]);
  expect(plan.history(source)).toEqual([]);
  expect(plan.history(manager)).toEqual([]);
  expect(plan.history(worker)).toEqual([]);
  store.appendItem({id:randomUUID(),sessionId:worker,type:"error",message:"目录不可写\nAuthorization: Bearer sensitive",createdAt:new Date().toISOString()});
  store.updateSession(worker,{status:"error"});
  const restart=new ReleasePlans(host);
  restart.observe();
  await vi.waitFor(()=>expect(reports(store,home.id)).toHaveLength(1));
  expect(reports(store,home.id)[0]).toContain("目录不可写");
  expect(reports(store,home.id)[0]).not.toContain("sensitive");
  restart.observe();
  await Promise.resolve();
  expect(reports(store,home.id)).toHaveLength(1);
  host.publish({type:"session.upserted",session:store.updateSession(worker,{status:"awaiting-approval"})});
  await vi.waitFor(()=>expect(reports(store,home.id).at(-1)).toContain("需要操作审批"));
  expect(store.getSession(worker)?.status).toBe("awaiting-approval");
  const decision=host.collab.requestDecisionFromSession(manager,"是否允许处理指定范围？",[]);
  await vi.waitFor(()=>expect(reports(store,home.id).at(-1)).toContain("是否允许处理指定范围"));
  expect(store.findItems(home.id,"notice").at(-1)).toMatchObject({collaborationDecisionId:decision.id});
  expect(store.findItems(home.id,"user")).toEqual(userItems);
  expect(reports(store,source)).toEqual([]);
  await plan.command(home.id,{action:"stop",operation:receipt.operation});
  store.updateSession(worker,{status:"interrupted"});
  restart.observe();
  await Promise.resolve();
  expect(reports(store,home.id)).toHaveLength(3);
},30000);

async function collaborationQuestion(base:Awaited<ReturnType<typeof setup>>,source:string) {
  const {plan,host,store,idle}=base;
  retryChat(store,source).send("修复解压问题并复核");
  const receipt=await plan.propose(source,{jobs:retryJobs});
  await host.taskPlans.startReady();
  const worker=await idle(receipt.taskIds[0]!);
  const managerId=(await plan.command(source,{action:"status",operation:receipt.operation}))!.managerId!;
  const manager=await idle(managerId);
  const question=host.collab.requestDecisionFromSession(manager,"这次先检查哪个文件？",["甲","乙"]);
  const notice=()=>store.findItems(source,"notice").find(i=>i.type==="notice" && i.collaborationDecisionId===question.id);
  await vi.waitFor(()=>expect(notice()).toBeDefined());
  const itemId=notice()!.id;
  const target=plan.decisionAtSource(itemId)!;
  expect(target).toMatchObject({taskId:managerId,decisionId:question.id});
  return {source,manager,managerId,worker,question,itemId,target};
}

it("retires only the transferred collaboration's chat notices, even on recovery and a late HTTP answer",async()=>{
  const base=await setup(undefined,true), {host,request,store,source,plan}=base;
  const home=await host.bots.home(request.members.publish);
  const first=await collaborationQuestion(base,home.id);
  const second=await collaborationQuestion(base,source);
  expect(first.target).toMatchObject({kind:"bot",id:request.members.publish});
  expect(second.target).toMatchObject({kind:"task",id:base.task.id});
  const token=randomUUID();
  const http=await startHostServer({service:host,token,allowedOrigins:[]});
  const headers={authorization:"Bearer "+token,connection:"close","content-type":"application/json"};
  const target=async(itemId:string)=>(await fetch(http.url+"/api/responsibility/collaboration/"+itemId+"/decision",{headers})).json();
  const reply=(row:typeof first,noticeId=row.itemId)=>fetch(http.url+"/api/responsibility/"+row.target.kind+"/"+row.target.id+"/respond",{
    method:"POST",headers,body:JSON.stringify({taskId:row.managerId,revision:row.target.revision,collaborationNoticeId:noticeId,response:{kind:"decision",answer:"甲"}})
  });
  try {
    expect(await target(first.itemId)).toEqual(first.target);
    const before=reports(store,home.id);
    const chain=host.collaborationChain(first.managerId)!;
    new ResponsibilitySnapshot(host).transfer(first.managerId,chain.transfer!.revision,{kind:"task",id:first.managerId},"以后在根任务决定");
    const next=host.collab.requestDecisionFromSession(first.manager,"转交后的新问题",[]);
    host.publish({type:"session.upserted",session:store.updateSession(first.worker,{status:"awaiting-approval"})});
    new ReleasePlans(host).observe();
    await Promise.resolve();
    expect(reports(store,home.id)).toEqual(before);
    expect(store.findItems(home.id,"notice").some(i=>i.type==="notice" && i.collaborationDecisionId===next.id)).toBe(false);
    expect(host.collaborationChain(first.managerId)?.actions.some(a=>a.request.kind==="decision" && a.request.decision.id===next.id)).toBe(true);
    expect(await target(first.itemId)).toBeNull();
    expect((await reply(first)).status).toBe(409);
    expect(store.getDecision(first.question.id)?.state).toBe("open");
    expect(await target(second.itemId)).toEqual(second.target);
    expect((await reply(second,first.itemId)).status).toBe(409);
    expect((await reply(second)).ok).toBe(true);
    expect(store.getDecision(second.question.id)?.answer).toBe("甲");
    expect(plan.decisionAtSource(second.itemId)).toBeNull();
    expect((await reply(second)).status).toBe(409);
  } finally { await http.close(); }
},30000);

it.each(["project","coordinator"] as const)("keeps a collaboration receipt as history after a %s change",async change=>{
  const base=await setup(undefined,true), {host,request,store,plan,project}=base;
  const home=await host.bots.home(request.members.publish);
  const before=await collaborationQuestion(base,home.id);
  const messages=reports(store,home.id);
  let current=before.manager;
  if (change==="project") host.projects.updateWorkspace(project.id,{allowedBotIds:[request.members.fix,request.members.git]});
  else {
    const original=store.getSession(before.manager)!;
    store.archiveSubtree(before.manager);
    const next=store.createSession({...original,id:undefined,runtimeRef:"replacement-thread"});
    store.setKv("codex-lead-readonly:"+next.id,next.runtimeRef!);
    expect(host.orchestration.teamSession(before.managerId)).toBe(next.id);
    current=next.id;
  }
  host.collab.requestDecisionFromSession(current,"失效来源的新问题",[]);
  new ReleasePlans(host).observe();
  await Promise.resolve();
  expect(plan.decisionAtSource(before.itemId)).toBeNull();
  expect(store.getDecision(before.question.id)?.state).toBe("open");
  expect(reports(store,home.id)).toEqual(messages);
},30000);

function retryChat(store:Store,sessionId:string) {
  const item=()=>({id:randomUUID(),sessionId,createdAt:new Date().toISOString()});
  return {
    send:(text:string,fromPerson=true)=>store.appendItem({...item(),type:"user",text,fromPerson}),
    failed:(name="amo.bot_collaborate")=>store.appendItem({...item(),type:"tool",name,kind:"mcp",summary:name,status:"failed"}),
    completed:()=>store.appendItem({...item(),type:"tool",name:"amo.bot_collaborate",kind:"mcp",summary:"bot_collaborate",status:"completed"}),
    answer:(markdown:string)=>store.appendItem({...item(),type:"agent",markdown,streaming:false})
  };
}
it("retries a failed collaboration once with the original diagnosis and no Git or release grants",async()=>{
  const {plan,store,source,request,git,release,allow,authorization}=await setup();
  const {send,failed,answer}=retryChat(store,source);
  const diagnosis=answer("tar.exe 解压中文路径失败");
  const goal="那你安排机器人修复一下，提交推送后继续发版。";
  send(goal);
  failed();
  answer("派单失败，请重新说明。");
  const retry=send("再来一次");
  store.updateSession(source,{status:"running"});
  allow({retry:1});
  await expect(plan.propose(source,{fix:"修复员",git:"提交员",push:true,paths:request.paths})).rejects.toThrow(/jobs/);
  allow({retry:1,followUp:"还需要确认发布范围。"});
  const receipt=await plan.propose(source,{jobs:retryJobs});
  expect(JSON.parse(authorization.mock.calls.at(-1)![0].text)).toMatchObject({
    本人:"再来一次",对话:expect.arrayContaining([{本人:goal,失败原话编号:1},{回复:"派单失败，请重新说明。"}])
  });
  expect(receipt.status).toContain("本轮结束后自动派卡");
  expect(receipt.note).toContain("只追问缺失的授权");
  expect(await plan.propose(source,{jobs:retryJobs})).toEqual(receipt);
  store.updateSession(source,{status:"idle"});
  plan.observe();
  const run=await vi.waitFor(async()=>{
    const progress=await plan.command(source,{action:"status"});
    expect(progress?.stages).toHaveLength(2);
    return progress!;
  },{timeout:6000});
  expect(run.request).toMatchObject({request:goal,commit:false,push:false,releases:[]});
  expect(plan.history(source)).toMatchObject([{messageId:retry.id,operation:receipt.operation}]);
  expect(store.getTask(run.stages[0]!.taskId!)?.originBrief).toMatchObject({goal,itemId:diagnosis.id,summary:"tar.exe 解压中文路径失败"});
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it("recovers the original repair after 再来一次, a status question, 继续 and 重新派单",async()=>{
  const {plan,store,source,allow,refuse}=await setup();
  const {send,failed,answer}=retryChat(store,source);
  const diagnosis=answer("Studio 实际构建在源码解压阶段失败。Windows tar.exe 报 Invalid empty pathname。");
  const goal="那你安排机器人修复一下，提交推送后继续发版。";
  send(goal); failed(); send("再来一次"); failed(); send("还不行吗？");
  refuse("这是提问，不应派单");
  await expect(plan.propose(source,{jobs:retryJobs})).rejects.toThrow(/提问/);
  expect(await plan.command(source,{action:"status"})).toBeNull();
  send("继续"); failed();
  answer("请直接发送「重新派单」。");
  send("重新派单");
  allow({retry:3});
  const receipt=await plan.propose(source,{jobs:retryJobs});
  expect(receipt.taskIds).toHaveLength(2);
  expect((await plan.command(source,{action:"status"}))?.request.request).toBe(goal);
  expect(store.getTask(receipt.taskIds[0]!)?.originBrief?.itemId).toBe(diagnosis.id);
},30000);

it("resolves a long uninterrupted chain of failed retries including a final 继续",async()=>{
  const {plan,store,source,allow}=await setup();
  const {send,failed}=retryChat(store,source);
  const goal="安排机器人修复解压失败";
  send(goal); failed();
  for (let i=0;i<9;i++) {
    send("再试一次"); failed("mcp__amo__bot_collaborate");
  }
  send("继续");
  allow({retry:10});
  const receipt=await plan.propose(source,{jobs:retryJobs});
  expect(receipt.taskIds).toHaveLength(2);
  expect((await plan.command(source,{action:"status"}))?.request.request).toBe(goal);
},30000);

it("never takes a failed dispatch from another chat as consent, even with a screenshot",async()=>{
  const {host,project,plan,store,source,idle,allow,refuse}=await setup();
  const original=retryChat(store,source);
  original.send("安排机器人修复解压失败");
  original.failed();
  const {session,task}=await host.tasks.createTask({workspaceId:project.id,title:"另一会话",firstSession:{profileId:"work-mock",text:"检查截图"}});
  await idle(task.id);
  const other=retryChat(store,session!.id);
  const count=store.listTasks().length;
  other.send("【图片 1：image.png】 你自己尝试 直到完成。");
  refuse("请在原会话核对失败的安排");
  await expect(plan.propose(session!.id,{jobs:retryJobs})).rejects.toThrow(/原会话/);
  other.send("继续");
  allow({retry:1});
  await expect(plan.propose(session!.id,{jobs:retryJobs})).rejects.toThrow(/未能核实/);
  expect(store.listTasks()).toHaveLength(count);
  expect(await plan.command(source,{action:"status"})).toBeNull();
  expect(await plan.command(session!.id,{action:"status"})).toBeNull();
},30000);

it("keeps questions, intervening instructions, non-person messages and unrelated failures out of retries",async()=>{
  const {plan,store,source,refuse,allow}=await setup();
  const {send,failed,completed}=retryChat(store,source);
  const goal="安排机器人修复解压失败";
  const propose=()=>plan.propose(source,{jobs:retryJobs});
  const count=store.listTasks().length;
  send(goal); failed(); send("继续？");
  refuse("只是提问");
  await expect(propose()).rejects.toThrow(/提问/);
  send(goal); failed(); send("先别改"); failed(); send("继续");
  refuse();
  await expect(propose()).rejects.toThrow();
  send(goal); failed(); send("还不行吗？"); completed(); send("重新派单");
  allow({retry:1});
  await expect(propose()).rejects.toThrow();
  send(goal); failed(); send("继续"); completed(); send("再来一次");
  allow({retry:1});
  await expect(propose()).rejects.toThrow();
  send(goal); failed("amo.bot_peers"); send("再来一次");
  allow({retry:1});
  await expect(propose()).rejects.toThrow();
  send(goal,false); failed(); send("再来一次");
  allow({retry:1});
  await expect(propose()).rejects.toThrow();
  send(goal); failed(); send("再来一次",false);
  await expect(propose()).rejects.toThrow(/本人/);
  send("@修复员 修复 src/main.ts，然后 @提交员 提交"); failed(); send("再来一次");
  allow({retry:1});
  await expect(plan.propose(source,{fix:"修复员",git:"提交员",paths:["src/main.ts"]})).rejects.toThrow(/jobs/);
  send(goal); failed(); send("还不行吗？");
  refuse();
  await expect(propose()).rejects.toThrow();
  send("取消协作"); send("再来一次");
  refuse();
  await expect(propose()).rejects.toThrow();
  send("安排机器人只读检查解压问题"); failed(); send("重试");
  refuse("未明确授权修改");
  await expect(propose()).rejects.toThrow(/未明确授权/);
  send("@修复员 先修复解压问题，然后 @提交员 复核"); failed(); send("再试一次");
  refuse("与本人指定的顺序不符");
  await expect(plan.propose(source,{jobs:retryJobs.slice().reverse()})).rejects.toThrow(/顺序/);
  store.updateSession(source,{status:"running"});
  allow({retry:1});
  await propose();
  send("先别改");
  store.updateSession(source,{status:"idle"});
  plan.observe();
  await vi.waitFor(async()=>expect((await plan.command(source,{action:"status"}))?.stopped).toBe(true));
  expect(store.listTasks()).toHaveLength(count);
},30000);

it("validates unnamed release operations against the same explicit scope",async()=>{
  const {plan,source,store,request}=await setup();
  const input={fix:"修复员",git:"提交员",push:true,paths:request.paths,notes:request.notes,releases:request.releases};
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请修复 src/main.ts，然后提交并推送，公开发布 Studio 2.3.4 正式版、Android 1.2.3 正式版，发布说明：修复启动问题",fromPerson:true,createdAt:new Date().toISOString()});
  await expect(plan.propose(source,{...input,paths:["other.ts"]})).rejects.toThrow(/文件/);
  await expect(plan.propose(source,{...input,notes:"替换说明"})).rejects.toThrow(/公开说明/);
  expect((await plan.propose(source,input)).status).toBe("已派卡");
},30000);

it("dispatches the original request once and never adds Git or release authority",async()=>{
  const {plan,source,store,request,git,release,refuse}=await setup();
  const propose=()=>plan.propose(source,{fix:"修复员",git:"提交员",push:true,paths:request.paths,notes:request.notes,releases:request.releases});
  const add=(text:string,fromPerson=true)=>store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson,createdAt:new Date().toISOString()});
  add("转述发布要求",false);
  await expect(propose()).rejects.toThrow(/本人/);
  const count=store.listTasks().length;
  for (const text of ["先修复，提交推送后继续发版","例如 @修复员 修复，然后 @提交员 提交并推送","@修复员 先修复，@提交员 提交不要推送，@发版员 发布","@修复员 先修复，@提交员 提交并推送，@发版员 只发测试版"]) {
    add(text);
    await expect(propose()).rejects.toThrow();
  }
  const commit={fix:"修复员",git:"提交员",paths:request.paths};
  add("@修复员 先分析如何修复，然后 @提交员 复核提交记录");
  await expect(plan.propose(source,commit)).rejects.toThrow();
  add("@修复员 修复 src/main.ts，然后 @提交员 提交");
  refuse("只授权本地提交");
  await expect(plan.propose(source,{...commit,push:true})).rejects.toThrow();
  await expect(plan.propose(source,{...commit,paths:[...request.paths,"other.ts"]})).rejects.toThrow();
  expect(store.listTasks()).toHaveLength(count);
  add("@修复员 修复 src/main.ts，然后 @提交员 提交并推送，@发版员 公开发布 Studio 2.3.4 正式版、Android 1.2.3 正式版，发布说明：修复启动问题");
  const receipt=await propose();
  expect(receipt.status).toBe("已派卡");
  expect(await propose()).toEqual(receipt);
  const result=await plan.command(source,{action:"status"});
  expect(result?.stages.map(s=>s.role)).toEqual(["fix","git","publish"]);
  expect(result?.request.members).toEqual(request.members);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it("continues a settled chat but leaves a delivered task closed",async()=>{
  const {plan,store,task,source}=await setup();
  const text="@修复员 先检查文件，然后 @提交员 复核结果";
  retryChat(store,source).send(text);
  await expect(plan.command(source,{action:"chat",operation:randomUUID(),text})).rejects.toThrow(/未知/);
  const cmd=()=>plan.propose(source,{jobs:[{bot:"修复员",instruction:"检查文件"},{bot:"提交员",instruction:"复核结果"}]});
  store.updateTask(task.id,{column:"done"});
  await expect(cmd()).rejects.toThrow(/任务状态/);
  store.updateTask(task.id,{column:"review"});
  expect((await cmd()).taskIds).toHaveLength(2);
},30000);

it("drops stale queued work before dispatch and rejects a different recipient or extra write permission",async()=>{
  const {plan,store,source,request,authorization,refuse}=await setup();
  const send=(text:string)=>store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const text="请 @修复员 先分析故障，再 @提交员 评审结果";
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString(),
    botLetter:{kind:"mention",botId:request.members.fix,destination:"home",text,others:[{botId:request.members.git,destination:"home"}]}});
  const jobs=[{bot:"修复员",instruction:"分析故障"},{bot:"提交员",instruction:"评审结果"}];
  await expect(plan.propose(source,{jobs:[jobs[0],{bot:"发版员",instruction:"复核"}]})).rejects.toThrow(/收件人/);
  expect(authorization).not.toHaveBeenCalled();
  refuse();
  await expect(plan.propose(source,{jobs:[{...jobs[0],write:true,instruction:"修改文件"},jobs[1]]})).rejects.toThrow();
  store.updateSession(source,{status:"running"});
  const count=store.listTasks().length;
  const pending=await plan.propose(source,{jobs});
  expect(pending.taskIds).toEqual([]);
  send("取消协作");
  store.updateSession(source,{status:"idle"});
  plan.observe();
  await vi.waitFor(async()=>expect((await plan.command(source,{action:"status"}))?.stopped).toBe(true));
  expect(store.listTasks()).toHaveLength(count);
},30000);

it("dispatches a named repair and review once when the arranging turn ends",async()=>{
  const {plan,source,store,refuse}=await setup();
  const send=(text:string)=>store.appendItem({id:randomUUID(),sessionId:source,type:"user",text,fromPerson:true,createdAt:new Date().toISOString()});
  const jobs=[{bot:"修复员",instruction:"修复启动问题",write:true},{bot:"提交员",instruction:"复核结果"}];
  const text="请 @修复员 先排查并修复启动问题，然后 @提交员 复核结果";
  send(text+"，全程只读");
  refuse();
  await expect(plan.propose(source,{jobs})).rejects.toThrow();
  send("如果"+text+"会发生什么");
  refuse();
  await expect(plan.propose(source,{jobs})).rejects.toThrow();
  send(text);
  store.updateSession(source,{status:"running"});
  const receipt=await plan.propose(source,{jobs});
  expect(receipt.taskIds).toEqual([]);
  expect(receipt.note).not.toContain("只追问缺失的授权");
  expect(await plan.propose(source,{jobs})).toEqual(receipt);
  store.updateSession(source,{status:"idle"});
  plan.observe();
  await vi.waitFor(async()=>expect((await plan.command(source,{action:"status"}))?.stages).toHaveLength(2),{timeout:6000});
  expect(await plan.propose(source,{jobs})).toMatchObject({operation:receipt.operation,status:"已派卡"});
},30000);

it("enforces acceptance and limits a general sequence to the requested work",async()=>{
  const {host,plan,source,store,idle,git,release}=await setup();
  store.appendItem({id:randomUUID(),sessionId:source,type:"user",text:"请 @修复员 先诊断再交给 @提交员 复核",fromPerson:true,createdAt:new Date().toISOString()});
  const jobs=[{bot:"修复员",instruction:"诊断"},{bot:"提交员",instruction:"复核"}];
  await expect(plan.propose(source,{jobs,push:true})).rejects.toThrow();
  await plan.propose(source,{jobs});
  const result=(await plan.command(source,{action:"status"}))!;
  expect(result.preview).toBeUndefined();
  const [first,second]=result.stages.map(s=>s.taskId) as [string,string];
  expect(plan.canStart(second)).toBe(false);
  const manager=await idle(result.managerId!);
  const endedAt=store.getSession(source)?.endedAt, turns=store.findItems(source,"turn");
  await host.taskPlans.startReady();
  const session=await idle(first);
  const submitted=host.orchestration.submit(session,"完成","已验证",{acceptanceChecks:[{criterion:"分析",status:"verified",detail:"通过"}]});
  expect(plan.canStart(second)).toBe(false);
  host.orchestration.review(manager,submitted.id,true,"已核对");
  await host.taskPlans.startReady();
  const next=await idle(second);
  expect(plan.canStart(second)).toBe(true);
  await expect(plan.step(next,result.operation)).rejects.toThrow();
  const checks={acceptanceChecks:[{criterion:"复核",status:"verified" as const,detail:"通过"}]};
  const verified=host.orchestration.submit(next,"完成复核","已核实",checks);
  host.orchestration.review(manager,verified.id,true,"通过");
  await idle(result.managerId!);
  const originalId = store.getSession(source)!.taskId!;
  const linked = new ResponsibilitySnapshot(host).view("task", originalId).chains.find(c => c.rootId === result.managerId);
  expect(linked?.origin).toMatchObject({ kind: "task", id: originalId, sessionId: source });
  expect(linked?.nodes.map(n => n.id)).toEqual([result.managerId, first, second]);
  host.orchestration.setDeliveryMode(result.managerId!, "strict");
  const firstReport=host.orchestration.submit(manager,"分析报告","已检查",checks);
  await vi.waitFor(()=>expect(reports(store,source).filter(m=>m.includes("待你验收"))).toHaveLength(1));
  host.orchestration.reviewByUser(result.managerId!,firstReport.id,false,"请补充文件名");
  await vi.waitFor(()=>expect(reports(store,source).some(m=>m.includes("请补充文件名"))).toBe(true));
  await idle(result.managerId!);
  const secondReport=host.orchestration.submit(manager,"分析报告 report.md","已补充",checks);
  await vi.waitFor(()=>expect(reports(store,source).filter(m=>m.includes("待你验收"))).toHaveLength(2));
  host.orchestration.reviewByUser(result.managerId!,secondReport.id,true,"核对通过");
  await vi.waitFor(()=>expect(reports(store,source).at(-1)).toContain("协作已完成 · 分析报告 report.md"));
  expect(store.getSession(source)).toMatchObject({endedAt,collaborationNoticeAt:expect.any(String)});
  expect(store.findItems(source,"turn")).toEqual(turns);
  expect(git).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
},30000);

it("keeps a plain origin task in doing while its collaboration advances and moves it to review when blocked, stopped or ready for review",async()=>{
  const {host,plan,project,store,idle,request}=await setup();
  host.tasks.reviewSettleMs=20;
  const {task:origin,session}=await host.tasks.createTask({
    workspaceId:project.id,title:"建议能否采纳",firstSession:{profileId:"work-mock",text:"先评估建议"}
  });
  const originSession=session!.id;
  await idle(origin.id);
  await vi.waitFor(()=>expect(store.getTask(origin.id)?.column).toBe("review"),{timeout:4000});

  // Launching collaboration from a settled review task moves it back to doing and keeps it in doing while steps run.
  store.appendItem({id:randomUUID(),sessionId:originSession,type:"user",text:"请 @修复员 先诊断再交给 @提交员 复核",fromPerson:true,createdAt:new Date().toISOString()});
  const jobs=[{bot:"修复员",instruction:"诊断"},{bot:"提交员",instruction:"复核"}];
  await plan.propose(originSession,{jobs});
  const run=(await plan.command(originSession,{action:"status"}))!;
  const [first,second]=run.stages.map(s=>s.taskId) as [string,string];
  expect(store.getTask(origin.id)?.column).toBe("doing");
  expect(plan.hasPendingWork(origin.id)).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,80));
  expect(store.getTask(origin.id)?.column).toBe("doing");

  // Step error unblocks settlement so the origin task enters review; resuming returns it to doing.
  const manager=await idle(run.managerId!);
  await host.taskPlans.startReady();
  const firstSession=await idle(first);
  host.publish({type:"session.upserted",session:store.updateSession(firstSession,{status:"error"})});
  await vi.waitFor(()=>expect(store.getTask(origin.id)?.column).toBe("review"),{timeout:4000});
  host.publish({type:"session.upserted",session:store.updateSession(firstSession,{status:"idle"})});
  await vi.waitFor(()=>expect(store.getTask(origin.id)?.column).toBe("doing"),{timeout:4000});

  // Accepting steps keeps origin in doing until the root lead actually submits final delivery for user review.
  const checks={acceptanceChecks:[{criterion:"核对",status:"verified" as const,detail:"通过"}]};
  const s1=host.orchestration.submit(firstSession,"完成诊断","已核对",checks);
  host.orchestration.review(manager,s1.id,true,"通过");
  await host.taskPlans.startReady();
  const secondSession=await idle(second);
  const s2=host.orchestration.submit(secondSession,"完成复核","已核对",checks);
  host.orchestration.review(manager,s2.id,true,"通过");
  await idle(run.managerId!);
  await new Promise(resolve=>setTimeout(resolve,80));
  expect(store.getTask(origin.id)?.column).toBe("doing");

  host.orchestration.submit(manager,"最终交付","已全部复核",checks);
  await vi.waitFor(()=>expect(store.getTask(origin.id)?.column).toBe("review"),{timeout:4000});

  // Stopping a freshly launched collaboration also settles the origin task back to review.
  retryChat(store,originSession).send("@修复员 先检查文件，然后 @提交员 复核结果");
  const {operation:op2}=await plan.propose(originSession,{jobs:[{bot:"修复员",instruction:"检查文件"},{bot:"提交员",instruction:"复核结果"}]});
  expect(store.getTask(origin.id)?.column).toBe("doing");
  await plan.command(originSession,{action:"stop",operation:op2});
  await vi.waitFor(()=>expect(store.getTask(origin.id)?.column).toBe("review"),{timeout:4000});
},30000);
