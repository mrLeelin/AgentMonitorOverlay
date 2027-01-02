import type { StudioBot, Workspace } from "@amo-studio/protocol";
import { expect, it, vi } from "vitest";
import type { HomeContext } from "./home-conversation.js";
import { simulateRecipient } from "./chat-tools.test-support.js";

const bot={id:"b",name:"小禾",purpose:"统一测试"} as StudioBot;
const project={id:"demo",name:"样例"} as Workspace;
const context:HomeContext={bot,project,projects:[project],jobs:[],rounds:[],stamp:"stable"};
const draft={sessionId:"chat",operationId:"op",text:"这次照我们商量的来。"};

it.each(["lead","execute"] as const)("accepts the model's chosen %s role and checkout for the same request",async kind=>{
  for (const changesAllowed of [true,false]) for (const useWorktree of [true,false]) {
    const decision={action:"assign",title:"检查发布版本",kind,changesAllowed,useWorktree};
    const ask=vi.fn().mockResolvedValue(JSON.stringify(decision));
    expect(await simulateRecipient(context,draft,ask)).toMatchObject({choice:{kind,changesAllowed,useWorktree,title:decision.title}});
    expect(ask).toHaveBeenCalledOnce();
  }
});

it.each(["not-json",'{"action":"assign","changesAllowed":true}','{"action":"assign","kind":"commit","changesAllowed":false}',
  '{"action":"assign","kind":"execute","changesAllowed":true,"member":2}','{"action":"assign","kind":"execute","changesAllowed":true,"workspaceId":"elsewhere"}'])
("never falls back to a keyword-based task on an invalid choice %s",async response=>{
  const ask=vi.fn().mockResolvedValue(response);
  expect(await simulateRecipient(context,{...draft,text:"请带队修复订单，转为任务"},ask)).toBeUndefined();
  expect(ask).toHaveBeenCalledOnce();
});

it("rejects unseen, obsolete and cross-project references before transferring material",async()=>{
  const ask=vi.fn().mockResolvedValue('{"action":"delegate","round":1,"kind":"execute","changesAllowed":true}');
  await expect(simulateRecipient(context,draft,ask)).rejects.toThrow("核对完整对话");
  const rounds=[{id:"x",workspaceId:"other",question:"另一份需求",answer:"仅供参考",clarification:true,attachments:["photo"]}];
  await expect(simulateRecipient({...context,rounds},draft,ask)).rejects.toThrow("核对完整对话");
  await expect(simulateRecipient(context,draft,async()=>'{"action":"append","job":1,"changesAllowed":true}')).rejects.toThrow("当前聊天");
});
