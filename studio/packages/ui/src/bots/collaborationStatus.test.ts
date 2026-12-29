import { expect, it } from "vitest";
import type { ReleaseProgress } from "@amo-studio/protocol";
import { collaborationLinks, collaborationStatus, isCollaborationOrigin, stepState } from "./collaborationStatus.js";

function row(...statuses:string[]):ReleaseProgress {
  return {
    operation:"op",original:"task",source:"chat",authorizedAt:"",branch:"",base:"",repository:"",publications:[],
    request:{operation:"op",request:"排查后复核",members:{fix:"",git:"",publish:"",job0:"a",job1:"b"},commit:false,push:false,paths:[],notes:"",releases:[],
      jobs:[{botId:"a",instruction:"排查",write:false},{botId:"b",instruction:"复核",write:false}]},
    stages:statuses.map((status,i)=>({status,taskId:String(i),role:`job${i}` as const}))
  };
}

it("uses assigned roles rather than unrelated member slots to identify collaboration",()=>{
  const single=row("已验收");
  single.request.jobs=undefined;
  single.request.members={fix:"a",git:"b",publish:"c"};
  single.stages[0]!.role="fix";
  expect(collaborationStatus(single)).toMatchObject({shared:false,label:"任务已验收"});
  expect(collaborationStatus(row("正在执行","待启动"))).toMatchObject({shared:true});
});

it("shows the active step and keeps upstream acceptance separate from running",()=>{
  expect(collaborationStatus({...row(),queued:true})).toMatchObject({label:"本轮结束后自动派卡",tone:"queued",current:-1,canRetry:false});
  const first=collaborationStatus(row("正在执行","等待上一步验收。"));
  expect(first).toMatchObject({current:0,count:0,tone:"running",label:"正在执行",canRetry:false});
  expect(first.steps[1]).toMatchObject({tone:"waiting",label:"等待上一步验收"});
  expect(collaborationStatus(row("待主控验收","等待上一步验收。"))).toMatchObject({current:0,count:0,tone:"review"});
  expect(collaborationStatus(row("已验收","正在执行"))).toMatchObject({current:1,count:1,tone:"running"});
  expect(collaborationStatus(row("已验收","已验收"))).toMatchObject({current:-1,count:2,tone:"done",complete:true});
});

it("keeps delays, returns, errors and stopping distinct",()=>{
  for (const label of ["等待答复","等待批准","等待审阅","已提交，待交付"]) expect(stepState(label)).toEqual({tone:"review",label});
  expect(stepState("等待继续").label).toBe("本轮结束，未交付");
  for (const label of ["已退回","执行出错","运行中断","已归档"]) expect(stepState(label)).toEqual({tone:"blocked",label});
  expect(collaborationStatus(row("权限已变化。","等待上一步验收。"))).toMatchObject({label:"协作受阻",tone:"blocked",error:"权限已变化。"});
  expect(collaborationStatus({...row(),error:"请核对回执"})).toMatchObject({tone:"blocked",canRetry:true,current:-1});
  expect(collaborationStatus({...row("已验收","待启动"),stopped:true})).toMatchObject({tone:"stopped",count:1,current:-1,canRetry:false});
});

it("shows the collaboration bar only in the originating conversation and avoids self-links",()=>{
  const active:ReleaseProgress={...row("正在执行","等待上一步验收。"),original:"task-origin",source:"sess-origin",managerId:"task-lead"};
  // Bot home chat: only the exact originating session shows the bar.
  expect(isCollaborationOrigin(active,{id:"sess-origin",taskId:"task-origin"},{botId:"bot-a"})).toBe(true);
  expect(isCollaborationOrigin(active,{id:"sess-other",taskId:"task-origin"},{botId:"bot-a"})).toBe(false);
  // Non-bot original task: original session and another main session on the same original task both show it.
  expect(isCollaborationOrigin(active,{id:"sess-origin",taskId:"task-origin"},{})).toBe(true);
  expect(isCollaborationOrigin(active,{id:"sess-reopened",taskId:"task-origin"},{})).toBe(true);
  // Spawned lead and worker step cards never show the origin collaboration bar.
  expect(isCollaborationOrigin(active,{id:"sess-lead",taskId:"task-lead"},{})).toBe(false);
  expect(isCollaborationOrigin(active,{id:"sess-step",taskId:"0"},{})).toBe(false);
  // Preview payloads never render as an active collaboration bar.
  expect(isCollaborationOrigin({...active,preview:"rev"},{id:"sess-origin",taskId:"task-origin"},{})).toBe(false);

  const tasks=[{id:"task-origin",topicId:null},{id:"task-lead",topicId:"topic-1"}];
  const topics=[{id:"topic-1",archivedAt:null},{id:"topic-archived",archivedAt:"2026-12-20T00:00:00Z"}];
  expect(collaborationLinks(active,{id:"sess-origin",taskId:"task-origin"},tasks,topics)).toEqual({
    canvasTopicId:"topic-1",showManager:true,showOriginal:false
  });
  expect(collaborationLinks(active,{id:"sess-reopened",taskId:"task-origin"},tasks,topics)).toEqual({
    canvasTopicId:"topic-1",showManager:true,showOriginal:true
  });
  // When initiated directly inside an existing lead, hide the self-referential 查看主控 button.
  const inLead:ReleaseProgress={...active,original:"task-lead",source:"sess-lead",managerId:"task-lead"};
  expect(isCollaborationOrigin(inLead,{id:"sess-lead",taskId:"task-lead"},{})).toBe(true);
  expect(collaborationLinks(inLead,{id:"sess-lead",taskId:"task-lead"},tasks,topics)).toEqual({
    canvasTopicId:"topic-1",showManager:false,showOriginal:false
  });
  // Archived topic hides 打开画布.
  expect(collaborationLinks(active,{id:"sess-origin",taskId:"task-origin"},[{id:"task-lead",topicId:"topic-archived"}],topics)).toEqual({
    canvasTopicId:undefined,showManager:true,showOriginal:false
  });
});
