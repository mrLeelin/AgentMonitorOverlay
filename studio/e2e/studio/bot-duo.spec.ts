import { expect, test } from "@playwright/test";
import { DEFAULT_BOT_PREFERENCES, type BotGroup, type BotRequest, type StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { workbench } from "../support/bot-lead-local.js";

async function createBot(studio: Studio, name: string, avatar: string, purpose: string, receiveMessages = true) {
  return studio.api<StudioBot>("POST", "/api/bots", { name, purpose, avatar, profileId: "codex-mock", workspaceId: null, memory: "", enabled: true,
    preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages } });
}
async function duo(studio: Studio) {
  const { page } = studio;
  const first = await createBot(studio, "小紫", "mascot:A1", "设计交互流程，梳理用户体验。");
  const second = await createBot(studio, "薄荷", "mascot:B1", "复核边界条件和可行性。");
  const panel = page.getByTestId("bot-action");
  const row = (bot: StudioBot) => page.getByRole("region", { name: "机器人列表" }).getByRole("button", { name: bot.name, exact: true });
  const open = async () => {
    // 侧栏拖动用于整理文件夹，在团队总览里拖动成员才会发起协作。
    await workbench(page);
    await row(first).hover(); await page.mouse.down(); await row(second).hover();
    await expect(page.locator(".bot-drag-preview small")).toContainText("组队");
    await page.mouse.up();
    await expect(panel.getByRole("checkbox", { name: second.name })).toBeChecked();
    await panel.getByRole("button", { name: "管理团队", exact: true }).click();
    await expect(panel.getByRole("group", { name: "团队成员" })).toBeVisible();
    await expect(panel).not.toContainText(/盲选|正反辩论|接力/);
  };
  const requests = () => studio.api<BotRequest[]>("GET", "/api/bot-requests");
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  return { first, second, panel, open, requests, button };
}

test("a centre drop previews the team, guards paused recipients, saves and reuses a group without sending", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { first, second, panel, open, requests, button } = await duo(studio);
    const third = await createBot(studio, "阿橙", "mascot:E1", "编写测试案例。");
    const quiet = await createBot(studio, "小蓝", "mascot:H1", "整理素材。", false);
    const groups = () => studio.api<BotGroup[]>("GET", "/api/bot-groups");
    await open();
    expect(await groups()).toHaveLength(0);
    const add = panel.getByLabel("添加团队成员");
    await expect(add.locator(`option[value="${quiet.id}"]`)).toBeDisabled();
    await add.selectOption(third.id);
    await expect(panel.locator(".duo-bio")).toHaveCount(3);
    await button("移出阿橙").click();
    const save = button("创建并打开群聊");
    await studio.api("PATCH", `/api/bots/${second.id}`, { enabled: false });
    await expect(save).toBeDisabled();
    await studio.api("PATCH", `/api/bots/${second.id}`, { enabled: true });
    await expect(save).toBeEnabled();
    await panel.getByLabel("团队名称").fill("体验复核小队");
    await screenshot(studio.app, "studio", "bot-duo-team", studio.page);
    await save.click();
    const group = studio.page.getByRole("region", { name: "Bot 团队" });
    await expect(group).toContainText("体验复核小队");
    const [created] = await groups();
    expect(created?.memberIds).toEqual([first.id, second.id]);
    expect(created?.policy).toEqual({mode:"plan"});
    await open();
    await button("打开 体验复核小队").click();
    await expect(panel).toHaveCount(0);
    await expect(group).toContainText("体验复核小队");
    expect((await groups()).map(g => g.id)).toEqual([created!.id]);
    expect(await studio.api("GET", `/api/bot-groups/${created!.id}/posts`)).toEqual([]);
    expect(await requests()).toHaveLength(0);
  } finally { await studio.close(); }
});
