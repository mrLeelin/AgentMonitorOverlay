import { expect, test, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { items, resultIn, snapshot, workflow } from "../support/bot-lead-local.js";
import { albumAssignment, albumGoal, startChatDelivery } from "../support/chat-delivery.js";
import { launchStudio, screenshot } from "../support/studio.js";

// The isolated Electron window stays hidden. Change focus only in this document and use the real viewport observer.
const foreground=(page:Page,active:boolean)=>page.evaluate(active=>{
  Object.defineProperties(document,{
    visibilityState:{configurable:true,value:active?"visible":"hidden"},
    hidden:{configurable:true,value:!active},
    hasFocus:{configurable:true,value:()=>active},
  });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event(active?"focus":"blur"));
},active);

for (const room of ["group","personal"] as const) test(room+" delivery finishes without a signature and the same short answer can recognize a version or request an edit",async()=>{
  const group=room==="group",show="让我看看交付的第一版。",answer="可以";
  const discuss="如果再加个卡牌总数，放哪里合适？",proposal="我可以把总数放在标题右侧，其他地方不动。要加上吗？";
  const change="在卡册标题右侧显示卡牌总数，其他地方不动。";
  const decisions:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const json=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.startsWith("{")) {
      const m=JSON.parse(text);
      if (m.单聊意图 || m.意图判断) {
        const input=m.本人??m.议题,job=m.近期交办?.[0];
        if (input===albumGoal) return json(albumAssignment(group));
        if (job?.已交付 && !job.待验收 && job.交付版本===1) {
          if (input===show) return json({action:"progress",job:1});
          if (input===discuss) return json({action:"chat",reply:proposal});
          if (input===answer && job.已认可===false) {
            decisions.push("recognize");
            return json({action:"recognize",job:1,version:1});
          }
          const round=m.上下文?.findIndex((r:{本人:string;回复:string})=>r.本人===discuss && r.回复===proposal)??-1;
          if (input===answer && job.已认可 && round>=0) {
            decisions.push("append");
            return json({action:"append",job:1,round:round+1,changesAllowed:true,request:change});
          }
        }
        return json({action:"clarify",question:"当前交付或对应的讨论不可见。"});
      }
      if (m.收尾核对) return json({action:"wait"});
    }
    return {kind:"text",text:"已核对卡册首页。"};
  }});
  const {page,app}=studio;
  try {
    const {cards,idle,open,progress,send,session,submit,taskId,ws}=await startChatDelivery(studio,group);
    if (!session.cwd || session.cwd===ws.path) throw new Error("Expected an isolated album checkout");
    const original=()=>readFileSync(join(ws.path,"sample.txt"),"utf8");
    const requests=async()=>(await items(studio,session.id)).filter(i=>i.type==="user");
    const column=async()=>(await snapshot(studio)).tasks.find(t=>t.id===taskId)?.column;
    const inbox=page.getByTestId("delivery-inbox-trigger"),card=page.getByTestId("delivery-chat-card");
    const reviewCalls:string[]=[];
    const replies:{path:string;body:unknown}[]=[];
    page.on("request",r=>{
      if (r.method()!=="POST") return;
      const path=new URL(r.url()).pathname;
      if (path.endsWith("/workflow/user-review")) reviewCalls.push(path);
      if (path.endsWith("/home-work/dispatch") && r.postDataJSON().text===answer) replies.push({path,body:r.postDataJSON()});
    });
    const nav=page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?"卡册团队":"小禾",exact:true});
    const indicator=group?nav.getByRole("img",{name:"未读"}):nav.getByText("有新交付",{exact:true});
    // Clear the original discussion reply before testing unread delivery separately.
    await foreground(page,true);
    await nav.click();
    await expect(indicator).toHaveCount(0);
    await foreground(page,false);
    writeFileSync(join(session.cwd,"sample.txt"),"album");
    const first=await submit("卡册首页已完成。","## 卡册首页第一版");
    const filed=await resultIn(studio,taskId,"delivered",15000);
    expect(filed).toMatchObject({id:first.id,botDelivery:{status:"pending"}});
    expect(await column()).toBe("done");
    await expect(card).toHaveAttribute("data-result-id",first.id);
    await expect(card).toContainText("已交付");
    await expect(card).toHaveAttribute("data-pending","false");
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport();
    await expect(inbox).toHaveAttribute("data-tone","new");
    await expect(indicator).toBeVisible();
    await expect(page.getByText("等你验收",{exact:true})).toHaveCount(0);
    await foreground(page,true);
    await expect(inbox).toHaveAttribute("data-tone","seen");
    await expect(indicator).toHaveCount(0);
    await open(!group);
    await expect(card).toHaveCount(0);
    await open(group);
    await expect(card).toHaveAttribute("data-result-id",first.id);
    await expect(inbox).toHaveAttribute("data-tone","seen");
    await send(show);
    await expect(progress(show).getByTestId("progress-delivery")).toContainText("已交付",{timeout:15000});
    expect((await workflow(studio,taskId)).results).toEqual([filed]);
    expect(filed.recognizedAt).toBeUndefined();
    expect(filed.userReview).toBeUndefined();
    await send(answer);
    await expect(progress(answer)).toContainText("第 1 版已认可",{timeout:15000});
    await expect(card).toContainText("已认可");
    const recognized=(await workflow(studio,taskId)).results[0]!;
    expect(recognized).toMatchObject({id:first.id,state:"delivered",recognizedAt:expect.any(String),botDelivery:{status:"pending"}});
    expect(recognized.userReview).toBeUndefined();
    expect(recognized.reviewedBy).toBeUndefined();
    expect(original()).toContain("lark");
    expect(await column()).toBe("done");
    await screenshot(app,"studio","tmp-delivery-recognized-"+room,page);
    await send(discuss);
    await expect(page.getByText(proposal,{exact:true}).first()).toBeVisible({timeout:15000});
    expect(await requests()).toHaveLength(1);
    expect((await workflow(studio,taskId)).results).toEqual([recognized]);
    await send(answer);
    const receipt=group?"按你的要求继续修改第 1 版":"已收到第 1 版的修改要求";
    await expect(progress(answer).filter({hasText:receipt})).toBeVisible({timeout:20000});
    expect(decisions).toEqual(["recognize","append"]);
    await expect.poll(async()=>(await items(studio,session.id)).filter(i=>i.type==="turn" && i.state==="completed").length,{timeout:20000}).toBe(2);
    await idle();
    expect(await column()).toBe("doing");
    expect(await requests()).toHaveLength(2);
    expect((await requests())[1]?.text).toContain(change);
    await foreground(page,false);
    writeFileSync(join(session.cwd,"sample.txt"),"album + count");
    const second=await submit("已在标题旁显示总数。","## 卡册首页第二版");
    const latest=await resultIn(studio,taskId,"delivered",15000,first.id);
    expect(latest).toMatchObject({id:second.id,botDelivery:{status:"pending"}});
    expect(latest.recognizedAt).toBeUndefined();
    expect(latest.userReview).toBeUndefined();
    expect((await workflow(studio,taskId)).results).toMatchObject([
      {id:first.id,state:"returned",chatRevision:true,recognizedAt:recognized.recognizedAt},{id:second.id,state:"delivered"},
    ]);
    await expect(card).toHaveAttribute("data-result-id",second.id);
    await expect(card).toContainText("已交付");
    await expect(card).not.toContainText("已认可");
    await expect(inbox).toHaveAttribute("data-tone","new");
    await foreground(page,true);
    await card.scrollIntoViewIfNeeded();
    await expect(inbox).toHaveAttribute("data-tone","seen");
    await screenshot(app,"studio","tmp-delivery-read-"+room,page);
    if (!group) {
      // Replaying v1 acknowledgements after v2 arrived must neither accept v2 nor dispatch a third work request.
      expect(replies).toHaveLength(2);
      for (const {path,body} of replies) expect(await studio.api("POST",path,body)).toMatchObject({taskId,repeated:true});
      expect((await workflow(studio,taskId)).results.at(-1)).toEqual(latest);
      expect(await requests()).toHaveLength(2);
    }
    expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
    expect(await column()).toBe("done");
    expect(original()).toContain("lark");
    expect(reviewCalls).toEqual([]);
  } finally {await studio.close();}
});
