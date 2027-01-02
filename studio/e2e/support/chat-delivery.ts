import { expect } from "@playwright/test";
import type { BotGroup, BotWorkBoard, GroupWorkBoard, Session, StudioBot, TaskResult } from "@amo-studio/protocol";
import { firstSession, items, project, snapshot } from "./bot-lead-local.js";
import type { Studio } from "./studio.js";

export const albumGoal="帮我完成卡册首页并提交预览。";
export const albumAssignment=(group:boolean)=>({action:"assign",kind:"execute",changesAllowed:true,title:"卡册首页",...(group?{member:1}:{}),evidence:albumGoal});

export const albumPreview=(studio:Studio)=>studio.page.evaluate(()=>{
  const canvas=document.createElement("canvas");canvas.width=480;canvas.height=200;
  const c=canvas.getContext("2d")!;
  c.fillStyle="#142734";c.fillRect(0,0,480,200);
  c.fillStyle="#ffe3a7";c.font="bold 19px sans-serif";c.fillText("我的卡册   ·   首页预览",22,36);
  for(let i=0;i<5;i++){
    const x=22+89*i;
    c.fillStyle=i%2?"#376973":"#5d4676";c.fillRect(x,52,78,124);
    c.fillStyle="#ffe3a7";c.beginPath();c.arc(x+39,98,18,0,Math.PI*2);c.fill();
    c.fillText(String(i+1).padStart(2,"0"),x+28,153);
  }
  return canvas.toDataURL("image/png");
});

/** Use the real send path and one mock employee, so the other chat is also a test of delivery visibility. */
export async function startChatDelivery(studio:Studio,group:boolean) {
  const {api,page}=studio;
  const ws=await project(studio,"AlbumResult");
  const bot=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"制作界面",executionMode:"standard",profileId:"codex-mock",memory:"",enabled:true,workspaceId:ws.id});
  const team=await api<BotGroup>("POST","/api/bot-groups",{name:"卡册团队",ownerId:bot.id,memberIds:[bot.id],policy:{mode:"direct",workspaceId:ws.id}});
  const botPath="/api/bots/"+bot.id,groupPath="/api/bot-groups/"+team.id;
  const home=await api<Session>("POST",botPath+"/home",{});
  const open=async(inGroup:boolean)=>{
    await page.getByTestId(inGroup?"bot-groups-nav":"bots-nav").getByRole("button",{name:inGroup?team.name:bot.name,exact:true}).click();
    await expect(page.getByRole("textbox",{name:inGroup?"团队消息":"输入消息",exact:true})).toBeEditable();
  };
  const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
  const sent=new Map<string,string>();
  const send=async(text:string)=>{
    await input.fill(text);await input.press("Enter");
    if (group) return;
    await expect.poll(async()=>{
      const row=(await items(studio,home.id)).findLast(i=>i.type==="user" && i.text===text);
      if (!row || row.id===sent.get(text)) return false;
      sent.set(text,row.id);
      return true;
    }).toBe(true);
  };
  const cards=async()=>(await api<GroupWorkBoard|BotWorkBoard>("GET",(group?groupPath:botPath)+"/work")).cards;
  await open(group);
  await send(albumGoal);
  if (!group) await page.getByRole("button",{name:"创建并开始"}).click();
  await expect.poll(async()=>(await cards()).length,{timeout:20000}).toBe(1);
  const taskId=(await cards())[0]!.taskId;
  const session=await firstSession(studio,taskId);
  const idle=async(id=session.id)=>expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===id)?.status,{timeout:20000}).toBe("idle");
  await expect.poll(async()=>(await items(studio,session.id)).some(i=>i.type==="turn" && i.state==="completed"),{timeout:20000}).toBe(true);
  await idle();
  const progress=(text:string)=>group?page.getByTestId("bot-group-post").filter({hasText:text}):page.locator('[data-testid="bot-conversation-reply"][data-source-item="'+sent.get(text)+'"]');
  const submit=(summary:string,deliveryBody:string)=>api<TaskResult>("POST","/api/tasks/"+taskId+"/workflow/submit",{
    sessionId:session.id,summary,deliveryBody,verification:"已检查首页内容。",acceptanceChecks:[{criterion:"卡册内容",status:"verified",detail:summary}],
  });
  return {cards,groupPath,home,idle,open,progress,send,session,submit,taskId,ws};
}
