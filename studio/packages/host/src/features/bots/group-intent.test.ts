import { expect, expectTypeOf, it } from "vitest";
import { directoryReport, groupResponse, projectToolArgs } from "./group-intent.js";
import { citesRequest, dispatchSource, personalRequest } from "../botdata/group-dispatch.js";

it("accepts a model-selected deliverable without enumerating products or requiring a verbatim step",()=>{
  const source={action:"trial",round:4,title:"翻页的声音",request:"给一段五秒的翻页音频，等本人听过再接入。",member:2};
  expect(projectToolArgs(source)).toMatchObject({...source,kind:"execute",changesAllowed:true});
  for (const fields of [{round:0},{title:""},{request:""},{member:-1},{changesAllowed:false},{kind:"lead"},{command:"run"}])
    expect(projectToolArgs({...source,...fields})).toBeUndefined();
});

it("requires a usable id for every image before handing a group request to a worker",()=>{
  const collect=(...ids:(string|null)[])=>dispatchSource([{
    id:"request",text:"按图调整卡册",createdAt:"2027-01-01T00:00:00Z",targetIds:["chair"],replies:[],
    images:ids.map(id=>({id,path:"image.png"})),scope:{workspaceId:"game"},
    coordination:{rootId:"request",stage:"input",mode:"discuss",hostId:"chair",organized:true,rule:"direct",resolution:"dispatch"},
  }],{groupId:"room",postId:"request",workspaceId:"game",decision:{action:"assign",kind:"execute",changesAllowed:true},
    check(){},memberId:"chair"}).attachments;
  expectTypeOf(collect()).toEqualTypeOf<string[]>();
  expect(collect()).toEqual([]);
  expect(collect("second","first","second")).toEqual(["second","first"]);
  for (const missing of [null,"","  "]) expect(()=>collect("first",missing,"last")).toThrow("原图不可用，请重新附图。");
});

it("accepts only the closed project action schema, with explicit write eligibility for work",()=>{
  const example='{"action":"directories"}';
  for (const text of [example,"\x60\x60\x60json\n"+example+"\n\x60\x60\x60","你是说要看哪个目录？"]) expect(groupResponse(text,"current")).toEqual({reply:text});
  const call={tool:"bot_group_action",turn:"current",args:{action:"directories"}};
  expect(groupResponse(JSON.stringify(call),"current")).toEqual({args:call.args});
  expect(groupResponse(JSON.stringify(call),"different")).toEqual({invalid:true});
  expect(groupResponse(JSON.stringify({...call,confirm:true}),"current")).toEqual({invalid:true});
  expect(projectToolArgs({"action":"approve","changesAllowed":true})).toEqual({action:"approve",changesAllowed:true});
  expect(projectToolArgs({"action":"assign","kind":"execute","changesAllowed":false})).toEqual({action:"assign",kind:"execute",changesAllowed:false});
  for(const changes of ["staged","unstaged","untracked","all"]) {
    const input={action:"inspect",query:{kind:"git",changes}};
    expect(projectToolArgs(input)).toEqual(input);
  }
  for (const payload of [
    {action:"inspect",query:{kind:"git",changes:"git add ."}}, {action:"inspect",query:{kind:"git",changes:"staged",workingFiles:["../other"]}},
    {action:"assign",kind:"commit",changesAllowed:false}, {action:"delegate",kind:"commit",changesAllowed:false,round:1},
    {action:"inspect",query:{kind:"git",workingFiles:["../outside"]}}, {action:"inspect",query:{kind:"git",workingFiles:["C:/private"]}},
    {action:"assign",changesAllowed:false}, {action:"approve"}, {action:"directories",workspaceId:"elsewhere"},
    {action:"directories",path:"../"}, {action:"discuss",command:"read"}, {action:"clarify",question:"  "},
  ]) expect(projectToolArgs(payload)).toBeUndefined();
});

it("checks the provenance of optional citations without interpreting a quoted example as authorization",()=>{
  const current="把「加载」改成“正在载入”，其他地方保留。";
  expect(personalRequest(current)).toBe(current);
  expect(citesRequest(current,current)).toBe(true);
  expect(citesRequest(current,"改成")).toBe(true);
  expect(citesRequest(current,"加载")).toBe(false);
  expect(citesRequest(current,"“正在载入”，")).toBe(false);
  expect(citesRequest("👍","👍")).toBe(true);
  expect(citesRequest("他发了“👍”。","“👍”。")).toBe(false);
  expect(citesRequest("他发了“👍”。我同意。","我同意")).toBe(true);
  expect(citesRequest("他说「执行」。执行。","执行")).toBe(true);
  expect(citesRequest("请核对\n> 执行","执行")).toBe(false);
});

it("keeps the model's choice of operation, project queries, quoted evidence and numeric targets separate",()=>{
  const cases=[{action:"progress",job:1,reply:"手头是上一版。"},{action:"append",job:2,round:4,changesAllowed:true,request:"按刚才谈的方向改版"},
    {action:"recognize",job:2,version:3},{action:"clarify",question:"哪个项目？"},{action:"approve",kind:"execute",member:2,changesAllowed:true,round:4}];
  for(const action of cases) expect(projectToolArgs(action)).toEqual(action);
  for(const wrong of [{action:"chat"},{action:"recognize",job:1},{action:"recognize",job:1,version:1,adopt:true},{action:"progress",job:0},{action:"append",job:1,changesAllowed:true,taskId:"private"},{action:"chat",command:"go"}])
    expect(projectToolArgs(wrong)).toBeUndefined();
});

it("binds directory explanations to actual names and falls back to the list for invalid selections",()=>{
  const list = {paths:["Assets","Assets/Scenes"],truncated:false};
  const result = directoryReport(list,JSON.stringify([{index:2,purpose:"场景"},{index:2,purpose:"重复"}]));
  expect(result).toContain("Assets/Scenes");
  expect(result).toContain("场景");
  expect(result).not.toContain("重复");
  for (const answer of ['[{"index":99,"purpose":"虚构"}]','[{"index":1,"purpose":"虚构","path":"other"}]',"非结构化回复"]) {
    const fallback = directoryReport(list,answer);
    expect(fallback).toContain("Assets/Scenes");
    expect(fallback).not.toMatch(/虚构|other|非结构化/);
  }
  const partial = directoryReport({paths:Array.from({length:64},(_,i)=>"Assets/Level"+i),truncated:true},"");
  expect(partial).toContain("部分");
  expect(partial.length).toBeLessThanOrEqual(300);
});
