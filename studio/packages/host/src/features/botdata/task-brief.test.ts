import type { Task, TaskAcceptanceCheck, TaskOrigin } from "@amo-studio/protocol";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { captureOrigin, enforceRequired, freezeBrief, repairChecks, type RepairContract } from "./task-brief.js";

let store:Store;
beforeEach(()=>{store=new Store(":memory:");});
afterEach(()=>store.close());

function chat(name="本地项目") {
  const workspaceId=store.addWorkspace({name,path:"E:/Test/"+name}).id;
  const task=store.createTask({title:"主聊天",workspaceId});
  const session=store.createSession({title:"主聊天",kind:"main",taskId:task.id,workspaceId,topicId:null,parentId:null,
    profileId:"mock",runtime:"codex",status:"idle",writer:"workbench",runtimeRef:name});
  const row=(id:string)=>({id,sessionId:session.id,createdAt:new Date().toISOString()});
  const ask=(id:string,text:string)=>store.appendItem({...row(id),type:"user",fromPerson:true,text});
  const answer=(id:string,markdown:string,streaming=false)=>store.appendItem({...row(id),type:"agent",markdown,streaming});
  const tool=(id:string)=>store.appendItem({...row(id),type:"tool",kind:"mcp",name:"read",summary:"只读检查",status:"completed"});
  const capture=(goal:string,anchor?:string,includePreviousAnswer=false)=>captureOrigin(store,session.id,workspaceId,goal,anchor,{includePreviousAnswer});
  return {task,session,workspaceId,ask,answer,tool,capture,row};
}

it("projects the selected exchange only, independent of wording or the presence of an error",()=>{
  const {ask,answer,tool,capture}=chat();
  ask("old","之前的问题");
  tool("old-tool");
  answer("old-answer","失败原因见原记录");
  ask("question","你建议采用哪种排版？");
  tool("proof");
  answer("suggestion","建议保留三栏。\nAuthorization: Bearer sensitive");
  const goal="可以，就按这个办。";
  expect(capture(goal,undefined,true)).toMatchObject({itemId:"suggestion",evidenceIds:["proof"]});
  ask("selected",goal);
  answer("later","后来的不相关回复");
  expect(capture(goal,"selected")).toMatchObject({itemId:"selected",summary:"",evidenceIds:[]});
  expect(capture(goal,"selected",true)).toMatchObject({itemId:"suggestion",summary:"建议保留三栏。\n（敏感行已隐藏）",evidenceIds:["proof"]});
  expect(capture("嗯","suggestion")).toMatchObject({itemId:"suggestion",evidenceIds:["proof"]});
  expect(capture("修复失败，继续重试","selected")).toMatchObject({itemId:"selected",summary:"",evidenceIds:[]});
});

it("does not reach across sessions, unrelated questions or unfinished replies for a replacement answer",()=>{
  const {session,ask,answer,capture,row}=chat();
  const other=chat("另一个项目");
  other.ask("foreign","其他会话的目标");
  answer("previous","tar.exe 解压中文路径失败");
  expect(capture("请继续修复")).toMatchObject({summary:"",evidenceIds:[]});
  expect(capture("请继续修复","missing",true)).toMatchObject({summary:"",evidenceIds:[]});
  expect(capture("请继续修复","foreign",true)).toMatchObject({summary:"",evidenceIds:[]});
  expect(captureOrigin(store,session.id,other.workspaceId,"请继续修复","previous")).toBeUndefined();
  ask("intervening","换个话题");
  ask("follow","继续");
  expect(capture("继续","follow",true)).toMatchObject({itemId:"follow",summary:""});
  answer("partial","草稿",true);
  expect(capture("好",undefined,true)?.summary).toBe("");
  store.appendItem({...row("comment"),type:"agent",markdown:"正在检查",phase:"commentary",streaming:false});
  expect(capture("好",undefined,true)?.summary).toBe("");
});

it("uses only the explicit repair contract, freezes its evidence and keeps existing cards intact",()=>{
  const {task,session,workspaceId}=chat();
  const source:TaskOrigin={sessionId:session.id,taskId:task.id,workspaceId,evidenceIds:[],goal:"修复解压错误",summary:"tar.exe Invalid empty pathname\n密码：sensitive"};
  expect(repairChecks(undefined,source)).toEqual([]);
  expect(()=>repairChecks("修复" as RepairContract,source)).toThrow("不支持");
  const generic=repairChecks("repair",source);
  expect(generic).toHaveLength(4);
  expect(generic[0]).toContain("Invalid empty pathname");
  expect(generic[0]).not.toContain("sensitive");
  expect(generic.at(-1)).toBe("提供原故障的回归验证结果");
  const archive=repairChecks("archive-repair");
  expect(archive.at(-1)).toContain("中文路径");
  freezeBrief(store,task,source,generic);
  freezeBrief(store,task,undefined,archive);
  const frozen=store.getTask(task.id)!;
  expect(frozen.requiredChecks?.map(r=>r.criterion)).toEqual(generic);
  expect(captureOrigin(store,session.id,workspaceId,"交接")).toEqual(source);
  expect(()=>enforceRequired(frozen,[],true)).toThrow("不能漏项");
});

it("recognizes only exact historical runtime criteria when old cards have no runtime flags",()=>{
  const verify=(criterion:string,runtime?:boolean)=>{
    const task={requiredChecks:[{id:"frozen",criterion,runtime}]} as Task;
    const check:TaskAcceptanceCheck={requiredId:"frozen",criterion,status:"unverified",deferTo:"shared-unity",detail:"待共享验证"};
    enforceRequired(task,[check],true,true);
  };
  for (const contract of ["repair","archive-repair"] as const) {
    const checks=repairChecks(contract);
    for (const condition of checks.slice(2)) expect(()=>verify(condition)).not.toThrow();
    expect(()=>verify(checks[0]!)).toThrow("尚未验证");
    expect(()=>verify(checks[3]!+"，另有静态项")).toThrow("尚未验证");
    expect(()=>verify(checks[3]!,false)).toThrow("尚未验证");
  }
});
