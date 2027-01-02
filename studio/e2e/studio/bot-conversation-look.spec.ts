import { expect, test } from "@playwright/test";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { project } from "../support/bot-lead-local.js";
import { composerModel } from "../support/bot-composer.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { useWorkbenchSkin } from "../support/settings.js";

test("team and direct conversations keep the correct speaker, message and controls", async () => {
  test.setTimeout(110000);
  const cases = [
    ["今天先测什么？", "先核对战斗结算，确认玩家只收到一次奖励。"],
    ["具体怎么测？", "建议先检查三种情况。\n\n- **正常结算**，记录领取前后的金币数量。\n- **连续点击**，只发放一次奖励。\n- **断线重连**，核对背包和奖励记录。"],
    ["时间只够一个呢？", "先测断线重连。领取后立即断网，再登录核对奖励。"],
  ] as const;
  const studio = await launchStudio({ transcriptView:"standard", mockScript: composerModel(() => ({ action:"chat" }), ({ lastUserText }) => {
    const groupRequest = lastUserText.startsWith("{") ? JSON.parse(lastUserText) as { 议题?:string; 意图判断?:boolean } : null;
    if (groupRequest?.意图判断) return { kind:"text", text:'{"action":"discuss"}' };
    const message = groupRequest?.议题 ?? lastUserText;
    return { kind:"text", text:cases.find(([q])=>message.includes(q))?.[1] ?? "记录已收到。" };
  }) });
  const { page, app } = studio;
  try {
    const w = await project(studio, "EmberBattle");
    const bots:StudioBot[] = [];
    for (const [name,purpose] of [["小夏","协调分工，汇总团队意见"],["小乔","界面设计与交互"],["小林","战斗系统开发"]] as const) {
      bots.push(await studio.api<StudioBot>("POST", "/api/bots", { name, purpose, memory:"", enabled:true, workspaceId:w.id, profileId:"codex-mock" }));
    }
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", {name:"战斗体验组",ownerId:bots[0]!.id,memberIds:bots.map(b=>b.id),policy:{workspaceId:w.id,mode:"plan"}});
    const openTeam = () => page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const openBot = async (bot:StudioBot) => {
      await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
      // 侧栏先选中，主聊天在 Host 建好会话后才切换，等当前会话的身份更新后再输入。
      await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(bot.name);
      await expect(page.getByRole("textbox",{name:"输入消息",exact:true})).toBeEditable();
    };
    const capture = (name:string) => screenshot(app,"studio","conversation-look/"+name,page);
    await openTeam();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const field=room.getByRole("textbox",{name:"团队消息"});
    for (const [i,[question,answer]] of cases.entries()) {
      await field.fill(question);
      await field.press("Enter");
      const row=room.getByTestId("bot-group-post").nth(i);
      await expect(row.locator(".bot-group-bubble")).toHaveText(question);
      await expect(row.getByRole("region",{name:"群聊协作进度"})).toContainText(answer.split("\n")[0]!,{timeout:18000});
    }
    await page.mouse.move(6,6);
    await capture("team");
    const last=room.locator(".gc-panel").last();
    await last.getByRole("button",{name:"讨论",exact:true}).click();
    await expect(last.getByText("自动组织")).toBeVisible();
    await room.getByRole("button",{name:"提及 小乔"}).locator(".group-at-sign").click();
    await expect(field).toContainText("小乔");
    await capture("mention");
    await room.getByRole("button",{name:"管理成员"}).click();
    const members=page.getByRole("dialog",{name:"管理团队成员"});
    await expect(members.getByRole("checkbox",{checked:true})).toHaveCount(3);
    await capture("members");
    await members.getByRole("button",{name:"取消"}).click();
    await room.getByRole("button",{name:"调整设置"}).click();
    await expect(room.getByLabel("开工规则",{exact:true})).toHaveValue("plan");
    await capture("settings");
    await room.getByRole("button",{name:"取消",exact:true}).click();
    const checkAlignment = async () => {
      const edges = await room.evaluate(root => {
        const box = (selector:string) => root.querySelector(selector)!.getBoundingClientRect();
        const chat = box(".bot-group-conversation"), input = box(".bot-group-composer");
        const scroll = root.querySelector(".bot-group-scroll")!;
        return { left:box(".gc-person").left-input.left, right:input.right-box(".bot-group-bubble").right,
          margins:(input.left-chat.left)-(chat.right-input.right), width:input.width, available:chat.width,
          overflow:scroll.scrollWidth-scroll.clientWidth };
      });
      for (const offset of [edges.left,edges.right,edges.margins]) expect(Math.abs(offset)).toBeLessThan(1);
      expect(edges.width).toBeGreaterThanOrEqual(Math.min(1120,edges.available-48));
      expect(edges.overflow).toBe(0);
    };
    await checkAlignment();
    await room.getByRole("button",{name:"团队信息",exact:true}).click();
    await checkAlignment();
    await openBot(bots[0]!);
    const thread=page.locator(".bot-workspace-conversation").getByTestId("thread");
    for (const [i,[question,answer]] of cases.entries()) {
      const input=page.getByRole("textbox",{name:"输入消息",exact:true});
      await input.fill(question);
      await input.press("Enter");
      await expect(thread.getByTestId("msg-user").nth(i)).toContainText(question);
      await expect(thread.getByTestId("msg-agent").nth(i)).toContainText(answer.split("\n")[0]!,{timeout:18000});
      await expect(thread.getByTestId("turn-foot").nth(i)).toBeAttached();
    }
    await page.mouse.move(6,6);
    await capture("direct");
    const input=page.getByRole("textbox",{name:"输入消息",exact:true});
    const avatars=thread.locator(".direct-answer > .bot-avatar");
    const checkAnswers = async (name:string, hue:string, indexes:number[]) => {
      await expect(avatars).toHaveCount(indexes.length);
      for (const [n,index] of indexes.entries()) {
        const avatar=avatars.nth(n), answer=thread.getByTestId("msg-agent").nth(n);
        await expect(avatar).toHaveAttribute("aria-label","打开"+name+"的机器人工位");
        await expect(avatar.locator(".bot-avatar-face")).toBeVisible();
        expect(await avatar.evaluate(el=>getComputedStyle(el).getPropertyValue("--avatar-hue").trim())).toBe(hue);
        const [question,reply]=cases[index]!;
        await expect(thread.getByTestId("msg-user").nth(n)).toContainText(question);
        const [intro,...lines]=reply.split("\n").filter(Boolean);
        await expect(answer.locator("p").first()).toHaveText(intro!);
        await expect(answer.locator("li")).toHaveText(lines.map(x=>x.slice(2).replaceAll("**","")));
      }
    };
    await checkAnswers("小夏","224",[0,1,2]);
    await expect(thread.locator(".direct-time")).toHaveCount(1);
    await input.fill("保留草稿");
    await thread.getByTestId("msg-agent").last().hover();
    await thread.getByRole("button",{name:"引用回复"}).last().click();
    await expect(input).toContainText("保留草稿");
    await expect(input).toContainText("> "+cases[2][1]);
    await expect(input).toBeFocused();
    await capture("quote");
    await openBot(bots[1]!);
    await expect(page.getByText("开始与 小乔 聊天")).toBeVisible();
    await input.fill(cases[1][0]);
    await input.press("Enter");
    await expect(thread.getByTestId("msg-user")).toContainText(cases[1][0]);
    await expect(avatars).toHaveCount(1,{timeout:18000});
    await expect(thread.getByTestId("turn-foot")).toBeAttached();
    await checkAnswers("小乔","357",[1]);
    await capture("direct-second");
    await openBot(bots[0]!);
    await expect(avatars).toHaveCount(3);
    await expect(input).toContainText("保留草稿");
    await checkAnswers("小夏","224",[0,1,2]);
    await expect(input).toContainText("> "+cases[2][1]);
    await input.fill("");
    await useWorkbenchSkin(page,"light");
    await capture("direct-light");
    await page.getByRole("button",{name:"新聊天",exact:true}).click();
    await page.getByRole("textbox",{name:"聊天消息"}).fill(cases[0][0]);
    await page.getByRole("button",{name:"发送消息",exact:true}).click();
    await expect(thread.getByTestId("msg-agent")).toContainText(cases[0][1],{timeout:18000});
    await expect(avatars).toHaveCount(1);
    await (await app.browserWindow(page)).evaluate(win=>{win.setMinimumSize(540,480);win.setContentSize(750,720);});
    await expect.poll(()=>thread.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await capture("temporary");
    await openTeam();
    await expect(field).toContainText("小乔");
    await expect(room.locator(".bot-group-overview")).toHaveCount(0);
    await capture("team-light");
  } finally { await studio.close(); }
});
