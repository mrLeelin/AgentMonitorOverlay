import { expect, test, type Locator } from "@playwright/test";
import type { StudioBot, Topic, Workspace } from "@amo-studio/protocol";
import { appointment } from "../support/bot-lead-local.js";
import { launchStudio } from "../support/studio.js";

test("avatars open the right station without opening the card, selecting a member or losing the underlying dialog", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "已核对" }) });
  try {
    const { page } = studio;
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Garden") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "首页改版", workspaceIds: [workspace.id] });
    const create = (name: string, avatar: string | null, purpose: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, avatar, purpose, memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true,
    });
    const lead = await create("薄荷", "mascot:B1", "统筹首页交付");
    const peer = await create("小紫", null, "核对配色");
    const { receipt } = await appointment(studio, { operationId: "avatar-lead", source: { kind: "manual" }, intent: "create",
      title: "统筹首页改版", workspaceId: workspace.id, topic: { topicId: topic.id }, botId: lead.id, start: false });
    const panel = page.getByTestId("bot-action");
    const face = (root: Locator, bot: StudioBot) => root.getByRole("button", { name: `打开${bot.name}的机器人工位`, exact: true });
    const portrait = async (locator: Locator, bot: StudioBot) => {
      if (bot.avatar) await expect(locator.locator("img")).toHaveAttribute("src", /B1.*\.svg/);
      else await expect(locator.locator(".bot-avatar-face")).toBeVisible();
    };
    const check = async (bot: StudioBot) => {
      await expect(panel).toHaveAccessibleName("机器人工位 · " + bot.name);
      await expect(panel.locator(".station-portrait strong")).toHaveText(bot.name);
      await portrait(panel.locator(".station-portrait"), bot);
      await expect(panel).toContainText(bot.purpose);
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
    };
    await page.getByTestId("scope-topic-" + topic.title).click();
    const card = page.locator(`[data-testid="task-card"][data-task-id="${receipt.taskId}"]`);
    await face(card, lead).click();
    await check(lead);
    await close();
    await expect(card).toBeVisible();
    await card.getByTestId("card-bots").press("Enter");
    const roster = page.getByRole("region", { name: "任务机器人" });
    await face(roster, lead).click();
    await check(lead);
    await expect(roster).toBeHidden();
    await close();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    await page.getByRole("button", { name: "复位", exact: true }).click();
    const node = page.getByTestId("canvas-card");
    await face(node, lead).click();
    await check(lead);
    await close();
    await node.click();
    const head = page.locator(".lead-run-compact-head");
    await portrait(face(head, lead), lead);
    await face(head, lead).click();
    await check(lead);
    await close();
    await expect(head).toContainText(lead.name);
    const nav = page.getByTestId("bots-nav");
    const navFace = (bot: StudioBot) => nav.getByRole("button", { name: bot.name, exact: true }).locator(".bot-avatar");
    const chat = page.getByTestId("thread-head").locator(".bot-chat-identity");
    const checkHome = async (bot: StudioBot) => {
      await expect(chat).toHaveText(bot.name);
      await portrait(chat, bot);
      await expect(panel).toHaveCount(0);
    };
    await navFace(peer).hover();
    await page.mouse.down();
    await page.mouse.move(380, 260, { steps: 8 });
    await expect(page.locator(".bot-drag-preview strong")).toHaveText(peer.name);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    await expect(head).toBeVisible();
    await navFace(peer).click();
    await checkHome(peer);
    const fold = nav.getByRole("button", { name: "Bots", exact: true });
    await fold.click();
    await nav.getByRole("button", { name: `打开${lead.name}的主聊天` }).click();
    await checkHome(lead);
    await fold.click();
    await page.getByRole("button", { name: "新建机器人或群组", exact: true }).click();
    await page.getByRole("menuitem", { name: "新建群组" }).click();
    const group = page.getByRole("dialog", { name: "新建群组" });
    await group.getByLabel("群组名称").fill("复核小组");
    for (const bot of [peer, lead]) {
      const avatar = face(group, bot);
      await portrait(avatar, bot);
      if (bot === peer) await avatar.click();
      else await avatar.press("Enter");
      await check(bot);
      await panel.locator(".station-portrait .bot-avatar").click();
      await expect(panel).toHaveCount(1);
      await close();
      await expect(group.getByRole("checkbox", { name: bot.name })).not.toBeChecked();
      await expect(group.getByLabel("群组名称")).toHaveValue("复核小组");
    }
    await group.getByRole("button", { name: "取消" }).click();
    await face(chat, lead).click();
    await check(lead);
    const opening = studio.app.waitForEvent("window");
    await panel.getByRole("button", { name: "打开桌面助手" }).click();
    const desktop = await opening;
    await expect(panel).toHaveCount(0);
    await desktop.locator(".robot-desktop-bar .bot-avatar").click();
    await check(lead);
    await panel.getByRole("button", { name: "群聊", exact: true }).click();
    await panel.getByLabel("添加小队成员").selectOption(peer.id);
    await face(panel.locator(".duo-roster"), peer).click();
    await expect(panel).toHaveCount(2);
    await expect(panel.last().locator(".station-portrait strong")).toHaveText(peer.name);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(1);
    await expect(panel.locator(".duo-roster")).toContainText(peer.name);
    await close();
    await checkHome(lead);
    const updated = { ...peer, name: "小紫（复核）", avatar: lead.avatar };
    await studio.api("PUT", `/api/bots/${peer.id}`, updated);
    await portrait(navFace(updated), updated);
    await navFace(updated).click();
    await checkHome(updated);
    await face(chat, updated).press("Space");
    await check(updated);
    await close();
  } finally { await studio.close(); }
});
