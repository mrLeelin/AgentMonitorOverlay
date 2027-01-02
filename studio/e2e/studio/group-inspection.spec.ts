import { roomTool } from "../support/chat-tools.js";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import type { BotGroup, GroupWorkBoard } from "@amo-studio/protocol";
import { createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("项目群通过同一个输入框查看 Git、定位文件并结合真实源码讨论",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    const request=JSON.parse(lastUserText);
    const text=(value:string)=>({kind:"text" as const,text:value});
    if (request.群内工具) {
      if (request.议题.includes("文件在哪")) return roomTool(request,{"action":"inspect","query":{"kind":"files","terms":["DailyReward"]}});
      if (request.议题.includes("讨论")) return roomTool(request,{"action":"inspect","query":{"kind":"source","terms":["DailyReward.ts"]},"panel":{"chair":1,"speakers":[2]}});
      return roomTool(request,{"action":"inspect","query":{"kind":"git"}});
    }
    if (!request.只读依据?.excerpts?.[0]?.includes("hour >= 5")) return text("没有收到源码依据");
    if (request.已有意见.length) return text('{"summary":"DailyReward.ts 第 2 行用 hour >= 5 判断可领取时间。凌晨 5 点整满足条件，4 点 59 分还不能领取。"}');
    return text("DailyReward.ts 第 2 行包含等号，5 点整就能领取。建议覆盖 4:59 和 5:00 两个时间点。");
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"CardGarden");
    const owner=await createBot(studio,w,"小夏"), tester=await createBot(studio,w,"小测");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"卡牌研发组",ownerId:owner.id,memberIds:[owner.id,tester.id],policy:{mode:"review",workspaceId:w.id}});
    const git=(...args:string[])=>execFileSync("git",args,{cwd:w.path,windowsHide:true,encoding:"utf8"}).trim();
    const sha=git("rev-parse","HEAD").slice(0,8);
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const ask=async (question:string,index:number)=>{
      await input.fill(question);
      await input.press("Enter");
      const row=room.getByTestId("bot-group-post").nth(index);
      await expect(row).toContainText("只读查看");
      await expect(row.getByRole("button",{name:/确认开工|预览交办/})).toHaveCount(0);
      return row;
    };
    const first=await ask("现在工程中有提交的吗？",0);
    for(const part of [sha,"Studio Fixture","Isolated fixture","0 个未提交文件","0 个未跟踪文件",git("branch","--show-current")]) await expect(first).toContainText(part);
    await screenshot(app,"studio","group-inspection-git",page);
    writeFileSync(join(w.path,"DailyReward.ts"),"export function canClaim(hour: number) {\n  return hour >= 5;\n}\n");
    writeFileSync(join(w.path,"sample.txt"),"kingfisher\n");
    const refreshed=await ask("再查一下未提交修改。",1);
    for(const part of [sha,"2 个未提交文件","1 个未跟踪文件"]) await expect(refreshed).toContainText(part);
    await screenshot(app,"studio","group-inspection-refresh",page);
    await expect(await ask("DailyReward 文件在哪？",2)).toContainText("DailyReward.ts");
    const last=await ask("请小测结合这个文件讨论几点能领取，小夏汇总。",3);
    await expect(last).toContainText("凌晨 5 点整");
    await expect(last).toContainText("已查看工作区片段");
    await expect(last).toContainText("5 点整就能领取");
    await screenshot(app,"studio","group-inspection-panel",page);
    await page.reload();
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await expect(last).toContainText("凌晨 5 点整");
    await expect(first).toContainText("0 个未提交文件");
    await expect(refreshed).toContainText("2 个未提交文件");
    const settings=room.getByRole("region",{name:"协作设置"});
    await settings.getByRole("button",{name:"调整设置"}).click();
    await expect(settings).toContainText("本地 Git 记录");
    await screenshot(app,"studio","group-inspection-settings",page);
    expect((await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards).toHaveLength(0);
  } finally {await studio.close();}
});
