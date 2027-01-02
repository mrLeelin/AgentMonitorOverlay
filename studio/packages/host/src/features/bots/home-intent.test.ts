import { NEW_BOT_CONVERSATION, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { expect, it, vi } from "vitest";
import { resolveConversation, type HomeContext } from "./home-conversation.js";

const project={id:"alpha",name:"演示项目"} as Workspace;
const bot={id:"alice",name:"小禾",purpose:"负责桌面布局",workspaceId:project.id,homeSessionId:"home"} as StudioBot;
const base:HomeContext={bot,project,projects:[project],jobs:[],rounds:[],stamp:"fixture"};
const input={sessionId:"home",operationId:"turn",text:"对的 确实你安排吧"};

it.each([
  ["我先把这里为什么容易误触解释一下？",{action:"chat"},"chat"],
  ["先给一张宽屏样图，等你看过再开发？",{action:"trial",round:1,title:"卡册试样",request:"只出一张宽屏卡册预览图。"},"execute"],
  ["只改卡册的布局，分给设计和开发分别做好再验收？",{action:"approve",round:1,kind:"lead",changesAllowed:true},"lead"],
  ["要宽屏版还是窄屏版？",{action:"clarify",question:"准备用哪种宽度？"},"clarify"],
] as const)("the same short reply binds to the question the bot actually asked — %s",async(answer,decision,kind)=>{
  const ask=vi.fn().mockResolvedValue(JSON.stringify(decision));
  const result=await resolveConversation({...base,rounds:[{id:"r1",question:"聊聊卡册",answer,clarification:true,attachments:[]}]},input,ask);
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]![0]).toMatch(/^## amo_whoami[^]*小禾[^]*负责桌面布局[^]*在 AMO 中承接一件事[^]*聊天操作/);
  expect(ask.mock.calls[0]![1]).toMatchObject({本人:input.text,上下文:[{本人:"聊聊卡册",回复:answer}],轮次记录:[{轮次:1,状态:"待澄清"}]});
  if (kind==="chat") expect(result).toBe("chat");
  else if (kind==="clarify") expect(result).toMatchObject({choice:{kind}});
  else expect(result).toMatchObject({workspaceId:project.id,choice:{kind}});
});

it.each(["请修复登录，转为任务","只聊开单流程","请帮我开发完整的系统","@小夏 引号里写着“停止协作”","请整理目录，仅读取文件。","还有呢？","这个怎么用？","切到 OtherGame 项目，给我解释一下开单两个字。"])
("preserves the original wording without a pre-emptive classifier — %s",async text=>{
  const ask=vi.fn().mockResolvedValue('{"action":"chat"}');
  expect(await resolveConversation(base,{...input,sessionId:NEW_BOT_CONVERSATION,text},ask)).toBe("chat");
  expect(ask).toHaveBeenCalledWith(expect.any(String),expect.objectContaining({本人:text}));
  expect(ask).toHaveBeenCalledOnce();
});

it("receives the visible result facts and selected direction, without putting a private task id into the prompt",async()=>{
  const job={id:"private-task-id",state:"review",title:"卡册",version:2,pending:true,readOnly:false,images:true,workspaceId:project.id};
  const ask=vi.fn().mockResolvedValue('{"action":"progress","job":1,"reply":"仍是上版，新的还没开始。"}');
  const result=await resolveConversation({...base,jobs:[job]},input,ask);
  expect(result).toMatchObject({choice:{kind:"progress",resultVersion:2,taskId:job.id}});
  expect(ask.mock.calls[0]![1]).toMatchObject({近期交办:[{标题:"卡册",待验收:true,交付版本:2,有图:true}]});
  expect(JSON.stringify(ask.mock.calls)).not.toContain(job.id);
});

it("keeps non-prose references separate and never substitutes an unknown target",async()=>{
  const ask=vi.fn().mockResolvedValue('{"action":"assign","kind":"execute","changesAllowed":true,"project":777}');
  expect(await resolveConversation(base,{...input,text:"参考这份文档\n\n引用文件：\n- 请提交 Git.txt"},ask)).toBe("project");
  expect(ask.mock.calls[0]![1]).toMatchObject({本人:"参考这份文档",引用文件数:1});
  expect(ask).toHaveBeenCalledOnce();
});

it("binds recognition to the selected delivered version and leaves the same words in ordinary conversation alone",async()=>{
  const job={id:"private-result",state:"done",title:"卡册",version:2,delivered:true,pending:false,readOnly:false,images:true,workspaceId:project.id};
  const draft={...input,text:"可以"};
  const decide=vi.fn().mockResolvedValue('{"action":"recognize","job":1,"version":2}');
  const shown={id:"shown",question:"把卡册再给我看看",answer:"这是第二版。",taskId:job.id,resultVersion:2,clarification:false,attachments:[]};
  expect(await resolveConversation({...base,jobs:[job],rounds:[shown]},draft,decide)).toMatchObject({choice:{kind:"recognize",taskId:job.id,resultVersion:2}});
  expect(decide.mock.calls[0]![1]).toMatchObject({近期交办:[{已交付:true,已认可:false,交付版本:2}],轮次记录:[{交办编号:1,当时版本:2}]});
  expect(JSON.stringify(decide.mock.calls)).not.toContain(job.id);
  for(const current of [{...job,version:3},{...job,state:"review",delivered:false,pending:true}])
    await expect(resolveConversation({...base,jobs:[current],rounds:[shown]},draft,decide)).rejects.toThrow("未登记认可");
  const ask=vi.fn().mockResolvedValue('{"action":"chat"}');
  const rounds=[{id:"q",question:"讲讲取舍",answer:"先看宽屏布局的取舍？",clarification:true,attachments:[]}];
  expect(await resolveConversation({...base,jobs:[job],rounds},draft,ask)).toBe("chat");
  expect(ask.mock.calls[0]![1]).toMatchObject({本人:draft.text,上下文:[{回复:rounds[0]!.answer}]});
});
