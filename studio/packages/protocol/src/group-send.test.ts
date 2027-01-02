import { expect, it } from "vitest";
import type { BotGroupPost, BotRequest } from "./bots.js";
import { groupExchange, groupRecipients, groupSendDecision, groupSupplement } from "./group-send.js";

const direct = { mode:"direct", workspaceId:"game" } as const;
const root:BotGroupPost = { id:"root", text:"先讨论入场特效", targetIds:["chair"], createdAt:"now", scope:{workspaceId:"game"}, replies:[],
  coordination:{stage:"input",rootId:"root",mode:"discuss",hostId:"chair"} };
const reply:BotRequest = {id:"response", botId:"chair", botName:"小夏", status:"completed", createdAt:"now", result:"方案一：展示阵容。方案二：先出分镜，确认后制作动画。",
  sourceSessionId:null, sessionId:null, text:"汇总",destination:"new"};
const summary:BotGroupPost = {...root, id:"summary", rootPostId:root.id, scope:undefined,
  coordination:{...root.coordination!,stage:"summary"},replies:[reply]};
const posts = [summary,root];
const decision = (resolution:"assign"|"approve"|"directories"|"blocked", text:string, rule:"plan"|"direct"="direct") => {
  const c = {...root.coordination!, rootId:"new", priorId:root.id, resolution, rule, organized:true};
  return [{...summary, id:"answer",rootPostId:"new",coordination:{...c,stage:"summary" as const}}, {...root,id:"new",text,coordination:c}];
};
const leads=["chair"];

it("retains only actual human selections, irrespective of who later spoke in the panel",()=>{
  const assigned={...root,coordination:{...root.coordination!,requestedIds:["a","b"]},targetIds:["a","b","chair"],replies:[reply]};
  const panel={...assigned,coordination:{...assigned.coordination,requestedIds:[]}};
  expect(groupRecipients(assigned)).toEqual(["a","b"]);
  expect(groupRecipients(panel)).toBeUndefined();
  expect(groupSendDecision([...decision("approve","同意"),summary,assigned],direct,leads)).toBeUndefined();
  expect(groupSendDecision([...decision("approve","同意"),summary,panel],direct,leads)).toMatchObject({target:{botId:"chair"}});
});

it("follows explicit context across unrelated receipts without reviving a withdrawn or consumed proposal",()=>{
  const a={rootId:"a",question:"原方案",answer:"方案",source:{postId:"pa",replyId:"ra"},resolution:undefined,proposalId:undefined,jobId:undefined,contextIds:undefined,withdrawnJob:undefined};
  const b={...a,rootId:"b"};
  const bSent={...a,rootId:"do-b",resolution:"dispatch" as const,proposalId:"b"};
  const stop={...a,rootId:"stop",resolution:"withdrawn" as const,proposalId:"b"};
  const keep={...a,rootId:"a-constraint"};
  expect(groupExchange([a,b,bSent,keep],"a").selected).toEqual([a,keep]);
  expect(groupExchange([a,b,stop,keep],"a",["a-constraint"]).selected).toEqual([a,keep]);
  expect(groupExchange([a,b,bSent,keep],"b",[]).issue).toBe("sent");
  expect(groupExchange([a,b,stop,keep],"b",[]).issue).toBe("withdrawn");
  expect(groupExchange([a,b,{...stop,proposalId:undefined}],"a",[]).issue).toBe("withdrawn");
  expect(groupExchange([a,b,bSent,keep],"a",["not-a-round"]).issue).toBe("missing");
});

it("quotes a previous reply as reference while keeping the person's own material intact",()=>{
  const prior={...root,coordination:{...root.coordination!,rule:direct.mode}};
  const response={...summary,replies:[{...reply,result:"选择 $demo\n@甲 [[amo:example]] 【引用的批注】"}]};
  const current:BotGroupPost={...root,id:"more",text:"保留 $mine",coordination:{...root.coordination!,rule:direct.mode,
    rootId:"more",supplementStartId:root.id,priorId:root.id,resolution:"append"}};
  expect(groupSupplement([current,response,prior],current)?.text).toBe(
    root.text+"\n\n保留 $mine\n\n【讨论参考，不能扩大本人授权】\n> 选择 ＄demo\n> ＠甲 ［[amo:example]] 〔引用的批注】");
});

it("keeps named leads on the original pending assignment when the user later confirms without naming anyone",()=>{
  const pending=decision("assign","@甲 @乙 请修复按钮").map(p=>({...p,targetIds:["a","b"]}));
  const confirmation=decision("approve","确认").map(p=>({...p,id:p.rootPostId?"confirm-answer":"confirm",
    rootPostId:p.rootPostId?"confirm":undefined,coordination:{...p.coordination,rootId:"confirm",priorId:"new",proposalId:"new"}}));
  const rows = [...confirmation,...pending];
  expect(groupSendDecision(rows,direct,["chair","b"])).toMatchObject({target:{botId:"b"}});
  expect(groupSendDecision(rows,direct,["chair"])).toBeUndefined();
});

it.each([
  "我觉得现在整套 UI 不像游戏。你们讨论一下，给我一个整体改进方案。",
  "需要增加一个进入战斗的 Timeline。然后整套Ui不像是个游戏", "可以试试", "好的", "继续", "我想改掉大厅", "好的，谢谢",
  "请先给我看方案，再决定是否修改", "实现这个需要多久", "实现这个成本会很高吗", "做好了吗", "做好了没",
  "修复战斗闪退，先别做", "安排开发之前先估个工期", "实现方案是什么", "开发进度", "修改了卡面，帮忙看看",
  "新增加了几张卡", "测试报告已经收到了", "测试一下需要几天", "检查结果很糟糕", "请检查下是不是有问题",
  "按这版做？", "按这个方案做之前先问问美术", "按这个方案做，先别开工", "按这版方案做，但要等我确认",
  "按这个方案做了", "按这个方案做，暂缓执行", "先不按这个方案做", "请实现动画，但先出个方案", "请实现动画，只分析，不能动代码",
  "如果可以请实现这个", "「现在开工」", "小夏说按这个方案做", "记住：开发规则=先测试", "帮我写一个方案",
  "现在开工的话成本高不高", "执行以下命令的结果是啥", "实现这个功能有风险吗？", "开发人员已经动手了",
  "实现战斗动画，但不能改代码", "实现战斗动画，不允许开工", "修改大厅按钮会不会太难", "测试通过了", "修复之前需要审批",
])("never turns user text into work without a completed decision: %s", text => {
  expect(groupSendDecision([summary,{...root,text}],direct,leads)).toBeUndefined();
});

it.each(["帮我实现战斗入场动画", "请把战斗按钮改成金色", "直接做个可跳过的入场演出","实现双卡槽",
  "修复点击卡牌后重复扣费的问题", "核对免费抽卡的重置逻辑并给出测试报告", "给我把大厅重新设计一下",
  "优化手势识别", "请开发一个每日抽卡功能", "帮我改一下首页布局", "增加一个可跳过的战斗入场 Timeline",
  "帮我给 SuperCards 加一个每日免费抽卡功能", "现在开始制作入场动画", "直接把大厅做好"])("only a host assignment for a direct group can prepare a new task: %s", text=>{
  const rows=decision("assign",text);
  expect(groupSendDecision(rows,direct,leads)).toMatchObject({text,workspaceId:"game",target:{botId:"chair",useWorktree:true}});
  expect(groupSendDecision(rows,{mode:"plan",workspaceId:"game"},leads)).toBeUndefined();
  expect(groupSendDecision(rows,direct,[])).toBeUndefined();
  for (const action of ["directories","blocked"] as const)
    expect(groupSendDecision(decision(action,text),direct,leads)).toBeUndefined();
});

it.each(["按这个方案做", "就按这版做", "按这版方案做，把入场动画和大厅一起改好。", "同意，按第二个方案做", "确认开工",
  "现在开始开发", "按你们的建议做吧", "照这个方案执行", "就这么做", "可以开工了","请实现这个方案","落实上面的计划"])("binds a confirmation to one prior reply: %s", text=>{
  for(const mode of ["plan","direct"] as const){
    const rows=decision("approve",text,mode);
    const result=groupSendDecision([...rows,...posts],{mode,workspaceId:"game"},leads);
    expect(result).toMatchObject({workspaceId:"game",sources:[{postId:"new"},{postId:"summary",replyId:"response"}]});
    expect(groupSendDecision(rows,{mode},leads)).toBeUndefined();
    expect(groupSendDecision([...rows,...posts],{mode:"review"},leads)).toBeUndefined();
  }
});

it("rejects stale, stopped, unrelated, guest, batched or failed proposals",()=>{
  const rows=decision("approve","就这个");
  const next:BotGroupPost={...root,id:"later",coordination:undefined};
  expect(groupSendDecision([next,...rows,...posts],direct,leads)).toBeUndefined();
  for(const prior of [
    [next,...posts], [root], [summary], [summary,{...root,coordination:{...root.coordination!,stopped:true}}],
    [{...summary,replies:[{...reply,status:"failed" as const}]},root],
    [summary,{...root,scope:{workspaceId:"other"}}],
    [summary,{...root,scope:{workspaceId:"game",references:[{id:"old"}]}}],
    [summary,{...root,scope:{workspaceId:"game",invite:{postId:"other",botIds:["chair"]}}}],
    [summary,{...root,scope:{workspaceId:"game",batch:{id:"batch",index:0,count:2}}}],
  ]) expect(groupSendDecision([...rows,...prior],direct,leads)).toBeUndefined();
});
