import { expect, it } from "vitest";
import { directoryReport, projectIntent } from "./group-intent.js";

it("accepts only the closed project action schema, with explicit write eligibility for work",()=>{
  expect(projectIntent('```json\n{"action":"directories"}\n```')).toEqual({action:"directories"});
  expect(projectIntent('{"action":"approve","changesAllowed":true}')).toEqual({action:"approve",changesAllowed:true});
  for (const payload of [
    {action:"assign",changesAllowed:false}, {action:"approve"}, {action:"directories",workspaceId:"elsewhere"},
    {action:"directories",path:"../"}, {action:"discuss",command:"read"}, {action:"clarify",question:"  "},
  ]) expect(projectIntent(JSON.stringify(payload))).toBeUndefined();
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
