import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, GroupPostInput } from "@amo-studio/protocol";
import { createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("团队 @ 可单独邀请外部机器人或邀请整组，名单变动后不自动扩大范围", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: "建议把主要按钮放在右侧。" }) });
  const { page, app } = studio;
  try {
    const w = await project(studio, "界面设计");
    const lead = await createBot(studio, w, "产品助理");
    const art = await createBot(studio, w, "美术顾问");
    const testBot = await createBot(studio, w, "体验审核员");
    const group = (name: string, memberIds: string[], project = false) =>
      studio.api<BotGroup>("POST", "/api/bot-groups", { name, memberIds, ...(project ? { policy: { mode: "direct", workspaceId: w.id } } : {}) });
    const home = await group("产品组", [lead.id], true);
    const plain = await group("方案交流", [lead.id]);
    const guests = await group("设计评审组", [art.id, testBot.id]);
    const room = page.getByRole("region", { name: "Bot 团队" });
    const input = room.getByRole("textbox", { name: "团队消息" });
    const send = room.getByRole("button", { name: "发送团队消息" });
    const list = room.getByRole("listbox", { name: "提及" });
    const notice = room.getByRole("status", { name: "本次邀请" });
    const open = async (g: BotGroup) => {
      await page.getByTestId("bot-groups-nav").getByRole("button", { name: g.name, exact: true }).click();
      await expect(room.getByRole("heading", { name: g.name, level: 2 })).toBeVisible();
    };
    const select = async (name: string) => {
      await room.getByRole("button", { name: "提及", exact: true }).click();
      await list.getByRole("option", { name, exact: true }).click();
    };
    const shot = (name: string) => screenshot(app, "studio", "group-invite-" + name, page);
    const verify = async (g: BotGroup, recipients: string[], teams: string[]) => {
      const url = "/api/bot-groups/" + g.id + "/posts";
      const request = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(url));
      await send.click();
      const body = (await request).postDataJSON() as GroupPostInput;
      expect(body.targetIds.slice().sort()).toEqual(recipients.slice().sort());
      expect(body.coordination?.mode).toBe("discuss");
      expect(body.natural).toBeUndefined();
      expect(body.organize).toBeUndefined();
      const invite = body.scope?.invite;
      expect(invite?.direct && invite.teams.map(team => team.id)).toEqual(teams);
      await expect(input).toHaveText("");
      await expect(notice).toHaveCount(0);
      await expect(room.getByText("临时邀请 · 已结束", { exact: true })).toBeVisible({ timeout: 20000 });
      const posts = await studio.api<BotGroupPost[]>("GET", url);
      expect(posts.find(post => post.id === body.id)?.targetIds).toEqual(recipients.slice().sort());
      expect([...new Set(posts.flatMap(post => post.replies.map(reply => reply.botId)))].sort()).toEqual(recipients.slice().sort());
      expect((await studio.api<BotGroup[]>("GET", "/api/bot-groups")).find(team => team.id === g.id)?.memberIds).toEqual(g.memberIds);
      expect(await studio.api("GET", "/api/bot-groups/" + guests.id + "/posts")).toEqual([]);
    };

    await open(home);
    await input.fill("请给出按钮排版建议 ");
    await input.press("End");
    await room.getByRole("button", { name: "提及", exact: true }).click();
    await expect(list.locator('[data-kind="team"]')).toHaveCount(2);
    await expect(list.getByRole("option", { name: art.name })).toContainText(guests.name);
    await shot("menu");
    await page.keyboard.insertText("美术");
    await expect(list.getByRole("option", { name: art.name })).toBeVisible();
    await input.press("Enter");
    await expect(notice).toContainText("临时邀请 · 1 人");
    await expect(notice).toContainText(art.name);
    await expect(notice.locator(".bot-avatar")).toHaveCount(1);
    await expect(input.locator(".bot-mention-chip")).toHaveText("@美术顾问");
    await shot("guest");
    await verify(home, [art.id], []);
    await expect(room.getByText("点名回复", { exact: true })).toBeVisible();
    await expect(room.locator(".bot-group-bubble .bot-mention-chip")).toHaveText("@美术顾问");
    await shot("answered");

    await open(plain);
    await input.fill("请一起评审新版导航 ");
    await input.press("End");
    await select("邀请团队 " + guests.name);
    await select(art.name);
    await select(lead.name);
    await open(home);
    await expect(input).toHaveText("");
    await open(plain);
    await expect(notice).toContainText("临时邀请 · 3 人");
    for (const bot of [art, testBot, lead]) await expect(notice.getByText(bot.name, { exact: true })).toHaveCount(1);
    await expect(notice.locator(".bot-avatar")).toHaveCount(3);
    await expect(input).toContainText("@团队·设计评审组");
    await shot("team");
    await verify(plain, [art.id, testBot.id, lead.id], [guests.id]);
    await expect(room.getByLabel("本次协作方式")).toBeVisible();
    await shot("team-answered");
    await select("邀请团队 " + guests.name);
    await studio.api("PATCH", "/api/bot-groups/" + guests.id, { memberIds: [art.id, testBot.id, lead.id] });
    await expect(room.getByRole("alert")).toContainText("受邀团队成员已变化");
    await expect(send).toBeDisabled();
    await input.fill("回到本团队讨论");
    await expect(notice).toHaveCount(0);
    await expect(send).toBeEnabled();
  } finally { await studio.close(); }
});
