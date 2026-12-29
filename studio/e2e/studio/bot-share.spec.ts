import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DutyState, StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

async function startImport(page: Page) {
  await page.getByRole("button", { name: "新建机器人", exact: true }).click();
  await page.getByRole("menuitem", { name: "导入机器人…" }).click();
}

test("Bot share downloads an independent copy and previews an offline link before saving", async () => {
  const studio = await launchStudio();
  const { page, app, api, root } = studio;
  try {
    const original = await api<StudioBot>("POST", "/api/bots", { name: "发布复核", purpose: "检查发布说明和测试记录。", memory: "先检查回归，再检查文案。",
      profileId: "codex-mock", model: "mock-model", avatar: "mascot:A1", workspaceId: null, enabled: true, permission: "workspace-write",
      skills: [{ id: "local-path", name: "review", source: "global", label: "文档" }, { id: "original-id", name: "capture", source: "project", label: "原项目" }] });
    await api("POST", "/api/duty/items", { title: "每日复核", enabled: false, schedule: { daily: "16:00" }, action: { kind: "bot", botId: original.id, prompt: "整理今天的发布记录。" } });
    await page.getByTestId("bots-nav").getByRole("button", { name: original.name, exact: true }).click();
    await page.getByRole("button", { name: "Bot 更多操作" }).click();
    await page.getByRole("menuitem", { name: /分享 Bot/ }).click();
    const share = page.getByRole("dialog", { name: "分享 Bot" });
    await expect(share.getByLabel(/包含长期记忆/)).not.toBeChecked();
    await expect(share.getByLabel(/包含巡视指令/)).not.toBeChecked();
    const path = join(root, "export.amo-bot.json");
    await app.evaluate(({ session }, path) => {
      session.defaultSession.once("will-download", (_event, item) => { item.setSavePath(path); });
    }, path);
    await share.getByRole("button", { name: "下载分享包" }).click();
    await expect.poll(() => existsSync(path)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("local-path");
    expect(text).not.toContain(original.memory);
    expect(text).not.toContain("workspace-write");
    expect(JSON.parse(text).patrols).toEqual([]);
    await share.getByLabel(/包含长期记忆/).check();
    await share.getByLabel("本次分享的长期记忆").fill("已核对的经验。");
    await share.getByLabel(/职责 · 仅修改此次分享/).fill("仅复核发布说明。");
    await share.getByLabel(/包含巡视指令/).check();
    await share.getByText(/每日复核/).click();
    await share.getByRole("button", { name: "复制离线链接" }).click();
    await expect(share.getByRole("status")).toContainText("已复制离线链接");
    await expect(share.getByText("整理今天的发布记录。")).toBeVisible();
    await screenshot(app, "studio", "bot-share-export", page);
    const copied = await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied?.at(-1));
    expect(copied).toMatch(/^amo-bot:/);
    await share.getByRole("button", { name: "关闭" }).click();
    await page.route("**/api/bot-skills/catalog", route => route.fulfill({ json: { skills: [
      { name: "review", source: "global", id: "receiver-id", label: "本机", path: "SKILL.md", description: "" },
    ] } }));
    await startImport(page);
    const file = page.getByLabel("本机文件");
    await file.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{}") });
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("AMO");
    await file.setInputFiles(path);
    const draft = page.getByRole("dialog", { name: "新建机器人" });
    await expect(draft.getByLabel("名称")).toHaveValue("发布复核 (2)");
    await expect(draft.getByLabel("记忆")).toHaveValue("");
    await expect(draft.getByLabel("职责")).toHaveValue(original.purpose);
    await draft.getByRole("button", { name: "取消" }).click();
    await startImport(page);
    await page.getByLabel("分享链接").fill(copied!);
    await page.getByRole("dialog").getByRole("button", { name: "继续" }).click();
    await expect(draft.getByLabel("记忆")).toHaveValue("已核对的经验。");
    await expect(draft.getByLabel("职责")).toHaveValue("仅复核发布说明。");
    await expect(draft.getByText(/将添加.*review/)).toBeVisible();
    await expect(draft.getByText(/跳过.*capture/)).toBeVisible();
    expect(await api<StudioBot[]>("GET", "/api/bots")).toHaveLength(1);
    await draft.getByLabel(/导入 1 项巡视/).check();
    // A package preview has no source switch. Cancelling and reopening must start a fresh import.
    await expect(draft.getByLabel("本机文件")).toHaveCount(0);
    await expect(draft.getByRole("button", {name:"模板",exact:true})).toHaveCount(0);
    await draft.getByRole("button", {name:"取消"}).click();
    await startImport(page);
    await file.setInputFiles({name:"SOUL.md", mimeType:"text/markdown", buffer: Buffer.from("只检查日志。")});
    await page.getByRole("dialog").getByRole("button", {name:"继续"}).click();
    await expect(draft.getByLabel("职责")).toHaveValue("只检查日志。");
    await expect(draft.getByLabel("记忆")).toHaveValue("");
    await expect(draft.getByText(/将添加.*review/)).toHaveCount(0);
    await expect(draft.getByLabel(/导入 1 项巡视/)).toHaveCount(0);
    await draft.getByRole("button", {name:"取消"}).click();
    await startImport(page);
    await page.getByLabel("分享链接").fill(copied!);
    await page.getByRole("dialog").getByRole("button", {name:"继续"}).click();
    await expect(draft.getByLabel(/导入 1 项巡视/)).not.toBeChecked();
    await draft.getByLabel(/导入 1 项巡视/).check();
    await draft.getByRole("button", { name: "创建", exact: true }).scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "bot-share-import", page);
    await draft.getByRole("button", { name: "创建", exact: true }).click();
    await expect(draft).toBeHidden();
    const bots = await api<StudioBot[]>("GET", "/api/bots");
    expect(bots).toHaveLength(2);
    const copy = bots.find(bot => bot.id !== original.id)!;
    expect(bots.find(bot => bot.id === original.id)).toMatchObject({ memory: original.memory, purpose: original.purpose });
    expect(copy).toMatchObject({ name: "发布复核 (2)", avatar: original.avatar, memory: "已核对的经验。", purpose: "仅复核发布说明。",
      model: "mock-model", permission: "read-only", workspaceId: null, preferences: { allowPlaneIntake: false, allowPeerCollaboration: true },
      skills: [{ name: "review", id: "receiver-id" }] });
    const duty = await api<DutyState>("GET", "/api/duty");
    expect(duty.items.find(i => i.action.kind === "bot" && i.action.botId === copy.id && !i.action.job)).toMatchObject({
      title: "每日复核", enabled: false, schedule: { daily: "16:00" }, action: { prompt: "整理今天的发布记录。" },
    });
  } finally { await studio.close(); }
});
