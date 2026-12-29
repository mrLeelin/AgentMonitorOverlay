import { expect, it } from "vitest";
import type { BotGroupPost, BotRequest } from "./bots.js";
import { groupProjectNames, groupSendDecision, groupWorkIntent } from "./group-send.js";

const projects = [{id:"game", name:"SuperCards"}, {id:"other", name:"EmberBattle"}];
const members = [{id:"chair",name:"小夏"},{id:"artist",name:"小绘"}];
const direct = { mode:"direct", workspaceId:"game" } as const;
const root:BotGroupPost = { id:"root", text:"先讨论入场特效", targetIds:["chair"], createdAt:"now", scope:{workspaceId:"game"}, replies:[],
  coordination:{stage:"input",rootId:"root",mode:"discuss",hostId:"chair"} };
const reply:BotRequest = {id:"response", botId:"chair", botName:"小夏", status:"completed", createdAt:"now", result:"方案一：展示阵容。方案二：先出分镜，确认后制作动画。",
  sourceSessionId:null, sessionId:null, text:"汇总",destination:"new"};
const summary:BotGroupPost = {...root, id:"summary", rootPostId:root.id, scope:undefined,
  coordination:{...root.coordination!,stage:"summary"},replies:[reply]};
const posts = [summary,root];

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
])("keeps a conversation in discussion: %s", text => {
  expect(groupWorkIntent(text)).toBe("discuss");
});

it.each(["帮我实现战斗入场动画", "请把战斗按钮改成金色", "直接做个可跳过的入场演出","实现双卡槽",
  "修复点击卡牌后重复扣费的问题", "核对免费抽卡的重置逻辑并给出测试报告", "给我把大厅重新设计一下",
  "优化手势识别", "请开发一个每日抽卡功能", "帮我改一下首页布局", "增加一个可跳过的战斗入场 Timeline",
  "帮我给 SuperCards 加一个每日免费抽卡功能", "现在开始制作入场动画", "直接把大厅做好"])("recognizes an explicit assignment: %s", text=>{
  expect(groupWorkIntent(text)).toBe("assign");
  expect(groupSendDecision(text,direct,projects,members,[])).toMatchObject({action:"work",workspaceId:"game"});
  for(const mode of ["plan","review"] as const)
    expect(groupSendDecision(text,{mode,workspaceId:"game"},projects,members,posts).action).toBe("discuss");
});

it.each(["按这个方案做", "就按这版做", "按这版方案做，把入场动画和大厅一起改好。", "同意，按第二个方案做", "确认开工",
  "现在开始开发", "按你们的建议做吧", "照这个方案执行", "就这么做", "可以开工了","请实现这个方案","落实上面的计划"])("binds a confirmation to one prior reply: %s", text=>{
  expect(groupWorkIntent(text)).toBe("approve");
  for(const mode of ["plan","direct"] as const){
    const result=groupSendDecision(text,{mode,workspaceId:"other"},projects,members,posts);
    expect(result).toMatchObject({action:"work",workspaceId:"game",source:{postId:"summary",replyId:"response"}});
    expect(groupSendDecision(text,{mode,workspaceId:"game"},projects,members,[]).action).toBe("clarify");
  }
  expect(groupSendDecision(text,{mode:"review",workspaceId:"game"},projects,members,posts).action).toBe("discuss");
});

it("does not fall back to an older topic across new work, cancelled replies, a guest, batches or another project",()=>{
  const send=(rows:BotGroupPost[])=>groupSendDecision("按这个方案做",direct,projects,members,rows);
  const next:BotGroupPost={...root,id:"new",coordination:undefined};
  expect(send([{...next,acknowledgement:true},...posts]).action).toBe("work");
  for(const rows of [
    [next,...posts], [root], [summary], [summary,{...root,coordination:{...root.coordination!,stopped:true}}],
    [{...summary,replies:[{...reply,status:"failed" as const}]},root],
    [summary,{...root,scope:{workspaceId:"game",invite:{postId:"other",botIds:["chair"]}}}],
    [summary,{...root,scope:{workspaceId:"game",batch:{id:"batch",index:0,count:2}}}],
  ]) expect(send(rows).action).toBe("clarify");
  expect(groupSendDecision("EmberBattle：按这个方案做",direct,projects,members,posts).action).toBe("clarify");
  expect(groupSendDecision("按第三个方案做",direct,projects,members,posts).action).toBe("clarify");
  expect(send([{...summary,replies:[{...reply,result:"吃了"}]},{...root,text:"小码，吃了吗"}]).action).toBe("clarify");
});

it("resolves the project and a named lead locally and never borrows a similar project name",()=>{
  const send=(s:string)=>groupSendDecision(s,direct,projects,members,posts);
  expect(send("EmberBattle：@小绘 请把按钮改成红色")).toMatchObject({action:"work",workspaceId:"other",nominee:"artist"});
  expect(send("小绘，修改卡牌边框")).toMatchObject({action:"work",workspaceId:"game",nominee:"artist"});
  expect(send("通用讨论：如何评价 EmberBattle 的界面")).toEqual({action:"discuss"});
  expect(send("帮我修改 SuperCards 和 EmberBattle 的按钮").action).toBe("clarify");
  expect(send("帮我修改 SuperCards-Old 项目的按钮").action).toBe("clarify");
  expect(send("修改 SuperCards-Old 的弹窗").action).toBe("clarify");
  expect(send("帮我修改 新游戏 项目的按钮").action).toBe("clarify");
  expect(send("实现一个像 EmberBattle 一样的卡牌动画").action).toBe("clarify");
  expect(send("EmberBattle：实现一个奇幻风格的卡牌动画")).toMatchObject({action:"work",workspaceId:"other"});
  expect(groupProjectNames("SuperCards2：帮我修改按钮",[...projects,{id:"second",name:"supercards2"}]).map(p=>p.id)).toEqual(["second"]);
  expect(groupSendDecision("修复大厅动画",{mode:"direct"},projects,members,[]).action).toBe("clarify");
});
