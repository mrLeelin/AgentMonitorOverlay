import { expect, test, type Locator } from "@playwright/test";
import type { BotGroup, GroupWorkBoard, StudioBot, TaskResult } from "@amo-studio/protocol";
import { firstSession, items, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("group delivery shows embedded images in chat and opens the same version in the reader",async()=>{
  const question="看看卡册的样子";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const job={action:"assign",kind:"execute",changesAllowed:false};
    if(text.includes('"意图判断":true')) return {kind:"text",text:JSON.stringify(job)};
    if(text.includes('"交办核对":true')) return {kind:"text",text:JSON.stringify({...job,member:1,evidence:question})};
    return {kind:"text",text:"已核对两页预览。"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"AlbumFixture");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"小测",purpose:"测试",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"预览讨论",memberIds:[bot.id],ownerId:bot.id,policy:{mode:"direct",workspaceId:w.id}});
    const open=()=>page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await open();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    await input.fill(question);
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").locator(".gw-card")).toHaveCount(1,{timeout:20000});
    const {cards}=await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work");
    const taskId=cards[0]!.taskId;
    const owner=await firstSession(studio,taskId);
    await expect.poll(async()=>(await items(studio,owner.id)).some(i=>i.type==="turn"&&i.state==="completed")).toBe(true);
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===owner.id)?.status).toBe("idle");
    const images=await page.evaluate(()=>["首页","末页"].map((label,index)=>{
      const canvas=document.createElement("canvas");
      canvas.width=index?400:512;canvas.height=index?225:288;
      const c=canvas.getContext("2d")!;
      c.scale(canvas.width/512,canvas.height/288);
      c.fillStyle="#1c2434";c.fillRect(0,0,512,288);
      c.fillStyle="#f8de9b";c.font="bold 19px sans-serif";c.fillText("我的卡册  ·  "+label+"    /    隔离测试",21,39);
      for(let i=0;i<6;i++){
        const x=20+80*i;
        c.fillStyle=index&&i>=4?"#313c50":i%2?"#37586e":"#594c77";c.fillRect(x,72,71,150);
        if(index&&i>=4)continue;
        c.fillStyle="#f5d491";c.beginPath();c.arc(x+35,130,18,0,Math.PI*2);c.fill();
        c.fillStyle="white";c.fillText(String(1+i+index*18).padStart(2,"0"),x+24,196);
      }
      c.fillText(index?"4 / 4":"1 / 4",234,262);
      return {label:label+" Skia 隔离预览",src:canvas.toDataURL(index?"image/png":"image/webp"),width:canvas.width,height:canvas.height};
    }));
    const body=["## 我的卡册","每页六个卡位。首页有六张，末页有四张。",...images.map(i=>"!["+i.label+"]("+i.src+")"),"### 画面与核对范围","仅供隔离测试。","[打开首页]("+images[0]!.src+")"].join("\n\n");
    const result=await studio.api<TaskResult>("POST","/api/tasks/"+taskId+"/workflow/submit",{sessionId:owner.id,summary:"已核对首页和末页。",deliveryBody:body,verification:"核对两组图片。",acceptanceChecks:[{criterion:"两页预览",status:"verified",detail:"检查两种布局。"}]});
    const card=room.getByTestId("delivery-chat-card");
    await expect(card).toHaveAttribute("data-result-id",result.id,{timeout:15000});
    const checkImages=async(container:Locator)=>{
      const rendered=container.getByTestId("md-image");
      await expect(rendered).toHaveCount(2);
      for(const [index,entry] of images.entries()) {
        const img=rendered.nth(index);
        await img.scrollIntoViewIfNeeded();
        await expect(img).toHaveAttribute("alt",entry.label);
        await expect(img).toHaveAttribute("src",entry.src);
        await expect.poll(()=>img.evaluate(i=>[(i as HTMLImageElement).naturalWidth,(i as HTMLImageElement).naturalHeight])).toEqual([entry.width,entry.height]);
      }
    };
    const zoom=page.getByTestId("md-image-preview");
    await checkImages(card);
    await screenshot(app,"studio","delivery-inline-chat-after",page);
    await card.getByTestId("md-image").last().click();
    await expect(zoom.locator("img")).toHaveAttribute("src",images[1]!.src);
    await zoom.getByRole("button",{name:"关闭图片"}).click();
    await expect(zoom).toHaveCount(0);
    await card.getByRole("button",{name:/查看交付/}).click();
    const modal=page.getByTestId("root-delivery-review-dialog");
    await expect(modal.getByTestId("delivery-body")).toContainText("我的卡册");
    const article=modal.getByTestId("delivery-body");
    await checkImages(article);
    await article.getByText("我的卡册",{exact:true}).scrollIntoViewIfNeeded();
    await screenshot(app,"studio","delivery-inline-reader-after",page);
    await article.getByTestId("md-image").first().click();
    await expect(zoom.locator("img")).toHaveAttribute("src",images[0]!.src);
    await screenshot(app,"studio","delivery-inline-zoom",page);
    await page.keyboard.press("Escape");
    await expect(zoom).toHaveCount(0);
    await expect(modal).toBeVisible();
    await article.getByRole("button",{name:"查看大图 · 打开首页"}).click();
    await expect(zoom.locator("img")).toHaveAttribute("src",images[0]!.src);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await page.getByTestId("scope-all").click();
    await expect(room).toHaveCount(0);
    await open();
    await checkImages(card);
    const posts=await studio.api("GET","/api/bot-groups/"+group.id+"/posts");
    expect(JSON.stringify(posts)).not.toContain("base64,");
  } finally {await studio.close();}
});
