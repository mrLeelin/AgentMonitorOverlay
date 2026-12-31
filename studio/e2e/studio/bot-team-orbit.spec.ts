import { expect, test } from "@playwright/test";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("team orbit shows its own members on hover and preserves chat and drag actions", async () => {
  const studio = await launchStudio();
  try {
    const { api, page, app } = studio;
    const bots: StudioBot[] = [];
    for (const name of ["排版设计", "配色助手", "图标设计", "交互动效", "文案校对", "质量检查", "界面开发", "视觉评审"]) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name, avatar: "mascot:V" + (101 + bots.length), purpose: name, memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    const team = await api<BotGroup>("POST", "/api/bot-groups", { name: "界面设计组", memberIds: bots.slice(0, 6).map(b => b.id) });
    await page.getByTestId("nav-collapse").click();
    const button = page.locator(".bot-contact-rail [data-group-id]").first();
    await expect(button).toHaveAccessibleName(team.name);
    await button.hover();
    const orbit = page.getByRole("group", { name: team.name + " 成员星盘" });
    const nodes = orbit.locator(".bot-orbit-node");
    async function checkMembers(expected: StudioBot[]) {
      await expect(orbit.locator(".bot-orbit-top-title strong")).toHaveText(team.name);
      await expect(orbit.locator(".bot-orbit-top-title > span").last()).toHaveText(String(expected.length));
      await expect.poll(() => nodes.evaluateAll(items => items.map(item => {
        const img = item.querySelector("img");
        return [item.getAttribute("aria-label"), img?.src.match(/V\d{3}/)?.[0], !!img?.naturalWidth];
      }))).toEqual(expected.map(b => [b.name, b.avatar?.split(":")[1], true]));
    }
    await checkMembers(bots.slice(0, 6));
    await screenshot(app, "studio", "team-orbit-six", page);
    await page.keyboard.down("Alt");
    await expect(orbit.locator(".bot-orbit-alt-tag")).toHaveText(bots.slice(0, 6).map(bot => bot.name));
    await screenshot(app, "studio", "team-orbit-names", page);
    await page.keyboard.up("Alt");
    await nodes.last().hover();
    await expect(nodes.last().locator(".bot-orbit-alt-tag")).toHaveText("质量检查");
    await screenshot(app, "studio", "team-orbit-hover", page);
    await page.keyboard.press("Escape");
    await expect(orbit).toBeHidden();
    await button.hover();
    await checkMembers(bots.slice(0, 6));
    await api("PATCH", "/api/bot-groups/" + team.id, { memberIds: bots.slice(6).map(b => b.id) });
    await checkMembers(bots.slice(6));
    await screenshot(app, "studio", "team-orbit-duo", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "team-orbit-light", page);
    await page.mouse.move(620, 620);
    await expect(orbit).toBeHidden();
    await button.hover();
    await checkMembers(bots.slice(6));
    await nodes.last().click();
    await expect(orbit).toBeHidden();
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("视觉评审");
    await button.hover();
    await expect(orbit).toBeVisible();
    await button.click();
    await expect(orbit).toBeHidden();
    await expect(page.getByRole("textbox", { name: "团队消息" })).toBeVisible();
    await page.mouse.move(650, 500);
    await button.hover();
    await expect(orbit).toBeVisible();
    await page.mouse.down();
    await page.mouse.move(102, 455, { steps: 8 });
    await expect(orbit).toBeHidden();
    await expect(page.locator(".bot-drag-preview")).toContainText(team.name);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(button).toHaveAccessibleName(team.name);
  } finally { await studio.close(); }
});

test("team orbit switches teams, pages and filters members, and drags a member into favorites", async () => {
  const studio = await launchStudio();
  try {
    const { api, page, app } = studio;
    const bots: StudioBot[] = [];
    for (let i = 1; i <= 15; i++) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name: "评审助手" + String(i).padStart(2, "0"), avatar: "mascot:V" + (100 + i), purpose: "检查界面", memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    await api("POST", "/api/bot-groups", { name: "设计评审", memberIds: bots.map(b => b.id) });
    await api("POST", "/api/bot-groups", { name: "交互检查", memberIds: bots.slice(5, 8).map(b => b.id) });
    await page.getByTestId("nav-collapse").click();
    const contacts = page.getByTestId("nav-rail-contacts");
    const rail = page.locator(".bot-contact-rail");
    const team = rail.getByRole("button", { name: "设计评审" });
    const orbit = page.getByRole("group", { name: "设计评审 成员星盘" });
    const nodes = orbit.locator(".bot-orbit-node");
    const favorites = rail.locator(".nav-rail-bots [data-bot-id]");
    await contacts.click();
    await page.getByRole("button", { name: /^设为常用 · (设计评审|交互检查)$/ }).click();
    await team.hover();
    await page.waitForTimeout(240);
    await expect(orbit).toBeHidden();
    await page.keyboard.press("Escape");
    await rail.getByRole("button", { name: "交互检查" }).hover();
    await expect(page.locator(".bot-orbit-node")).toHaveCount(3);
    await team.hover();
    await expect(nodes).toHaveCount(13);
    await expect(page.locator(".bot-orbit-shell")).toHaveCount(1);
    await expect(orbit.locator(".bot-orbit-top-title > span").last()).toHaveText("15");
    await screenshot(app, "studio", "team-orbit-large", page);
    await page.keyboard.down("Alt");
    await expect(orbit.locator(".bot-orbit-alt-tag")).toHaveCount(13);
    await screenshot(app, "studio", "team-orbit-large-names", page);
    await page.keyboard.up("Alt");
    await orbit.getByRole("button", { name: "下一页外环成员" }).click();
    await expect(nodes).toHaveCount(7);
    await expect(nodes.last()).toHaveAccessibleName("评审助手15");
    await orbit.hover();
    await page.mouse.wheel(0, -140);
    await expect(nodes).toHaveCount(13);
    const search = orbit.getByRole("textbox");
    await search.fill("找不到");
    await expect(orbit.getByText("没有匹配的成员")).toBeVisible();
    await search.fill("助手15");
    await expect(nodes).toHaveCount(1);
    await expect(nodes.first()).toHaveAccessibleName("评审助手15");
    await expect(nodes.first().locator("img")).toHaveAttribute("src", /V115.*webp/);
    await screenshot(app, "studio", "team-orbit-filter", page);
    await expect(favorites).toHaveCount(4);
    await nodes.first().hover();
    await page.mouse.down();
    const r = (await favorites.first().boundingBox())!;
    await page.mouse.move(r.x + r.width / 2, r.y + 5, { steps: 10 });
    await expect(orbit).toBeHidden();
    await expect(favorites.first()).toHaveAttribute("data-contact-drop", "before");
    await screenshot(app, "studio", "team-orbit-drag", page);
    await page.mouse.up();
    await expect(favorites).toHaveCount(5);
    await expect(favorites.first()).toHaveAccessibleName("评审助手15");
    await screenshot(app, "studio", "team-orbit-pinned", page);
    await team.hover();
    await expect(nodes).toHaveCount(13);
    await expect(search).toHaveValue("");
    await nodes.first().click({ button: "right" });
    await expect(orbit).toBeHidden();
    await expect(page.getByRole("menuitem", { name: "机器人设置…" })).toBeVisible();
  } finally { await studio.close(); }
});
