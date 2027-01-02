import { expect, test } from "@playwright/test";
import { items, workflow } from "../support/bot-lead-local.js";
import { albumAssignment, albumGoal, albumPreview, startChatDelivery } from "../support/chat-delivery.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const room of ["group","personal"] as const) test(room+" discussion leaves a delivery alone, agreement continues the same job without an extra click",async()=>{
  const group=room==="group";
  const feedback="首页五张卡挤在一行，卡面看不清了。";
  const proposal="保留大卡面，每行改成三张，剩下的向下滚动。要我试一版吗？";
  const agree="行，就照你说的来。",request="每行显示三张卡，保留大卡面并支持滚动。";
  const show="我看看现在的版本",reply="这里是第 1 版。";
  let sawProposal=false,sawReview=false;
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const json=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.startsWith("{")) {
      const message=JSON.parse(text);
      if (message.单聊意图 || message.意图判断) {
        const input=message.本人??message.议题;
        if (input===albumGoal) return json(albumAssignment(group));
        if (input===feedback) return json({action:"chat"});
        if (input===agree) {
          const index=message.上下文?.findIndex((r:{本人:string;回复:string})=>r.本人===feedback && r.回复===proposal)??-1;
          sawProposal=index>=0;
          if (sawProposal) return json({action:"append",job:1,round:index+1,changesAllowed:true,request});
        }
        if (input===show) {
          const job=message.近期交办?.[0];
          sawReview=job?.交付版本===1 && job.待验收===true && job.有图===true;
          return json({action:"progress",job:1,reply});
        }
        return json({action:"clarify",question:"我没有找到对应的修改建议。"});
      }
      if (message.收尾核对) return json({action:"wait"});
    }
    return {kind:"text",text:text.includes(feedback) && !text.includes(request) ? proposal : "已核对卡册首页。"};
  }});
  const {page,app}=studio;
  try {
    const {cards,home,idle,progress,send,session,submit,taskId}=await startChatDelivery(studio,group);
    await studio.api("PATCH","/api/tasks/"+taskId+"/workflow/delivery-mode",{mode:"strict"});
    const png=await albumPreview(studio);
    const first=await submit("首页五张卡片。","## 卡册首页\n\n![第一版首页]("+png+")");
    await expect(page.getByTestId("delivery-chat-card")).toHaveAttribute("data-result-id",first.id,{timeout:15000});
    const requests=async()=>(await items(studio,session.id)).filter(i=>i.type==="user").map(i=>i.text);
    const untouched=async()=>{
      expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
      expect((await workflow(studio,taskId)).results.map(r=>[r.id,r.state])).toEqual([[first.id,"submitted"]]);
      expect(await requests()).toHaveLength(1);
    };
    const manualReviews:string[]=[];
    page.on("request",r=>{if (r.method()==="POST" && new URL(r.url()).pathname.endsWith("/workflow/user-review")) manualReviews.push(r.url());});
    const draft=page.getByTestId("chat-return");
    await send(show);
    const answer=progress(show);
    await expect(answer).toContainText(reply,{timeout:15000});
    expect(sawReview).toBe(true);
    const record=answer.getByTestId("progress-delivery");
    await expect(record).toHaveAttribute("data-result-id",first.id);
    await expect(record).toContainText("上次交付 · 第 1 版");
    await record.scrollIntoViewIfNeeded();
    await expect(record.getByRole("img",{name:"第一版首页"})).toHaveAttribute("src",png);
    await expect(draft).toHaveCount(0);
    await untouched();
    await send(feedback);
    await expect(page.getByText(proposal,{exact:true}).first()).toBeVisible({timeout:15000});
    if (!group) await idle(home.id);
    await untouched();
    await send(agree);
    const revision=progress(agree);
    const receipt=group?"按你的要求继续修改第 1 版":"已收到第 1 版的修改要求";
    await expect(revision).toContainText(receipt,{timeout:20000});
    expect(sawProposal).toBe(true);
    await expect(page.getByTestId("root-delivery-quick-confirm")).toHaveCount(0);
    expect(manualReviews).toEqual([]);
    const original=(await workflow(studio,taskId)).results[0]!;
    expect(original).toMatchObject({id:first.id,state:"returned",chatRevision:true});
    expect(original.userReview).toBeUndefined();
    expect(original.reviewedBy).toBeUndefined();
    for(const part of [feedback,agree,request]) expect(original.review).toContain(part);
    await expect.poll(async()=>(await requests()).length,{timeout:20000}).toBe(2);
    await expect.poll(async()=>(await items(studio,session.id)).filter(i=>i.type==="turn" && i.state==="completed").length,{timeout:20000}).toBe(2);
    await idle();
    await expect(draft).toHaveCount(0);
    await expect(record).toContainText("已提出修改");
    await expect(record.getByTestId("md-image")).toHaveCount(0);
    await expect(page.getByText("等你验收",{exact:true})).toHaveCount(0,{timeout:10000});
    await expect(page.getByText("1 项待验收",{exact:true})).toHaveCount(0,{timeout:10000});
    await screenshot(app,"studio","tmp-chat-review-revision-"+room,page);
    expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
    const delivered=await requests();
    expect(delivered).toHaveLength(2);
    for(const part of [feedback,agree,request]) expect(delivered[1]).toContain(part);
    const command=(await items(studio,session.id)).filter(i=>i.type==="user").at(-1);
    expect(command).toMatchObject({communication:{kind:"revision",deliveryReturn:{by:"chat",version:1}}});
    expect((await workflow(studio,taskId)).results.map(r=>r.state)).toEqual(["returned"]);
    const second=await submit("新版每行三张卡。","## 卡册首页第二版");
    await expect(page.getByTestId("delivery-chat-card")).toHaveAttribute("data-result-id",second.id,{timeout:15000});
    await expect(revision).toContainText(receipt);
    await expect(revision).not.toContainText("等你验收");
    await expect(revision.getByTestId("chat-return")).toHaveCount(0);
    expect(manualReviews).toEqual([]);
    expect((await requests()).length).toBe(2);
    expect((await workflow(studio,taskId)).results.map(r=>r.state)).toEqual(["returned","submitted"]);
    if (group) {
      await studio.api("POST","/api/tasks/"+taskId+"/archive");
      await expect(answer).toContainText("暂时看不到这项工作的进展");
      await expect(answer).not.toContainText(reply);
      await expect(record).toHaveCount(0);
    }
  } finally {await studio.close();}
});
