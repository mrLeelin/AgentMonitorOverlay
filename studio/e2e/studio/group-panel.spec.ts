import { roomTool } from "../support/chat-tools.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("project discussions keep the chair separate and give returning speakers the original directory evidence",async()=>{
  test.setTimeout(120_000);
  const read = "小夏，帮我看看项目目录结构。只读查看，不修改任何文件。";
  const named = "@小策 @小码 @小绘 你们分别从自己的专业角度讨论一下，新成员应该如何快速了解这个项目。最后由小夏汇总。只讨论，不执行。";
  const four = "小夏，你组织一下大家，从策划、程序、美术、测试四个方面讨论一下，如何快速了解这个项目。你负责汇总，每人100字以内。只讨论，不执行。";
  const auto = "请组织一次团队讨论，从策划、程序、美术三个专业角度，讨论新成员如何快速了解这个项目。要求各成员独立发表意见，由负责人汇总。只讨论，不执行任何操作。";
  const follow = "请刚才参与讨论的三位成员，结合之前小夏实际查看到的项目目录，分别指出自己最应该关注的两个目录及原因。每人80字以内，由小夏汇总。只讨论，不执行。";
  const opinions:Record<string,string> = {小策:"先走完一局，记录卡牌规则。",小码:"沿出牌流程核对结算逻辑。",小绘:"从界面反馈了解每步操作。",小测:"检查胜负条件和重试流程。"};
  const byDirectory:Record<string,string> = {
    小策:"关注 docs 的规则说明和 Assets/Scenes 的关卡组织。",
    小码:"关注 src 的流程入口和 Assets/Scenes 的场景切换。",
    小绘:"关注 Assets 的素材和 Assets/Scenes 的画面布局。",
  };
  const summary = "不同岗位先分别阅读，再交叉核对。";
  const note = "我建议以第一局为例。";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    const req = JSON.parse(lastUserText) as {议题:string;成员:string;群内工具?:object;实际目录?:string[];目录记录?:unknown;已有意见?:unknown[]};
    const topic = req.议题;
    if (req.群内工具) {
      if (topic===read) return roomTool(req,{action:"directories",depth:2});
      const panel = topic===follow ? {chair:1,speakers:"previous",directories:true} :
        {chair:1,speakers:topic===four ? [2,3,4,5] : [2,3,4]};
      return roomTool(req,{action:"collaborate",panel});
    }
    if (req.实际目录) return {kind:"text",text:"[]"};
    if (req.已有意见?.length) return {kind:"text",text:JSON.stringify({summary,note})};
    // Only a real handoff of the earlier evidence lets each independent speaker name the nested directory.
    const canSee = JSON.stringify(req.目录记录 ?? null).includes("Assets/Scenes");
    const answer = topic===follow ? (canSee ? byDirectory[req.成员] : "没看到目录清单。") : opinions[req.成员];
    return {kind:"text",text:answer ?? "未受邀发言。"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"SuperCards");
    for(const path of ["Assets/Scenes","docs","src"]) mkdirSync(join(w.path,path),{recursive:true});
    const bots:StudioBot[]=[];
    for(const [name,purpose] of [["小夏","制作人"],["小策","游戏策划"],["小码","程序"],["小绘","美术"],["小测","测试"],["小管","版本管理"]] as const) {
      bots.push(await studio.api<StudioBot>("POST","/api/bots",{name,purpose,executionMode:"read-only",profileId:"codex-mock",workspaceId:w.id,enabled:true,memory:""}));
    }
    const chair=bots[0]!;
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"SuperCards 开发团队",ownerId:chair.id,
      memberIds:bots.map(b=>b.id),policy:{mode:"direct",workspaceId:w.id}});
    const api="/api/bot-groups/"+group.id;
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const send=async(text:string)=>{
      await input.fill(text);
      await input.press("Enter");
      return room.getByTestId("bot-group-post").filter({hasText:text}).getByRole("region",{name:"群聊协作进度"});
    };
    await expect(await send(read)).toContainText("Assets/Scenes",{timeout:20000});
    for(const topic of [named,four,auto,follow]) {
      const panel=await send(topic);
      await expect(panel).toContainText(summary,{timeout:20000});
      await expect(panel).toContainText(note);
      const posts=await studio.api<BotGroupPost[]>("GET",api+"/posts");
      const root=posts.find(p=>!p.rootPostId && p.text===topic)!;
      const expected=bots.slice(1,topic===four ? 5 : 4);
      expect(root.coordination?.hostId).toBe(chair.id);
      expect(root.targetIds.toSorted()).toEqual([chair.id,...expected.map(b=>b.id)].sort());
      expect(root.replies.map(r=>r.botId).sort()).toEqual(expected.map(b=>b.id).sort());
      for(const person of expected) {
        const reply=root.replies.find(r=>r.botId===person.id);
        expect(reply).toMatchObject({status:"completed",result:(topic===follow ? byDirectory : opinions)[person.name]});
      }
      const stages=posts.filter(p=>p.rootPostId===root.id);
      expect(stages.map(p=>p.coordination?.stage)).toEqual(["summary"]);
      expect(stages[0]?.replies).toMatchObject([{botId:chair.id,status:"completed"}]);
      if(topic===follow) {
        const details=panel.locator("details").filter({hasText:"讨论过程"});
        if(!await details.evaluate(el=>el.hasAttribute("open"))) await details.locator("summary").click();
        for(const text of Object.values(byDirectory)) await expect(details.getByText(text,{exact:true})).toBeVisible();
        await panel.scrollIntoViewIfNeeded();
        await screenshot(app,"studio","group-panel-followup",page);
      }
    }
    expect((await studio.api<GroupWorkBoard>("GET",api+"/work")).cards).toHaveLength(0);
    expect((await snapshot(studio)).tasks.filter(t=>t.workspaceId===w.id)).toHaveLength(0);
  } finally { await studio.close(); }
});
