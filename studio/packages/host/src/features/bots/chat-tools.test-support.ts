import type { BotHomeWorkDraft } from "@amo-studio/protocol";
import { botChatSkill,botChatWhoami } from "../../core/bot-chat-skill.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { homeToolFacts,selectHomeTool,type HomeContext,type HomeChoice } from "./home-conversation.js";
import { chatWindow } from "./chat-window.js";
import { withRecall } from "./chat-recall.js";
import type { BotWork } from "./work.js";

// Fixtures for replaying recorded turns and old receipts in lower-level scope / dispatch tests.
// Only tests supply simulated recipient replies here. Desktop delivery uses the registered MCP tools.
export async function simulateRecipient(context:HomeContext,draft:BotHomeWorkDraft,
  ask:(prompt:string,input:object)=>Promise<string>,check:()=>void=()=>{},signal?:AbortSignal,data=homeToolFacts(context,draft)) {
  const instructions=[botChatWhoami(context.bot,{入口:"测试私聊",项目:context.project?.name}),botChatSkill(),botChatSkill("actions")].join("\n\n");
  const response=await withRecall(data.records,extra=>ask(instructions,{...data.facts,...extra}),jsonAnswer);
  const args=jsonAnswer(response.answer) as {action?:string;reply?:string;project?:number;question?:string}|null;
  if (args?.action==="chat" || args?.action==="clarify") {
    if (args.action==="chat" && !args.reply) return "chat" as const;
    const workspaceId=args.project?context.projects[args.project-1]?.id:response.workspaceId??draft.workspaceId;
    const choice:HomeChoice=args.action==="chat"?{kind:"answer",reply:args.reply!}:{kind:"clarify",question:args.question!};
    return {workspaceId,choice};
  }
  return selectHomeTool(context,draft,args,check,signal,response.supplement,response.workspaceId);
}

export function simulateTool(work:BotWork,id:string,draft:Record<string,unknown>) {
  const input=draft as unknown as BotHomeWorkDraft;
  const host=work["cb"].workflow;
  return work["prepareChatTool"](id,draft,({context,check,signal})=>{
    const bot=context.bot,session=work["store"].getSession(input.sessionId)!;
    const main=bot.homeSessionId===input.sessionId;
    const ask=(instructions:string,message:object)=>{
      check();
      return host.runtime.replyOnly!({cwd:host.commonWorkspace().path,profileId:main?bot.profileId:session.profileId,signal,
        options:main?{model:bot.model??undefined,effort:bot.effort??undefined}:{model:session.options.model,effort:session.options.effort},
        instructions,text:chatWindow(message)});
    };
    return simulateRecipient(context,input,ask,check,signal,work["chatData"](context,input,session.runtime,check));
  });
}

export function groupCall(input:{text:string},args:unknown) {
  const room=JSON.parse(input.text);
  const 群内工具=room.群内工具??room.组织工具;
  if (!群内工具) throw Error("This recipient was not offered the requested group tool");
  if (typeof args==="string") {
    try {args=JSON.parse(args);} catch {args={};}
  }
  return JSON.stringify({...群内工具,args});
}

export function groupTool(args:unknown) {
  return async (input:{text:string})=>groupCall(input,args);
}
