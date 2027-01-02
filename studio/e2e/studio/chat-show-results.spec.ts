import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { items, workflow } from "../support/bot-lead-local.js";
import { albumAssignment, albumGoal, albumPreview, startChatDelivery } from "../support/chat-delivery.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const room of ["group","personal"] as const) test(room+" progress shows the current delivery in place without copying review controls or stale pictures",async()=>{
  const ask="在哪啊，我看看",again="我看不到",latest="这次给我看看";
  const group=room==="group";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    if (text.startsWith("{")) {
      const message=JSON.parse(text);
      if (message.单聊意图 || message.意图判断) {
        const action=(message.本人 ?? message.议题)===albumGoal ? albumAssignment(group) : {action:"progress",job:1};
        return {kind:"text",text:JSON.stringify(action)};
      }
      if (message.收尾核对) return {kind:"text",text:'{"action":"wait"}'};
    }
    return {kind:"text",text:"已核对卡册首页。"};
  }});
  const {api,page,app}=studio;
  try {
    const {cards,groupPath,idle,open,progress,send,session,submit,taskId}=await startChatDelivery(studio,group);
    await api("PATCH","/api/tasks/"+taskId+"/workflow/delivery-mode",{mode:"strict"});
    await send(ask);
    await expect(progress(ask)).toContainText(group?"任务进展":"最新进展",{timeout:15000});
    await expect(progress(ask).getByTestId("progress-delivery")).toHaveCount(0);
    const png=await albumPreview(studio);
    if (!session.cwd) throw new Error("Missing fixture directory");
    const file=join(session.cwd,"Album preview.png").replaceAll("\\","/");
    writeFileSync(file,Buffer.from(png.split(",")[1]!,"base64"));
    const pictureRequests:string[]=[];
    page.on("request",request=>{
      if (request.method()==="GET" && request.url().endsWith("/images")) pictureRequests.push(new URL(request.url()).pathname);
    });
    const first=await submit("第一版首页完成。[查看原图](<"+file+">)","## 首页五张卡片\n\n![卡册首页](<"+file+">)\n\n![失效预览](<"+file+".missing.png>)");
    const reads=()=>pictureRequests.filter(path=>path.endsWith("/deliveries/"+first.id+"/images")).length;
    const original=page.getByTestId("delivery-chat-card");
    await expect(original).toHaveAttribute("data-result-id",first.id,{timeout:15000});
    if (group) {
      await original.scrollIntoViewIfNeeded();
      await expect(original.getByRole("link",{name:"查看原图"})).toBeVisible();
      await expect(original.locator(".root-review-artifacts")).toContainText("Album preview.png");
    }
    await expect(progress(ask).getByTestId("progress-delivery")).toHaveCount(0);
    await send(again);
    const result=progress(again).getByTestId("progress-delivery");
    await expect(result).toHaveAttribute("data-result-id",first.id,{timeout:15000});
    await expect(result).toContainText("上次交付 · 第 1 版");
    await expect(result).toContainText("待验收");
    await expect(result.locator("time")).toHaveAttribute("datetime",first.createdAt);
    await result.scrollIntoViewIfNeeded();
    const image=result.getByRole("img",{name:"卡册首页"});
    await expect(image).toBeVisible();
    await expect.poll(()=>image.evaluate(i=>(i as HTMLImageElement).naturalWidth)).toBe(480);
    await expect(result).toContainText("失效预览暂时无法显示");
    await expect(result.getByRole("button",{name:"查看交付"})).toHaveCount(1);
    await expect(result.getByTestId("root-delivery-notice")).toHaveCount(0);
    await expect(original).toHaveCount(1);
    expect(reads()).toBe(1);
    expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
    expect((await items(studio,session.id)).filter(i=>i.type==="user")).toHaveLength(1);
    await screenshot(app,"studio","tmp-chat-show-results-"+room,page);
    await result.getByRole("button",{name:"查看交付"}).click();
    const dialog=page.getByTestId("root-delivery-review-dialog");
    await expect(dialog.getByTestId("delivery-body")).toContainText("首页五张卡片");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await open(!group);
    await expect(page.getByTestId("progress-delivery")).toHaveCount(0);
    await expect(page.getByRole("img",{name:"卡册首页"})).toHaveCount(0);
    expect(reads()).toBe(1);
    await open(group);
    // Restoring a reading position may place the second copy just outside the scroll container.
    // Both copies must now be populated from one fresh, contact-authorized read without a manual scroll.
    await expect(original.getByRole("img",{name:"卡册首页"})).toBeVisible();
    await expect(image).toBeVisible();
    expect(reads()).toBe(2);
    if (group) expect(JSON.stringify(await api("GET",groupPath+"/posts"))).not.toContain("Album preview.png");
    await api("POST","/api/tasks/"+taskId+"/workflow/user-review",{resultId:first.id,accept:false,review:"请补充卡册文字说明。"});
    await expect(result).toContainText("已退回修改",{timeout:15000});
    await expect(original).toContainText("已退回修改");
    await expect(original.locator(".md,.dc-excerpt,.root-review-artifacts,.dc-images")).toHaveCount(0);
    await expect(result.locator(".md,.root-review-artifacts,.dc-images")).toHaveCount(0);
    await expect(page.getByTestId("progress-delivery").getByTestId("md-image")).toHaveCount(0);
    await expect.poll(async()=>(await items(studio,session.id)).filter(i=>i.type==="turn" && i.state==="completed").length,{timeout:20000}).toBe(2);
    await idle();
    writeFileSync(join(session.cwd,"guide.md"),"# 卡册文字说明");
    const second=await submit("已补充说明。[查看说明](guide.md)","## 卡册文字说明\n\n首页可显示五张卡片。");
    await expect(original).toHaveAttribute("data-result-id",second.id,{timeout:15000});
    await expect(result).toHaveAttribute("data-result-id",first.id);
    await expect(result).toContainText("历史交付 · 第 1 版");
    await expect(result).toContainText("已有新版交付");
    await expect(progress(ask).getByTestId("progress-delivery")).toHaveCount(0);
    await result.getByRole("button",{name:"查看历史交付"}).click();
    await expect(dialog.getByTestId("delivery-body")).toContainText("首页五张卡片");
    await expect(dialog.locator(".root-review-artifacts")).toContainText("Album preview.png");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await send(latest);
    const current=progress(latest).getByTestId("progress-delivery");
    await expect(current).toHaveAttribute("data-result-id",second.id,{timeout:15000});
    await expect(current).toContainText("上次交付 · 第 2 版");
    await expect(current).toContainText("这版没有附预览图");
    await expect(page.getByRole("img",{name:"卡册首页"})).toHaveCount(0);
    expect(reads()).toBe(2);
    await expect(original).toHaveCount(1);
    expect((await workflow(studio,taskId)).results.map(r=>r.state)).toEqual(["returned","submitted"]);
    await current.getByRole("button",{name:"查看交付"}).click();
    await expect(dialog.getByTestId("delivery-body")).toContainText("卡册文字说明");
    await expect(dialog.locator(".root-review-artifacts")).toContainText("guide.md");
    await dialog.getByRole("button",{name:"放弃",exact:true}).click();
    await dialog.getByRole("button",{name:"确认放弃",exact:true}).click();
    await expect(dialog).toHaveCount(0,{timeout:20000});
    await expect(original).toContainText("已放弃");
    await expect(current).toContainText("已放弃");
    await expect(original.locator(".md,.dc-excerpt,.root-review-artifacts,.dc-images")).toHaveCount(0);
    await expect(current.locator(".md,.root-review-artifacts,.dc-images")).toHaveCount(0);
    await current.getByRole("button",{name:"查看历史交付"}).click();
    await expect(dialog.getByTestId("delivery-body")).toContainText("卡册文字说明");
    await expect(dialog.locator(".root-review-artifacts")).toContainText("guide.md");
  } finally {await studio.close();}
});
