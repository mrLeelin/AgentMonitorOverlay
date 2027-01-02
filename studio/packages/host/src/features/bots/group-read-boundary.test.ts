import { groupTool } from "./chat-tools.test-support.js";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { projectDirectories } from "./group-directories.js";
import { directoryReport } from "./group-intent.js";

let temp:string, path:string;
const cleanup: (()=>Promise<void>)[] = [];
beforeEach(()=>{
  temp = mkdtempSync(join(realpathSync(tmpdir()),"amo-read-"));
  path = join(temp,"研发项目");
  mkdirSync(path);
});
afterEach(async()=>{
  for (const close of cleanup.splice(0)) await close();
  await removeTempDir(temp);
});

it("honours root-only inspection without exposing children and can separately enumerate two levels",async()=>{
  for (const dir of ["Assets/界面/按钮","Assets/Library/缓存","Library/导入","node_modules/依赖",".git/objects","说明书"]) {
    mkdirSync(join(path,dir),{recursive:true});
  }
  const before = readdirSync(path,{recursive:true});
  const signal = new AbortController().signal;
  expect((await projectDirectories(path,signal,1)).paths).toEqual(["Assets","说明书"]);
  expect((await projectDirectories(path,signal,2)).paths).toEqual(["Assets","说明书","Assets/界面"]);
  expect(readdirSync(path,{recursive:true})).toEqual(before);
});

it("reports a partial list when the directory budget is exhausted",async()=>{
  for (let i=0;i<75;i++) mkdirSync(join(path,"素材"+i));
  const list = await projectDirectories(path,new AbortController().signal);
  expect(list.truncated).toBe(true);
  const answer = directoryReport(list,"[]");
  expect(answer).toContain("部分");
  expect(answer).toContain("素材");
  expect(answer.length).toBeLessThanOrEqual(300);
});

it("falls back to short real directories if the model selected only an oversized path",async()=>{
  const child = "绘".repeat(128);
  const parent = "项目".repeat(62);
  mkdirSync(join(path,"Assets"));
  mkdirSync(join(path,parent,child),{recursive:true});
  const list = await projectDirectories(path,new AbortController().signal,2);
  const index = list.paths.indexOf(parent+"/"+child)+1;
  expect(index).toBeGreaterThan(0);
  const answer = directoryReport(list,JSON.stringify([{index,purpose:"图层素材"}]));
  expect(answer).toContain("Assets");
  expect(answer).toContain("部分");
  expect(answer.length).toBeLessThanOrEqual(300);
});

function fixture(){
  const profiles:ModelProfile[]=[{id:"mock",label:"Mock",runtime:"codex",provider:null,model:null}];
  const store = new Store(join(temp,"studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({store,servers,profiles});
  const host = new HostService(store,runtime,profiles,{commonDir:join(temp,"common")});
  cleanup.push(async()=>{host.bots.stopCoordinations();host.duty.stop();await servers.close();store.close();});
  const project = host.projects.addWorkspace({name:"测试",path});
  const owner = host.bots.save({name:"主持人",profileId:"mock",enabled:true,workspaceId:project.id,purpose:"测试",memory:"",executionMode:"read-only"});
  const group = host.bots.saveGroup({name:"测试团队",memberIds:[owner.id],ownerId:owner.id,policy:{mode:"review",workspaceId:project.id}});
  const send = (text:string)=>host.bots.post(group.id,{id:"check",text,organize:"discuss",targetIds:[],scope:{workspaceId:project.id},natural:{mode:"review",topicId:null}});
  const posts = ()=>host.bots.posts(group.id);
  const result = ()=>posts().find(p=>p.rootPostId==="check")?.replies[0]?.result;
  return {host,store,project,group,model:vi.spyOn(runtime,"replyOnly"),send,posts,result};
}

it.each(['{"action":"directories","depth":1}','{"action":"directories"}'])("keeps child names outside the explanation model for root-only requests with %s",async decision=>{
  mkdirSync(join(path,"Assets","下级不在范围内"),{recursive:true});
  const {model,send,result}=fixture();
  model.mockImplementationOnce(groupTool(decision)).mockResolvedValueOnce("[]");
  await send("只看根目录的直系子目录，不要继续往下读。");
  await vi.waitFor(()=>expect(result()).toBeTruthy());
  expect(result()).toContain("Assets");
  expect(result()).toContain("仅顶层");
  expect(result()).not.toContain("下级不在范围内");
  for (const [input] of model.mock.calls) expect(input.text).not.toContain("下级不在范围内");
});

it("reports an empty visible scope without asking a model to invent a directory",async()=>{
  mkdirSync(join(path,"Library","自动生成"),{recursive:true});
  const {model,send,result}=fixture();
  model.mockImplementationOnce(groupTool({"action":"directories"}));
  await send("目录结构怎么样？");
  await vi.waitFor(()=>expect(result()).toContain("没有可列出的"));
  expect(model).toHaveBeenCalledTimes(1);
});

it.each(["stop","revoke"])("does not display directory names or send them for annotation after %s while the message is being answered",async action=>{
  mkdirSync(join(path,"尚未读取"));
  const {model,host,store,project,group,send,posts}=fixture();
  let resolve!:(output:string)=>void;
  const waiting = new Promise<string>(done=>{resolve=done;});
  model.mockImplementationOnce(()=>waiting);
  await send("查看主要目录。");
  await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(1));
  if (action==="stop") host.bots.stopCoordination(group.id,"check");
  else setWorkspaceAllowedBots(store,project.id,["other"]);
  resolve('{"action":"directories"}');
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(model).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(posts())).not.toContain("尚未读取");
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toEqual([]);
});
