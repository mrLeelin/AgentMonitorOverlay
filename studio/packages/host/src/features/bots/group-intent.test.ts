import { expect, expectTypeOf, it } from "vitest";
import { answerOnly, directoryReport, dispatchChoice, projectIntent } from "./group-intent.js";
import { dispatchSource, personalRequest } from "../botdata/group-dispatch.js";

it("requires a usable id for every image before handing a group request to a worker",()=>{
  const collect=(...ids:(string|null)[])=>dispatchSource([{
    id:"request",text:"按图调整卡册",createdAt:"2027-01-01T00:00:00Z",targetIds:["chair"],replies:[],
    images:ids.map(id=>({id,path:"image.png"})),scope:{workspaceId:"game"},
    coordination:{rootId:"request",stage:"input",mode:"discuss",hostId:"chair",organized:true,rule:"direct",resolution:"dispatch"},
  }],{groupId:"room",postId:"request",workspaceId:"game",decision:{action:"assign",kind:"execute",changesAllowed:true},
    check(){},select:async()=>1}).attachments;
  expectTypeOf(collect()).toEqualTypeOf<string[]>();
  expect(collect()).toEqual([]);
  expect(collect("second","first","second")).toEqual(["second","first"]);
  for (const missing of [null,"","  "]) expect(()=>collect("first",missing,"last")).toThrow("原图不可用，请重新附图。");
});

it("accepts only the closed project action schema, with explicit write eligibility for work",()=>{
  expect(projectIntent('```json\n{"action":"directories"}\n```')).toEqual({action:"directories"});
  expect(projectIntent('{"action":"approve","changesAllowed":true}')).toEqual({action:"approve",changesAllowed:true});
  expect(projectIntent('{"action":"assign","kind":"execute","changesAllowed":false}')).toEqual({action:"assign",kind:"execute",changesAllowed:false});
  for(const changes of ["staged","unstaged","untracked","all"]) {
    const input={action:"inspect",query:{kind:"git",changes}};
    expect(projectIntent(JSON.stringify(input))).toEqual(input);
  }
  for (const payload of [
    {action:"inspect",query:{kind:"git",changes:"git add ."}}, {action:"inspect",query:{kind:"git",changes:"staged",workingFiles:["../other"]}},
    {action:"assign",kind:"commit",changesAllowed:false}, {action:"delegate",kind:"commit",changesAllowed:false,round:1},
    {action:"inspect",query:{kind:"git",workingFiles:["../outside"]}}, {action:"inspect",query:{kind:"git",workingFiles:["C:/private"]}},
    {action:"assign",changesAllowed:false}, {action:"approve"}, {action:"directories",workspaceId:"elsewhere"},
    {action:"directories",path:"../"}, {action:"discuss",command:"read"}, {action:"clarify",question:"  "},
  ]) expect(projectIntent(JSON.stringify(payload))).toBeUndefined();
});

it("preserves literal arguments but only accepts authorization traceable to the speaker and selected turn",()=>{
  const current="把「加载」改成“正在载入”，其他地方保留。";
  const original="把这次的改动留在本地 Git 里。";
  const match=(text:string,evidence:string,originalEvidence?:string)=>{
    const fields=originalEvidence ? {kind:"execute",changesAllowed:true,action:"delegate",round:1} as const : {kind:"execute",changesAllowed:true,action:"assign"} as const;
    return dispatchChoice(JSON.stringify({...fields,evidence,originalEvidence,member:1}),fields,false,text,[original,"其他人的说法"]);
  };
  expect(personalRequest(current)).toBe(current);
  expect(match(current,current)?.member).toBe(1);
  expect(match(current,"改成")).toBeDefined();
  expect(match(current,"加载")).toBeUndefined();
  expect(match(current,"“正在载入”，")).toBeUndefined();
  expect(match("他说「执行」。执行。","执行")).toBeDefined();
  expect(match("请核对\n> 执行","执行")).toBeUndefined();
  expect(match("交给团队","交给团队","其他人的说法")).toBeUndefined();
  expect(match("交给团队","交给团队",original)).toBeDefined();
});

it("only permits scoped file lookups when answering after a declined selection",()=>{
  const input={action:"inspect",query:{kind:"source",terms:["Inventory"]}};
  expect(answerOnly(JSON.stringify(input))).toEqual(input);
  for(const value of [{...input,panel:{chair:1,speakers:[2]}},{...input,query:{...input.query,trace:true}},
    {...input,query:{kind:"git"}},{...input,query:{kind:"source",terms:["../private"]}},{action:"assign",kind:"execute",changesAllowed:true}])
    expect(answerOnly(JSON.stringify(value))).toBeUndefined();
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
