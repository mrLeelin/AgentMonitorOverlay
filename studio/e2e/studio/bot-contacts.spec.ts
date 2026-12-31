import { expect, test, type Locator } from "@playwright/test";
import type { StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("contacts keep the same filtered list during drag, restore it on drop and support real favorites, folders and mentions", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const bots: StudioBot[] = [];
    for (let i = 0; i < 16; i++) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name: "设计助手" + String(i + 1).padStart(2, "0"), avatar: "mascot:V" + (101 + i), purpose: i % 2 ? "核对色彩" : "检查排版", memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    await api("POST", "/api/bot-groups", { name: "界面评审", memberIds: [bots[0]!.id, bots[13]!.id] });
    await page.getByTestId("nav-collapse").click();
    const trigger = page.getByTestId("nav-rail-contacts");
    const panel = page.getByRole("dialog", { name: "通讯录" });
    const bot = (name: string) => panel.getByRole("button", { name, exact: true });
    const rail = page.locator(".bot-contact-rail");
    const quick = rail.locator("[data-bot-id]");
    const search = page.getByRole("textbox", { name: "搜索通讯录" });
    const list = panel.locator(".contact-list");
    const scroll = () => list.evaluate(el => el.scrollTop);
    async function point(el: Locator, fraction = .5) {
      const r = (await el.boundingBox())!;
      await page.mouse.move(r.x + r.width / 2, r.y + r.height * fraction, { steps: 8 });
    }
    async function start(el: Locator) {
      await el.hover();
      await page.mouse.down();
    }
    await trigger.hover();
    await page.waitForTimeout(450);
    await expect(panel).toBeHidden();
    await trigger.click();
    await expect(bot("文件夹")).toHaveCount(0);
    await expect(bot("界面评审")).toContainText("团队 · 2 名成员");
    await expect(bot("界面评审").locator("img")).toHaveCount(2);
    await expect(bot("界面评审").locator("img").first()).toHaveAttribute("src", /V101.*webp/);
    await expect(bot("界面评审").locator("img").last()).toHaveAttribute("src", /V114.*webp/);
    await screenshot(app, "studio", "contacts-directory", page);
    await bot("设计助手01").click({ button: "right" });
    await page.getByRole("menuitem", { name: "标记为未读" }).click();
    await expect(rail.locator(".contact-count")).toHaveText("1");
    await rail.getByRole("button", { name: "未读会话 · 1" }).click();
    await expect(panel.locator(".contact-open")).toHaveCount(1);
    await expect(bot("设计助手01").locator("img")).toHaveAttribute("src", /V101.*webp/);
    await bot("设计助手01").click({ button: "right" });
    await page.getByRole("menuitem", { name: "标记为已读" }).click();
    await expect(rail.locator(".contact-count")).toHaveCount(0);
    await bot("机器人").click();
    for (const [name, description, image] of [["设计助手01", "检查排版", /V101.*webp/], ["设计助手14", "核对色彩", /V114.*webp/]] as const) {
      await search.fill(description);
      await expect(panel.locator(".contact-open")).toHaveCount(8);
      await expect(bot(name)).toContainText(description);
      await expect(bot(name).locator("img")).toHaveAttribute("src", image);
    }
    await search.fill("设计");
    const picked = bot("设计助手14");
    await picked.scrollIntoViewIfNeeded();
    await start(picked.locator("img"));
    const before = await scroll();
    expect(before).toBeGreaterThan(0);
    await screenshot(app, "studio", "contacts-drag-start", page);
    await point(quick.first(), .24);
    await expect(page.locator(".bot-contacts")).toHaveAttribute("data-away", "");
    await expect(quick.first()).toHaveAttribute("data-contact-drop", "before");
    await screenshot(app, "studio", "contacts-drag-away", page);
    await page.mouse.up();
    await expect(quick).toHaveCount(5);
    await expect(quick.first()).toHaveAccessibleName("设计助手14");
    await expect(panel).toBeVisible();
    await expect(search).toHaveValue("设计");
    await expect(bot("机器人")).toHaveAttribute("aria-pressed", "true");
    expect(await scroll()).toBe(before);
    await screenshot(app, "studio", "contacts-drag-restore", page);
    await start(bot("设计助手13"));
    await point(quick.first(), .2);
    await expect(page.locator(".bot-drag-preview small")).toContainText("松手放在上方");
    await screenshot(app, "studio", "contacts-limit-after", page);
    await page.mouse.up();
    await expect(quick).toHaveCount(6);
    await expect(quick.first()).toHaveAccessibleName("设计助手13");
    await expect(quick.first().locator("img")).toHaveAttribute("src", /V113.*webp/);
    await expect(quick.nth(1)).toHaveAccessibleName("设计助手14");
    await expect(bot("取消常用 · 设计助手13")).toHaveAttribute("aria-pressed", "true");
    await screenshot(app, "studio", "contacts-six-pinned", page);
    await bot("取消常用 · 设计助手13").click();
    await expect(quick).toHaveCount(5);
    await expect(quick.first()).toHaveAccessibleName("设计助手14");
    await start(picked);
    await page.mouse.move(700, 380, { steps: 6 });
    await expect(panel).toBeHidden();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(panel).toBeVisible();
    expect(await scroll()).toBe(before);
    await page.keyboard.press("Escape");
    await start(quick.first());
    await point(quick.nth(1), .8);
    await page.mouse.up();
    await expect(quick.nth(1)).toHaveAccessibleName("设计助手14");
    await page.reload();
    await expect(quick.nth(1)).toHaveAccessibleName("设计助手14");
    await page.keyboard.press("Control+Shift+k");
    await expect(search).toBeFocused();
    await bot("新建").click();
    await page.getByRole("menuitem", { name: "新建文件夹" }).click();
    const create = page.locator(".bot-folder-dialog");
    await create.getByRole("textbox").fill("视觉设计");
    await create.getByRole("button", { name: "创建", exact: true }).click();
    await expect(bot("文件夹")).toBeVisible();
    await page.keyboard.press("Escape");
    await start(quick.nth(1));
    await point(trigger);
    await expect(panel).toBeVisible();
    const folder = panel.locator(".contact-folder").filter({ hasText: "视觉设计" });
    await point(folder);
    await page.mouse.up();
    await expect(folder.locator("small")).toHaveText("1");
    await folder.click();
    await expect(picked).toBeVisible();
    await screenshot(app, "studio", "contacts-folder", page);
    await bot("团队").click();
    await bot("界面评审").click();
    await expect(panel).toBeHidden();
    const input = page.getByRole("textbox", { name: "团队消息" });
    await expect(input).toBeVisible();
    await trigger.click();
    await search.fill("设计助手14");
    await start(picked);
    await point(input);
    await expect(panel).toBeHidden();
    await page.mouse.up();
    await expect(panel).toBeVisible();
    await expect(input).toContainText("设计助手14");
    await expect(page.getByRole("button", { name: "回复对象：设计助手14" })).toBeVisible();
    await page.keyboard.press("Escape");
    await screenshot(app, "studio", "contacts-mention", page);
    await trigger.click();
    await search.fill("设计助手01");
    await search.press("Enter");
    await expect(panel).toBeHidden();
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("设计助手01");
    await trigger.click();
    await expect(bot("设计助手01").locator("img")).toHaveAttribute("src", /V101.*webp/);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "contacts-light", page);
    await page.locator(".topbar").click({ position: { x: 4, y: 4 } });
    await expect(panel).toBeHidden();
    await start(quick.nth(1));
    await page.mouse.move(100, 500, { steps: 5 });
    await point(page.locator("[data-contact-remove]"));
    await page.mouse.up();
    await expect(quick).toHaveCount(4);
    await trigger.click();
    await expect(bot("设计助手14")).toBeVisible();
    await expect(bot("设为常用 · 设计助手14")).toHaveAttribute("aria-pressed", "false");
    await bot("设为常用 · 设计助手14").click();
    await expect(quick.last()).toHaveAccessibleName("设计助手14");
  } finally { await studio.close(); }
});

test("unlimited favorites retain order and avatars across reload and scroll independently of contacts and unread", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const bots: StudioBot[] = [];
    for (let i = 1; i <= 24; i++) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name: "常用助手" + String(i).padStart(2, "0"), avatar: "mascot:V" + (100 + i), purpose: "核对界面", memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    await page.getByTestId("nav-collapse").click();
    const trigger = page.getByTestId("nav-rail-contacts");
    const panel = page.getByRole("dialog", { name: "通讯录" });
    const rail = page.getByRole("group", { name: "机器人聊天" });
    const quick = rail.locator("[data-bot-id]");
    const inbox = page.getByRole("button", { name: "未读会话 · 0" });
    const star = (name: string) => panel.getByRole("button", { name, exact: true });
    await trigger.click();
    await expect(panel.locator(".contact-open")).toHaveCount(bots.length);
    await expect(quick).toHaveCount(4);
    const order = await quick.evaluateAll(rows => rows.map(row => row.getAttribute("aria-label")!));
    for (const { name } of bots) {
      if (order.includes(name)) continue;
      await star("设为常用 · " + name).click();
      order.push(name);
    }
    async function checkFavorites() {
      await expect(quick).toHaveCount(order.length);
      await expect.poll(() => quick.evaluateAll(rows => rows.map(row => {
        const image = row.querySelector("img");
        return [row.getAttribute("aria-label"), image?.src.match(/V\d{3}/)?.[0], !!image?.naturalWidth];
      }))).toEqual(order.map(name => [name, "V" + (100 + Number(name.slice(-2))), true]));
    }
    await checkFavorites();
    await page.keyboard.press("Escape");
    await page.reload();
    await checkFavorites();
    await trigger.click();
    await expect(panel.locator(".contact-icon[aria-pressed=true]")).toHaveCount(24);
    await page.keyboard.press("Escape");
    await expect(quick.first()).toBeInViewport();
    await expect(quick.last()).not.toBeInViewport();
    const top = await trigger.boundingBox(), bottom = await inbox.boundingBox();
    await rail.hover();
    await page.keyboard.down("Alt");
    const labels = page.locator(".nav-rail-dock-pill.is-peek");
    await expect(labels.first()).toContainText(order[0]!);
    await screenshot(app, "studio", "contacts-unlimited-top", page);
    await page.mouse.wheel(0, 1500);
    await expect(quick.last()).toBeInViewport();
    await expect(quick.first()).not.toBeInViewport();
    await expect(labels.last()).toContainText(order.at(-1)!);
    await expect(labels.filter({ hasText: order[0]! })).toHaveCount(0);
    expect(await trigger.boundingBox()).toEqual(top);
    expect(await inbox.boundingBox()).toEqual(bottom);
    await expect(inbox).toBeInViewport();
    await expect(trigger).toBeInViewport();
    await screenshot(app, "studio", "contacts-unlimited-bottom", page);
    await page.keyboard.up("Alt");
    await quick.last().click();
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(order.at(-1)!);
    await quick.last().click({ button: "right" });
    await page.getByRole("menuitem", { name: "常用上移" }).click();
    order.splice(order.length - 2, 0, order.pop()!);
    await checkFavorites();
    await trigger.click();
    await star("取消常用 · " + order.pop()!).click();
    await checkFavorites();
    await page.reload();
    // 从机器人聊天刷新后会进入团队工位，先返回看板再核对窄栏。
    await page.getByRole("button", { name: "返回看板", exact: true }).click();
    await checkFavorites();
  } finally { await studio.close(); }
});

test("unlimited favorites keep teams and bots independent and respect manually emptied lists", async () => {
  const studio = await launchStudio();
  try {
    const { api, page } = studio;
    const bots: StudioBot[] = [];
    for (let i = 1; i <= 6; i++) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name: "队员" + i, avatar: "mascot:V" + (100 + i), purpose: "核对界面", memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    for (let i = 0; i < 3; i++) {
      await api("POST", "/api/bot-groups", { name: "评审组" + i, memberIds: bots.slice(i * 2, i * 2 + 2).map(bot => bot.id) });
    }
    await page.getByTestId("nav-collapse").click();
    const trigger = page.getByTestId("nav-rail-contacts");
    const panel = page.getByRole("dialog", { name: "通讯录" });
    const groups = page.locator(".bot-contact-rail [data-group-id]");
    const quick = page.locator(".bot-contact-rail [data-bot-id]");
    await trigger.click();
    await expect(groups).toHaveCount(1);
    const addTeam = panel.getByRole("button", { name: /^设为常用 · 评审组/ });
    await addTeam.first().click();
    await expect(groups).toHaveCount(2);
    await addTeam.last().click();
    await expect(groups).toHaveCount(3);
    await expect(addTeam).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /^取消常用 · 评审组/ })).toHaveCount(3);
    await screenshot(studio.app, "studio", "team-favorites-after", page);
    const addBot = panel.getByRole("button", { name: /^设为常用 · 队员/ });
    await addBot.first().click();
    await addBot.first().click();
    await expect(quick).toHaveCount(6);
    for (const bot of bots) await panel.getByRole("button", { name: "取消常用 · " + bot.name }).click();
    await expect(quick).toHaveCount(0);
    await page.reload();
    await expect(groups).toHaveCount(3);
    await expect(quick).toHaveCount(0);
    await trigger.click();
    await expect(addBot).toHaveCount(6);
    for (let i = 0; i < 3; i++) await panel.getByRole("button", { name: "取消常用 · 评审组" + i }).click();
    await expect(groups).toHaveCount(0);
    await page.reload();
    await trigger.click();
    await expect(addTeam).toHaveCount(3);
    await expect(groups).toHaveCount(0);
  } finally { await studio.close(); }
});

test("unlimited favorites support long team and bot lists, team drops, reordering and member orbits", async () => {
  const studio = await launchStudio();
  try {
    const { api, page, app } = studio;
    const bots: StudioBot[] = [];
    const names: string[] = [];
    for (let i = 1; i <= 18; i++) {
      bots.push(await api<StudioBot>("POST", "/api/bots", { name: "成员" + String(i).padStart(2, "0"), avatar: "mascot:V" + (100 + i), purpose: "核对界面", memory: "", workspaceId: null, profileId: "codex-mock", enabled: true }));
    }
    for (let i = 0; i < bots.length; i++) {
      const name = "设计组" + String(i + 1).padStart(2, "0");
      names.push(name);
      await api("POST", "/api/bot-groups", { name, memberIds: [bots[i]!.id, bots[(i + 1) % bots.length]!.id] });
    }
    await page.getByTestId("nav-collapse").click();
    const trigger = page.getByTestId("nav-rail-contacts");
    const inbox = page.locator("[data-contact-inbox]");
    const panel = page.getByRole("dialog", { name: "通讯录" });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const teams = page.getByRole("group", { name: "常用团队" });
    const groups = teams.locator("[data-group-id]");
    const quick = page.locator(".bot-contact-rail [data-bot-id]");
    await expect(groups).toHaveCount(1);
    const order = [(await groups.first().getAttribute("aria-label"))!];
    const rest = names.filter(name => name !== order[0]);
    async function checkTeams() {
      const target = order.map(name => {
        const i = names.indexOf(name);
        return [name, "V" + (101 + i), "V" + (101 + (i + 1) % bots.length)];
      });
      await expect.poll(() => groups.evaluateAll(rows => rows.map(row => [
        row.getAttribute("aria-label"),
        ...Array.from(row.querySelectorAll("img"), img => img.naturalWidth ? img.src.match(/V\d{3}/)?.[0] : null),
      ]))).toEqual(target);
    }
    async function dragBefore(source: Locator, target: Locator) {
      await source.hover();
      await page.mouse.down();
      const r = (await target.boundingBox())!;
      await page.mouse.move(r.x + r.width / 2, r.y + 6, { steps: 10 });
      await expect(target).toHaveAttribute("data-contact-drop", "before");
      await page.mouse.up();
    }
    await trigger.click();
    await button("团队").click();
    await button("设为常用 · " + rest[0]).click();
    order.push(rest[0]!);
    await dragBefore(button(rest[1]!), groups.first());
    order.unshift(rest[1]!);
    await checkTeams();
    await expect(button("取消常用 · " + rest[1])).toHaveAttribute("aria-pressed", "true");
    for (const name of rest.slice(2)) {
      await button("设为常用 · " + name).click();
      order.push(name);
    }
    await button("机器人").click();
    const addBot = panel.getByRole("button", { name: /^设为常用 · 成员/ });
    for (let i = 4; i < bots.length; i++) await addBot.first().click();
    await page.keyboard.press("Escape");
    await expect(quick).toHaveCount(18);
    await checkTeams();
    await dragBefore(groups.nth(1), groups.first());
    order.unshift(order.splice(1, 1)[0]!);
    await checkTeams();
    await page.reload();
    await checkTeams();
    await expect(quick).toHaveCount(18);
    await trigger.click();
    await button("团队").click();
    await expect(panel.locator(".contact-icon[aria-pressed=true]")).toHaveCount(18);
    await page.keyboard.press("Escape");
    await expect(groups.first()).toBeInViewport();
    await expect(groups.last()).not.toBeInViewport();
    await expect(quick.first()).toBeInViewport();
    const top = await trigger.boundingBox(), bottom = await inbox.boundingBox();
    await groups.first().hover();
    const orbit = page.locator("[data-team-orbit]");
    async function checkOrbit(name: string) {
      const start = names.indexOf(name);
      await expect(orbit).toHaveAccessibleName(name + " 成员星盘");
      await expect(orbit.locator(".bot-orbit-top-title > span").last()).toHaveText("2");
      const members = orbit.locator(".bot-orbit-node");
      await expect(members).toHaveCount(2);
      for (let j = 0; j < 2; j++) {
        const i = (start + j) % bots.length;
        await expect(members.nth(j)).toHaveAccessibleName(bots[i]!.name);
        await expect(members.nth(j).locator("img")).toHaveAttribute("src", new RegExp("V" + (101 + i) + ".*webp"));
      }
    }
    await checkOrbit(order[0]!);
    await page.keyboard.down("Alt");
    await screenshot(app, "studio", "team-favorites-top", page);
    await page.keyboard.up("Alt");
    await page.mouse.wheel(0, 1500);
    await expect(groups.last()).toBeInViewport();
    await expect(groups.first()).not.toBeInViewport();
    await expect(quick.first()).toBeInViewport();
    await groups.last().hover();
    await checkOrbit(order.at(-1)!);
    await page.keyboard.down("Alt");
    await screenshot(app, "studio", "team-favorites-bottom", page);
    await page.keyboard.up("Alt");
    await quick.first().hover();
    await expect(orbit).toBeHidden();
    await page.mouse.wheel(0, 1500);
    await expect(quick.last()).toBeInViewport();
    await expect(quick.first()).not.toBeInViewport();
    await expect(groups.last()).toBeInViewport();
    expect(await trigger.boundingBox()).toEqual(top);
    expect(await inbox.boundingBox()).toEqual(bottom);
    await groups.last().click({ button: "right" });
    await page.getByRole("menuitem", { name: "取消常用", exact: true }).click();
    order.pop();
    await checkTeams();
    await expect(quick).toHaveCount(18);
  } finally { await studio.close(); }
});
