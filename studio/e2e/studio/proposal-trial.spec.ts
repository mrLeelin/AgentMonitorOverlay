import { expect, test } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotGroup, BotWorkBoard, GroupWorkBoard, Session, StudioBot, TaskResult } from "@amo-studio/protocol";
import { firstSession, items, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const mode of ["group","personal","plan"] as const) test(mode+" short trial sends only the mockup to the designer and returns the image to chat",async()=>{
  const question="你准备怎么改",go="来试试";
  const proposal="我的建议是重新设计卡册，使用宽屏布局。先出一张**完整的高清视觉效果图**，确认后再进入 Unity 实现，暂时不动数据和战斗逻辑。";
  const trial={action:"trial",round:1,title:"卡册 · 视觉效果图",request:"按刚才讨论的宽屏方向画一张清晰的卡册效果图，等确认后再实施。",evidence:go};
  let checks=0,selections=0;
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const reply=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.startsWith("{")) {
      const data=JSON.parse(text);
      if (data.意图判断 || data.单聊意图) {
        if ((data.议题??data.本人)==="给我看看" && data.近期交办?.[0]?.交付版本===1) return reply({action:"progress",job:1});
        if ((data.议题??data.本人)!==go) return reply({action:"chat"});
        checks++;
        if (data.上下文?.[0]?.回复!==proposal || data.上下文?.[0]?.本人!==question) return reply({action:"chat"});
        if (data.单聊意图) return reply(trial);
        selections++;
        return reply({...trial,member:data.可用团队.find((m:{职责:string})=>m.职责.includes("视觉设计"))?.编号});
      }
      if (data.收尾核对) return reply({action:"wait"});
    }
    return {kind:"text",text:text.includes("本次只试做") ? "正在核对样稿尺寸。" : proposal};
  }});
  const {page,app,api}=studio;
  try {
    const ws=await project(studio,"AlbumPreviewFixture");
    const add=(name:string,purpose:string,executionMode:string)=>api<StudioBot>("POST","/api/bots",{name,purpose,executionMode,
      profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const designer=await add("小绘","UI 视觉设计和效果图制作","standard");
    let group:BotGroup|undefined,home:Session|undefined;
    if (mode!=="personal") {
      const chair=await add("小夏","统筹方案与验收","read-only"),dev=await add("小码","客户端开发","full");
      group=await api<BotGroup>("POST","/api/bot-groups",{name:"卡册试稿测试团队",memberIds:[chair.id,dev.id,designer.id],
        ownerId:chair.id,policy:{mode:mode==="plan"?"plan":"direct",workspaceId:ws.id}});
    } else home=await api<Session>("POST","/api/bots/"+designer.id+"/home",{});
    const cards=async()=>group ? (await api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards :
      (await api<BotWorkBoard>("GET","/api/bots/"+designer.id+"/work")).cards.filter(c=>c.sourceSessionId===home?.id);
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?.name??designer.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    const send=async(text:string)=>{await input.fill(text);await input.press("Enter");};
    await send(question);
    await expect(page.getByText("完整的高清视觉效果图",{exact:true}).first()).toBeVisible({timeout:15000});
    if (home) await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===home?.id)?.status).toBe("idle");
    expect(await cards()).toHaveLength(0);
    await send(go);
    if (mode==="plan") {
      const selected=page.locator(".gw-confirm-assignee");
      await expect(selected).toContainText("小绘",{timeout:15000});
      await expect(selected).toContainText("只试做本阶段");
      expect(await cards()).toHaveLength(0);
      await screenshot(app,"studio","chat-trial-choice",page);
      await page.getByRole("button",{name:/确认开工 · AlbumPreviewFixture/}).click();
    }
    if (!group) {
      const confirm=page.getByRole("dialog",{name:"确认创建任务？"});
      await expect(confirm).toContainText("本次只试做",{timeout:15000});
      await expect(confirm).toContainText("卡册 · 视觉效果图");
      await expect(confirm.getByRole("checkbox",{name:"创建独立工作树"})).toBeDisabled();
      await screenshot(app,"studio","tmp-trial-personal-confirm",page);
      await confirm.getByRole("button",{name:"创建并开始"}).click();
    }
    await expect.poll(async()=>(await cards()).length,{timeout:15000}).toBe(1);
    const [card]=await cards();
    expect(card!.title).toBe("卡册 · 视觉效果图");
    expect((await snapshot(studio)).tasks.find(t=>t.id===card!.taskId)?.holderBot?.id).toBe(designer.id);
    expect((await snapshot(studio)).tasks.find(t=>t.id===card!.taskId)?.lead).toBeFalsy();
    const worker=await firstSession(studio,card!.taskId);
    expect(worker.cwd).toBeTruthy();
    expect(worker.cwd).not.toBe(ws.path);
    await expect.poll(async()=>(await items(studio,worker.id)).some(i=>i.type==="turn" && i.state==="completed")).toBe(true);
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===worker.id)?.status).toBe("idle");
    const [opening]=(await items(studio,worker.id)).filter(i=>i.type==="user");
    expect(opening?.text).toContain("本次只试做「卡册 · 视觉效果图」");
    expect(opening?.text).toContain("后续步骤未获授权");
    expect(opening?.text).toContain("暂时不动数据和战斗逻辑");
    expect(checks).toBe(1);
    expect(selections).toBe(group?1:0);
    if (home) expect(await api("GET","/api/bots/"+designer.id+"/home-work/grants")).toEqual([]);
    // Synthetic fixture, not an actual game asset. Use a real image in the isolated checkout and delivery.
    const image=await page.evaluate(()=>{
      const c=document.createElement("canvas");c.width=640;c.height=240;
      const p=c.getContext("2d")!;
      p.fillStyle="#162238";p.fillRect(0,0,640,240);
      p.fillStyle="#edd897";p.font="bold 22px sans-serif";p.fillText("卡册布局   /   隔离测试样稿",24,42);
      for(let i=0;i<5;i++) {
        p.fillStyle=i===1?"#476f91":"#263c5b";p.fillRect(24+120*i,65,108,149);
        p.fillStyle="#c7ad76";p.fillRect(36+120*i,185,84,4);
      }
      return c.toDataURL();
    });
    writeFileSync(join(worker.cwd!,"preview.png"),Buffer.from(image.split(",")[1]!,"base64"));
    const report=await api<TaskResult>("POST","/api/tasks/"+card!.taskId+"/workflow/submit",{sessionId:worker.id,
      summary:"视觉试稿已出，等待确认。",verification:"已读回测试图片。",deliveryBody:"![卡册试稿]("+image+")",
      acceptanceChecks:[{criterion:"输出视觉稿",status:"verified",detail:"测试图片为 640 × 240。"}]});
    const delivery=page.locator('[data-testid="delivery-chat-card"][data-result-id="'+report.id+'"]');
    await expect(delivery).toBeVisible({timeout:15000});
    await expect.poll(()=>delivery.getByTestId("md-image").first().evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBe(640);
    if (home) await expect(page.locator(".turn-work-card .bot-delivery-original")).toHaveCount(1,{timeout:10000});
    await delivery.scrollIntoViewIfNeeded();
    await expect(delivery.getByTestId("md-image").first()).toBeInViewport();
    expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain("lark");
    expect(existsSync(join(ws.path,"preview.png"))).toBe(false);
    expect(await cards()).toHaveLength(1);
    await screenshot(app,"studio","tmp-trial-"+mode,page);
    if (mode==="plan") {
      await send("给我看看");
      await expect(page.getByTestId("progress-delivery")).toHaveAttribute("data-result-id",report.id,{timeout:15000});
      expect(await cards()).toHaveLength(1);
    }
  } finally {await studio.close();}
});
