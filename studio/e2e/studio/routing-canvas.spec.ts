import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import { DEFAULT_ROUTING_BEHAVIORS, type StudioSettings } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("派工画布缩放后移动卡片，分组记住位置，顺位单独保存", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  const config = () => studio.api<StudioSettings>("GET", "/api/settings").then(s => s.routingConfig);
  try {
    const behaviors = DEFAULT_ROUTING_BEHAVIORS;
    const lanes = ["quick", "review", "main"].map((id, i) => ({
      id, profileId: i === 1 ? "claude-mock" : "codex-mock", model: null, isFallback: i === 2,
      behaviorIds: behaviors.slice(i * 2, i * 2 + 2).map(b => b.id),
    }));
    await studio.api("PUT", "/api/settings", { routingConfig: { behaviors, defaultGroupId: "daily",
      groups: [{ id: "daily", name: "日常开发", lanes }, { id: "other", name: "专项排查", lanes: [lanes[2]] }] } });
    const original = await config();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "模型分工");
    const node = dialog.locator('.rg-node[data-id="quick"]');
    const grip = node.locator(".rg-lane-top .rg-grip");
    await expect(dialog.locator(".rg-wires path")).toHaveCount(behaviors.length);
    await screenshot(app, "studio", "routing-scatter-settings", page);
    await dialog.getByRole("button", { name: "展开画布" }).click();
    await dialog.getByRole("button", { name: "查看全部" }).click();
    await dialog.getByRole("button", { name: "缩小", exact: true }).click();
    // The settings dialog enters with a vertical translation. Measure after it settles.
    await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)).then(() => undefined));
    await grip.hover();
    const before = (await grip.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(before.x + before.width / 2 - 24, before.y + before.height / 2 + 38, { steps: 6 });
    await page.mouse.up();
    expect((await grip.boundingBox())!.y - before.y).toBeCloseTo(38, 0);
    expect(await config()).toEqual(original);
    const review = dialog.locator('.rg-node[data-id="review"]');
    const main = dialog.locator('.rg-node[data-id="main"]');
    await expect(main.locator(".rg-default")).toContainText("兜底");
    const a = (await node.boundingBox())!, b = (await review.boundingBox())!;
    await page.mouse.move(a.x + a.width - 6, a.y - 9);
    await page.mouse.down();
    await page.mouse.move(b.x + 60, b.y + 60, { steps: 6 });
    await expect(dialog.locator('.rg-node[data-selected=true]')).toHaveCount(2);
    await screenshot(app, "studio", "routing-marquee", page);
    await page.mouse.up();
    await expect(dialog.locator(".rg-marquee")).toHaveCount(0);
    await grip.hover();
    const handle = (await grip.boundingBox())!;
    const x = Math.round(handle.x + handle.width / 2), y = Math.round(handle.y + handle.height / 2);
    // Under load the last move may be coalesced. Only pointerup has the final coordinates.
    const dropLastMove = () => page.evaluate(() => window.addEventListener("pointermove", e => e.stopPropagation(), { capture: true, once: true }));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 12, y - 9, { steps: 3 });
    await dropLastMove();
    await page.mouse.move(x - 15, y - 12);
    await page.mouse.up();
    await expect.poll(async () => (await review.boundingBox())!.x - b.x).toBeCloseTo(-15, 0);
    expect((await node.boundingBox())!.y - a.y).toBeCloseTo(-12, 0);
    const c = (await main.boundingBox())!;
    await page.mouse.move(c.x + 30, c.y + 30);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(c.x + 46, c.y + 44, { steps: 4 });
    await dropLastMove();
    await page.mouse.move(c.x + 50, c.y + 48);
    await page.mouse.up({ button: "middle" });
    await expect.poll(async () => (await main.boundingBox())!.x - c.x).toBeCloseTo(20, 0);
    expect((await main.boundingBox())!.y - c.y).toBeCloseTo(18, 0);
    expect((await review.boundingBox())!.x - b.x).toBeCloseTo(5, 0);
    await screenshot(app, "studio", "routing-canvas", page);
    expect(await config()).toEqual(original);
    const offset = () => node.evaluate(n => (n.getBoundingClientRect().y - n.parentElement!.querySelector('[data-id="review"]')!.getBoundingClientRect().y) / n.getBoundingClientRect().width);
    const saved = await offset();
    await dialog.getByRole("button", { name: "切换或管理派工组" }).click();
    await dialog.locator(".rg-pill", { hasText: "专项排查" }).click();
    await dialog.getByRole("button", { name: "切换或管理派工组" }).click();
    await dialog.locator(".rg-pill", { hasText: "日常开发" }).click();
    await expect.poll(offset).toBeCloseTo(saved, 2);
    await node.locator(".rg-order select").selectOption("review");
    await expect.poll(async () => (await config()).groups[0]?.lanes[0]?.id).toBe("review");
    expect(await offset()).toBeCloseTo(saved, 2);
  } finally {
    await studio.close();
  }
});

test("散点连线区分自由摆放、改派、撤销布局与行为编辑", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  const config = () => studio.api<StudioSettings>("GET", "/api/settings").then(s => s.routingConfig);
  try {
    const behaviors = [...DEFAULT_ROUTING_BEHAVIORS,
      { id: "play", key: "test", name: "运行验收与复测", description: "复测关键流程" },
      { id: "draw", key: "ui", name: "界面实现与视觉还原", description: "还原设计稿" },
      { id: "perf", key: "perf", name: "性能分析与优化", description: "分析性能瓶颈" },
    ];
    const lanes = ["low", "medium", "high"].map((id, index) => ({
      id, profileId: "codex-mock", model: "mock-model", effort: id, isFallback: index === 2,
      behaviorIds: [["beh-code"], ["beh-refactor", "beh-review"], ["beh-plan", "beh-debug", "play", "draw", "perf"]][index]!,
    }));
    await studio.api("PUT", "/api/settings", { routingConfig: { behaviors, defaultGroupId: "free",
      groups: [{ id: "free", name: "省额度｜日常轻量，架构与疑难排错高推理", lanes }] } });
    const original = await config();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "模型分工");
    const chip = dialog.locator('[data-behavior="beh-quick"]');
    const low = dialog.locator('.rg-node[data-id="low"]');
    await expect(dialog.locator(".rg-wires path")).toHaveCount(9);
    await dialog.getByRole("button", { name: "展开画布" }).click();
    await expect(low.getByTestId("effort-label")).toHaveText("低");
    await page.mouse.move(0, 0);
    await screenshot(app, "studio", "routing-scatter-dark", page);
    await low.getByTestId("effort").click();
    await expect(low.getByRole("dialog", { name: "选择推理强度" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(low.getByRole("dialog", { name: "选择推理强度" })).toBeHidden();
    await expect(chip).toBeVisible();
    const start = (await chip.boundingBox())!;
    await chip.hover();
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2 + 14, start.y + start.height / 2 + 26, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await chip.boundingBox())!.y - start.y).toBeCloseTo(26, 0);
    expect(await config()).toEqual(original);
    await dialog.getByRole("button", { name: "撤销布局调整" }).click();
    await expect.poll(async () => (await chip.boundingBox())!.y).toBeCloseTo(start.y, 0);
    await chip.dragTo(low);
    await expect.poll(async () => (await config()).groups[0]?.lanes[0]?.behaviorIds).toContain("beh-quick");
    await expect(chip).not.toHaveClass(/rg-pool-chip/);
    await chip.click();
    await dialog.getByRole("button", { name: "移回公用行为池" }).click();
    await expect.poll(config).toEqual(original);
    await low.locator(".rg-model-btn").click();
    await expect(dialog.getByTestId("model-drawer")).toBeVisible();
    await dialog.getByRole("button", { name: "关闭模型选择" }).click();
    await low.getByRole("button", { name: "模型设置" }).click();
    await dialog.getByRole("button", { name: "设为兜底" }).click();
    await expect.poll(async () => (await config()).groups[0]?.lanes.filter(l => l.isFallback).map(l => l.id)).toEqual(["low"]);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await dialog.getByRole("button", { name: "收起画布" }).click();
    await page.mouse.move(0, 0);
    await screenshot(app, "studio", "routing-scatter-light", page);
  } finally {
    await studio.close();
  }
});
