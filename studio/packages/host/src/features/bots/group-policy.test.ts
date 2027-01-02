import { groupTool } from "./chat-tools.test-support.js";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { GroupWorkDraft, ModelProfile } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { GroupWork } from "../botleads/group-work.js";
import { readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { botsRoutes } from "./routes.js";
import { groupProjects, scopedProject } from "./group-policy.js";

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.restoreAllMocks(); for(const dispose of cleanup.splice(0)) await dispose();});
function setup(){
  const root=mkdtempSync(join(tmpdir(),"amo-group-policy-"));
  const profiles:ModelProfile[]=[{id:"local",runtime:"codex",model:"mock",label:"测试渠道",provider:null}];
  const store=new Store(join(root,"studio.db"));
  const servers=new FakeServers(profiles);
  const runtime=new CodexRuntime({store,servers,profiles});
  const host=new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  cleanup.push(async()=>{host.bots.stopCoordinations();await host.stopWorkflows();await servers.close();store.close();await removeTempDir(root);});
  const project=(name:string)=>{const path=join(root,name);mkdirSync(path);return host.projects.addWorkspace({name,path});};
  const a=project("SuperCards"),b=project("EmberBattle");
  const bot=(name:string)=>host.bots.save({name,profileId:"local",memory:"私有偏好",purpose:"设计",workspaceId:a.id,enabled:true});
  const x=bot("小策"),y=bot("小测"),z=bot("专家");
  const group=host.bots.saveGroup({name:"项目团队",memberIds:[x.id,y.id],ownerId:x.id,policy:{mode:"plan",workspaceId:a.id}});
  const other=host.bots.saveGroup({name:"外部团队",memberIds:[z.id],ownerId:z.id});
  const post=(id:string,text:string,targets=[x.id])=>host.bots.post(group.id,{id,text,targetIds:targets});
  const draft=(postId:string):GroupWorkDraft=>({operationId:"op-"+postId,workspaceId:a.id,sources:[{postId}],text:"免费抽卡",target:{action:"lead",botId:x.id,title:"免费抽卡",useWorktree:false}});
  return {host,runtime,store,a,b,x,y,z,group,other,post,draft};
}

it("lists real projects and preserves access settings independently of retired library routes",()=>{
  const {host,store,a,b,x}=setup();
  setWorkspaceAllowedBots(store,a.id,[x.id]);
  const routes=botsRoutes(host);
  expect(routes.some(r=>r.method==="GET" && r.path==="/api/bot-groups/projects/list")).toBe(true);
  expect(routes.filter(r=>/bot-library|library-impact/.test(r.path))).toHaveLength(0);
  const projects=groupProjects(host);
  expect(projects.map(p=>p.id).sort()).toEqual([a.id,b.id].sort());
  expect(projects.find(p=>p.id===a.id)).toMatchObject({name:a.name,allowedBotIds:[x.id]});
  expect(projects.some(p=>"autoRecord" in p)).toBe(false);
});

it("checks project access for every speaker again and restricts guests to the shared summary",()=>{
  const {host,store,a,x,y}=setup();
  const scope={workspaceId:a.id};
  expect(scopedProject(host,scope,[x,y])).toContain(a.name);
  setWorkspaceAllowedBots(store,a.id,[x.id]);
  expect(()=>scopedProject(host,scope,[x,y])).toThrow("无权访问");
  const guest={...scope,invite:{postId:"old",botIds:[x.id]}};
  expect(scopedProject(host,guest,[x])).toContain("仅就本次分享的摘要");
  expect(()=>scopedProject(host,guest,[y])).toThrow("无权访问");
});

it("limits the chair's roster to this project's permitted members and native skill names",async()=>{
  const {host,runtime,store,a,x,y,z,group}=setup();
  host.bots.patchGroup(group.id,{memberIds:[x.id,y.id,z.id]});
  setWorkspaceAllowedBots(store,a.id,[x.id,y.id]);
  host.bots.save({...y,skills:[{id:"private-skill-path",name:"跨天验收",label:"原生技能",source:"project"}]},y.id);
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({invite:[1]})).mockResolvedValueOnce("检查跨天").mockResolvedValueOnce("汇总");
  await host.bots.post(group.id,{id:"auto",organize:"discuss",targetIds:[],text:"跨天验收怎么做？"});
  await vi.waitFor(()=>expect(host.bots.posts(group.id)[0]?.replies[0]?.result).toBe("汇总"));
  expect(model).toHaveBeenCalledTimes(3);
  expect(JSON.parse(model.mock.calls[0]![0].text).候选成员).toEqual([expect.objectContaining({姓名:y.name,技能:["跨天验收"]})]);
  expect(model.mock.calls.map(([args])=>args.text).join("")).not.toContain("private-skill-path");
  expect(new GroupWork(host,group.id).board(false).cards).toHaveLength(0);
});

it("never recreates retired entries from old recording settings, even after deleting a group",async()=>{
  const {host,a,runtime,post,group,store}=setup();
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValue("只是意见");
  store.db.prepare("INSERT INTO studio_library_recording VALUES(?)").run(a.id);
  store.db.prepare("INSERT INTO studio_library(id,workspace_id,kind,title,title_key,state,version,revision,updated_at,summary,source) VALUES('old',?,'knowledge','免费抽卡','免费抽卡','active',1,1,'old','旧资料正文','本人')").run(a.id);
  store.db.prepare("INSERT INTO studio_library_terms VALUES('抽卡','old',8)").run();
  for(const mode of ["review","plan","direct"]){
    host.bots.patchGroup(group.id,{policy:{mode,workspaceId:a.id}});
    await post(mode,"记住：免费抽卡=每日一次");
    await vi.waitFor(()=>expect(host.bots.posts(group.id)[0]?.replies[0]?.result).toBe("只是意见"));
    expect(new GroupWork(host,group.id).board(false).cards).toHaveLength(0);
  }
  expect(model).toHaveBeenCalledTimes(6);
  expect(model.mock.calls[0]![0].text).not.toContain("私有偏好");
  expect(model.mock.calls.map(([args])=>args.text).join("")).not.toContain("旧资料正文");
  expect(host.bots.workSource(group.id,"review").scope).toEqual({workspaceId:a.id});
  await host.bots.removeGroup(group.id);
  expect(store.db.prepare("SELECT id,revision,summary FROM studio_library").all()).toEqual([{id:"old",revision:1,summary:"旧资料正文"}]);
});

it.each([true, false])("direct team mentions share just the new discussion and never enroll guests (project=%s)", async project => {
  const { host, group, other, a, runtime, z, x, y } = setup();
  if (!project) host.bots.patchGroup(group.id, { policy: null });
  await host.bots.post(group.id, { id: "history", text: "群聊历史仅限本组", targetIds: [] });
  const reply = vi.spyOn(runtime, "replyOnly").mockResolvedValue("仅本轮回答");
  const invite = { direct: true, teams: [{ id: other.id, name: other.name, botIds: [z.id] }], botIds: [z.id, y.id] };
  const input = { id: "current", text: "@团队·外部团队 @小测 检查布局", targetIds: invite.botIds,
    scope: { workspaceId: project ? a.id : undefined, invite }, coordination: { mode: "discuss", hostId: y.id } };
  await host.bots.post(group.id, input);
  await vi.waitFor(() => expect(host.bots.posts(group.id).some(p => p.rootPostId === input.id && p.coordination?.stage === "summary" && p.replies[0]?.status === "completed")).toBe(true));
  const calls = reply.mock.calls.map(([call]) => call.text);
  expect(new Set(calls.map(text => JSON.parse(text).成员))).toEqual(new Set([z.name,y.name]));
  for (const text of calls) {
    expect(text).toContain(input.text);
    expect(text).not.toMatch(/群聊历史仅限本组|私有偏好|近期经历|上轮原话|意图判断|可用团队/);
  }
  await host.bots.post(group.id, input);
  expect(reply).toHaveBeenCalledTimes(calls.length);
  expect(host.bots.group(group.id).memberIds).toEqual([x.id,y.id]);
  expect(host.bots.group(other.id).memberIds).toEqual([z.id]);
  expect(host.bots.posts(other.id)).toEqual([]);
  expect(host.bots.posts(group.id).flatMap(p => p.replies).every(r => r.sessionId === null)).toBe(true);
});

it("one outside bot answers once without inviting the host team or retaining access", async () => {
  const { host, group, runtime, z } = setup();
  host.bots.patchGroup(group.id, { policy: null });
  const reply = vi.spyOn(runtime, "replyOnly").mockResolvedValue("已核对");
  await host.bots.post(group.id, { id: "single", text: "@专家 请检查", targetIds: [z.id],
    scope: { invite: { direct: true, botIds: [z.id], teams: [] } } });
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies[0]?.result).toBe("已核对"));
  expect(reply).toHaveBeenCalledTimes(1);
  expect(JSON.parse(reply.mock.calls[0]![0].text).成员).toBe(z.name);
  expect(host.bots.posts(group.id)[0]?.replies[0]?.sessionId).toBeNull();
});

it("rejects a changed roster, blocked project or invalid direct invitation before dispatch", async () => {
  const { host, store, group, other, a, runtime, x, y, z } = setup();
  const reply = vi.spyOn(runtime, "replyOnly");
  const invite = { direct: true, teams: [{ id: other.id, name: other.name, botIds: [z.id] }], botIds: [z.id] };
  const payload = { id: "invite", text: "@团队·外部团队 看下", targetIds: [z.id], scope: { workspaceId: a.id, invite } };
  for (const invalid of [{ targetIds: [x.id] }, { organize: "discuss" }, { coordination: { mode: "relay", hostId: z.id } }])
    await expect(host.bots.post(group.id, { ...payload, ...invalid })).rejects.toThrow();
  setWorkspaceAllowedBots(store, a.id, [x.id]);
  await expect(host.bots.post(group.id, payload)).rejects.toThrow("无权");
  setWorkspaceAllowedBots(store, a.id, [x.id,z.id]);
  host.bots.patchGroup(other.id, { memberIds: [z.id,y.id] });
  await expect(host.bots.post(group.id, payload)).rejects.toThrow("成员已变化");
  expect(reply).not.toHaveBeenCalled();
  expect(host.bots.posts(group.id)).toEqual([]);
});

it("sends only the checked guest summary and rejects an in-flight answer after revocation",async()=>{
  const {host,group,other,a,runtime,post,z}=setup();
  await post("root","原群史的隐私",[]);
  let done!:(s:string)=>void;
  const model=vi.spyOn(runtime,"replyOnly").mockImplementation(()=>new Promise(resolve=>{done=resolve;}));
  const invite={id:"invited",text:"免费抽卡",targetIds:[z.id],scope:{workspaceId:a.id,invite:{postId:"root",botIds:[z.id],groupId:other.id}}};
  await host.bots.post(group.id,invite);
  expect(model).toHaveBeenCalledTimes(1);
  expect(model.mock.calls[0]![0].text).not.toMatch(/隐私|私有偏好/);
  host.bots.revokeGuest(group.id,invite.id);
  expect(model.mock.calls[0]![0].signal.aborted).toBe(true);
  done("迟来的意见");
  await Promise.resolve();
  expect(host.bots.workSource(group.id,invite.id).scope?.revoked).toBe(true);
  expect(host.bots.posts(group.id).some(p=>p.replies.some(r=>r.result==="迟来的意见"))).toBe(false);
  await host.bots.post(group.id,invite);
  expect(model).toHaveBeenCalledTimes(1);
});
it("blocks stale approvals, foreign projects, old chat forwarding and unapproved writes in review mode",async()=>{
  const {host,a,b,post,draft,group,y}=setup();
  await post("one","免费抽卡",[]);
  const d=draft("one");
  const work=()=>new GroupWork(host,group.id);
  const preview=work().preview({...d});
  expect(()=>work().preview({...d,workspaceId:b.id})).toThrow("其他项目");
  expect(()=>work().preview({...d,direct:true})).toThrow("直接交办");
  host.bots.patchGroup(group.id,{ownerId:y.id});
  await expect(work().submit({...d,revision:preview.revision})).rejects.toThrow(/预览/);
  const updated=work().preview({...d});
  host.bots.patchGroup(group.id,{policy:{mode:"review",workspaceId:a.id}});
  await expect(work().submit({...d,revision:updated.revision})).rejects.toThrow("本群只分析");
  expect(work().preview({...d,once:true}).revision).toBeTruthy();
  await expect(host.bots.post(group.id,{id:"external",text:"转发",targetIds:[]},()=>{throw Error("不应读取");})).rejects.toThrow("独立文本");
  expect(work().board(false).cards).toHaveLength(0);
});

it("checks member permissions instead of using the initial setting for new sessions, and persists no rejected direct post",async()=>{
  const {host,store,group,x,a,post,draft}=setup();
  host.bots.patchGroup(group.id,{policy:{mode:"direct",workspaceId:a.id}});
  const work=()=>new GroupWork(host,group.id);
  const direct={...draft("atomic"),direct:true,operationId:"atomic",target:{action:"lead" as const,botId:x.id,title:"免费抽卡",useWorktree:true}};
  await expect(work().submit({...direct,revision:"old"})).rejects.toThrow(/预览/);
  expect(host.bots.posts(group.id)).toEqual([]);
  await post("source","免费抽卡",[]);
  const d=draft("source");
  expect(host.bots.save({...x,executionMode:"full"},x.id).executionMode).toBe("full");
  saveExecutionPolicy(store,{expected:readExecutionPolicy(store),value:{ownerBased:true,defaultMode:"read-only",projects:[]}});
  expect(work().board(true).projects.find(w=>w.id===a.id)?.access?.[x.id]).toBe("full");
  const preview=work().preview({...d});
  expect(preview.revision).toBeTruthy();
  const original=readExecutionPolicy(store);
  const changed=saveExecutionPolicy(store,{expected:original,value:{...original,defaultMode:"full"}});
  saveExecutionPolicy(store,{expected:changed,value:original});
  await expect(work().submit({...d,revision:preview.revision})).rejects.toThrow(/预览/);
  const renewed=work().preview({...d});
  expect(host.bots.save({...x,executionMode:"read-only"},x.id).executionMode).toBe("read-only");
  expect(()=>work().preview({...d})).toThrow(/只读/);
  await expect(work().submit({...d,revision:renewed.revision})).rejects.toThrow(/只读/);
  expect(work().board(false).cards).toEqual([]);
});

it("requires a fresh discussion before adopting or sharing any proposal relying on retired references",async()=>{
  const {a,host,store,post,group,runtime,draft,z,other}=setup();
  vi.spyOn(runtime,"replyOnly").mockResolvedValue("核对结论");
  await post("source","测试免费抽卡");
  await vi.waitFor(()=>expect(host.bots.posts(group.id)[0]?.coordination?.stage).toBe("summary"));
  const summary=host.bots.posts(group.id)[0]!;
  const d={...draft("source"),sources:[{postId:summary.id,replyId:summary.replies[0]!.id}],text:"测试免费抽卡"};
  const preview=new GroupWork(host,group.id).preview({...d});
  store.db.prepare("UPDATE studio_bot_group_posts SET data=json_set(data,'$.scope.references',json(?)) WHERE id='source'").run(JSON.stringify([{id:"retired"}]));
  expect(()=>new GroupWork(host,group.id).preview({...d})).toThrow("旧资料已失效");
  await expect(new GroupWork(host,group.id).submit({...d,revision:preview.revision})).rejects.toThrow("旧资料已失效");
  await expect(host.bots.post(group.id,{id:"guest",text:"分享",targetIds:[z.id],scope:{workspaceId:a.id,invite:{postId:"source",botIds:[z.id],groupId:other.id}}})).rejects.toThrow("旧资料已失效");
  expect(new GroupWork(host,group.id).board(false).cards).toHaveLength(0);
});

it("does not offer the retired reader to an active bot task",async()=>{
  const {host,a,store,x}=setup();
  const {taskId}=await host.bots.work.start(x.id,{operationId:"passage",workspaceId:a.id,title:"跨天检查",text:"请核对抽卡边界"});
  await vi.waitFor(()=>{
    const taskSession=store.listSessions({taskId})[0];
    expect(taskSession && store.findItems(taskSession.id,"user").some(row=>row.type==="user" && row.text.includes("抽卡边界"))).toBe(true);
  }, { timeout: 3000 });
  const session=store.listSessions({taskId})[0]!;
  const latest=store.findItems(session.id,"user",{},{newest:true,limit:1})[0];
  expect(latest).toMatchObject({type:"user",text:expect.stringContaining("抽卡边界")});
  expect(amoToolsFor(host,{sessionId:session.id} as Parameters<typeof amoToolsFor>[1]).some(t=>t.name==="bot_library_read")).toBe(false);
});

it("preserves old settings until explicitly enabled and retires outstanding mentions across re-opening",async()=>{
  const {host,store,x,y}=setup();
  const group=host.bots.saveGroup({name:"旧群",memberIds:[x.id,y.id]});
  const post=await host.bots.post(group.id,{id:"legacy-post",text:"继续讨论",targetIds:[x.id]});
  expect(post.scope).toBeUndefined();
  await vi.waitFor(()=>{
    const reply=host.bots.workSource(group.id,post.id).replies[0];
    expect(reply?.status,reply?.result).toBe("completed");
  }, { timeout: 3000 });
  const r=post.replies[0]!;
  store.db.prepare(`UPDATE studio_bot_requests SET data=json_set(json_remove(data,'$.mentionsDispatched'),'$.peerMentions',json('true')) WHERE id=?`).run(r.id);
  host.bots.patchGroup(group.id,{policy:{mode:"review"}});
  host.bots.patchGroup(group.id,{policy:null});
  const q=store.db.prepare("SELECT json_extract(data,'$.mentionsDispatched') done FROM studio_bot_requests WHERE id=?").get(r.id);
  expect(q?.done).toBe(1);
  expect(store.db.prepare("SELECT json_extract(data,'$.closedForDispatch') done FROM studio_bot_group_posts WHERE id=?").get(post.id)?.done).toBe(1);
  const next=await host.bots.post(group.id,{id:"after-switch",text:"新消息",targetIds:[]});
  expect(next).toMatchObject({text:"新消息",dispatchComplete:true});
  expect(next.scope).toBeUndefined();
});
