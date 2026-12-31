import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { project as gitProject } from "../support/bot-lead-local.js";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { TINY_PNG_BASE64 } from "@amo-studio/testkit";
import type { BotWorkBoard, CanvasDoc, SessionItem, StateSnapshot, StudioBot, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

// 01.1 机器人委托完整保存与原卡重试 (2026-12-20): a 2409-character commission with one image fails before the first
// session starts; after a full Host restart over the same data dir the complete commission is recovered, the original
// card shows the real state, and a safe retry delivers the first message exactly once on the same card.

const longCommission = "核对库存页面的筛选、分页和导出。".repeat(151).slice(0, 2409);
const commissionTitle = longCommission.slice(0, 60);

test("a failed start keeps the full commission and a retry on the original card delivers it once", () => exerciseRecovery(false));
test("a missing image must be previewed and confirmed even with the same filename", () => exerciseRecovery(true));

async function exerciseRecovery(repair: boolean) {
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_FAIL_FIRST_SESSION: "1" } });
  const { page, app } = studio;
  const state = () => studio.api<StateSnapshot>("GET", "/api/state");
  let topicId: string;
  let imageId: string;
  try {
    const project = repair ? await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") }) : await gitProject(studio, "Jellybean");
    if (!repair) writeFileSync(join(project.path, "sample.txt"), "不要在原目录重试");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "页面助理", purpose: "核对界面并整理清单。", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    topicId = (await studio.api<{ id: string }>("POST", "/api/topics", { title: "库存界面", workspaceIds: [project.id] })).id;
    const readBoard = () => studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const composer = page.getByRole("textbox", { name: "输入消息", exact: true });
    await expect(composer).toBeVisible({ timeout: 10_000 });
    // Activate the assignment through the add menu, then pick the project in the assign chip.
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    const chip = page.getByRole("button", { name: "创建任务 · 选择专题或项目" });
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await chip.click();
    const picker = page.getByRole("dialog", { name: "创建任务" });
    await picker.getByRole("button", { name: /库存界面/ }).click();
    if (!repair) await page.getByRole("checkbox", { name: "创建独立工作树" }).check();
    await composer.fill(longCommission);
    await page.getByTestId("attach-input").setInputFiles({ name: "参考图.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
    await expect(page.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    await page.getByRole("button", { name: "发送并创建任务" }).click();
    // The card is filed, the first session fails: the work list shows the real state.
    await expect.poll(async () => (await readBoard()).cards.some(c => c.title === commissionTitle), { timeout: 15_000 }).toBe(true);
    await page.getByTestId("bot-tab-home").click();
    const work = page.getByRole("region", { name: "机器人工作清单" });
    await expect(work.getByText(commissionTitle, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(work.getByText("启动失败", { exact: true }).first()).toBeVisible();
    await work.getByText(commissionTitle, { exact: true }).click();
    await expect(work.getByRole("button", { name: "重试启动" })).toBeVisible();
    await expect(work.getByText(/委托图片 · 1 张/)).toBeVisible();
    if (!repair) await screenshot(app, "studio", "bot-work-recovery-failed", page);
    const failed = (await readBoard()).cards.find(c => c.title === commissionTitle);
    expect(failed).toMatchObject({ activity: "error", status: "启动失败", commission: { state: "failed", imageCount: 1 } });
    expect(failed?.origin).toBe("assigned");
    const original = await studio.api<{ attachments: string[] }>("GET", `/api/bots/${bot.id}/work/${failed!.taskId}/original`);
    imageId = original.attachments[0]!;
    expect(imageId).toMatch(/^att-[a-f0-9-]{36}$/);
    if (repair) unlinkSync(join(studio.dataDir, "attachments", imageId + ".png"));
    await expect(page.getByRole("article", { name: "工作卡 · " + commissionTitle })).toHaveCount(1);
    // Exactly one card, no execution sessions yet.
    const commissionTask = (await state()).tasks.filter(t => t.title === commissionTitle)[0]!;
    expect((await state()).tasks.filter(t => t.title === commissionTitle)).toHaveLength(1);
    expect((await state()).sessions.filter(s => s.taskId === commissionTask.id)).toHaveLength(0);
  } finally {
    await studio.close({ keepData: true });
  }

  // Host restart over the same data dir: the commission survives, the state is read from the task and its sessions.
  const studio2 = await launchStudio({ root: studio.root });
  const { page: page2, app: app2 } = studio2;
  const state2 = () => studio2.api<StateSnapshot>("GET", "/api/state");
  try {
    const bot = (await studio2.api<StudioBot[]>("GET", "/api/bots"))[0]!;
    const readBoard = () => studio2.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    await page2.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page2.getByTestId("bot-tab-home").click();
    const work = page2.getByRole("region", { name: "机器人工作清单" });
    await expect(work.getByText(commissionTitle, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(work.getByText("启动失败", { exact: true }).first()).toBeVisible();
    await work.getByText(commissionTitle, { exact: true }).click();
    await work.getByRole("button", { name: "查看原委托" }).click();
    await expect(work.locator(".commission-original > div")).toContainText(longCommission + "【图片 1：参考图.png】");
    if (!repair) {
      await expect(work.getByRole("img", { name: "委托图片 1" })).toBeAttached();
      await work.getByRole("button", { name: "收起原委托" }).click();
      await screenshot(app2, "studio", "bot-work-recovery-reloaded", page2);
    }
    const reloaded = (await readBoard()).cards.find(c => c.title === commissionTitle)!;
    expect(reloaded).toMatchObject({ commission: { state: "failed", imageCount: 1 } });
    const taskId = reloaded.taskId;
    // Retry on the original card: the Host checks the task, scope, attachments and sessions, then sends once.
    if (repair) {
      const confirm = work.getByRole("button", { name: "确认补图并在原卡重试" });
      await expect(confirm).toBeDisabled();
      await work.locator('input[type="file"]').setInputFiles({ name: "参考图.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
      await expect(confirm).toBeEnabled();
      await confirm.scrollIntoViewIfNeeded();
      await screenshot(app2, "studio", "bot-work-recovery-replace", page2);
      expect((await state2()).sessions.filter(x => x.taskId === taskId)).toHaveLength(0);
      await confirm.click();
    } else await work.getByRole("button", { name: "重试启动" }).click();
    await expect.poll(async () => (await readBoard()).cards.find(c => c.taskId === taskId)?.commission?.state, { timeout: 30_000 }).toBe("delivered");
    const sessions = () => state2().then(s => s.sessions.filter(x => x.taskId === taskId && !x.archivedAt));
    await expect.poll(async () => (await sessions()).length, { timeout: 30_000 }).toBe(1);
    const session = (await sessions())[0]!;
    if (!repair) {
      expect(session.cwd).toBeTruthy();
      expect(readFileSync(join(session.cwd!, "sample.txt"), "utf8")).toMatch(/^lark\r?\ntern/);
    }
    const items = await studio2.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    const input = items.find(i => i.type === "user" && !i.delivery);
    if (input?.type !== "user") throw new Error("未收到委托");
    expect(longCommission).toHaveLength(2409);
    expect(input?.text).toBe(longCommission + "【图片 1：参考图.png】");
    if (repair) {
      const original = await studio2.api<{ attachments: string[] }>("GET", `/api/bots/${bot.id}/work/${taskId}/original`);
      expect(original.attachments).toHaveLength(1);
      expect(original.attachments[0]).not.toBe(imageId);
      expect(input.images?.map(image => image.id)).toEqual(original.attachments);
      return;
    }
    expect(input.images?.map(image => image.id)).toEqual([imageId]);
    // Only one card and one delivered input ever: retrying again reports delivered without sending.
    expect((await state2()).tasks.filter(t => t.title === commissionTitle)).toHaveLength(1);
    const retryAgain = await studio2.api<{ taskId: string; state: string; status?: string }>("POST", `/api/bots/${bot.id}/work/retry`, { taskId });
    expect(retryAgain).toMatchObject({ taskId, state: "delivered" });
    await expect.poll(async () => (await sessions()).length).toBe(1);
    expect((await studio2.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`)).filter(i => i.type === "user" && !i.delivery)).toHaveLength(1);
    await screenshot(app2, "studio", "bot-work-recovery-retried", page2);
    await expect.poll(async () => (await sessions())[0]?.status).toBe("idle");
    const post = { items: [{ title: "库存筛选", body: "确认原委托中的筛选范围。" }] };
    await studio2.api("POST", `/api/sessions/${session.id}/messages`, { text: `[[mcp: canvas_items_post ${JSON.stringify(post)}]]` });
    const review = async () => (await studio2.api<CanvasDoc>("GET", `/api/topics/${topicId}/canvas`)).nodes.find(n => n.kind === "item");
    await expect.poll(async () => (await review())?.title).toBe("库存筛选");
    await page2.getByTestId("scope-topic-库存界面").click();
    await page2.getByRole("button", { name: "画布", exact: true }).click();
    await page2.getByTestId("canvas-item").filter({ hasText: "库存筛选" }).click();
    await page2.getByTestId("item-discuss").click();
    await expect.poll(async () => (await review())?.threads?.length).toBe(1);
    const discussion = (await review())!.threads![0]!;
    expect((await sessions()).find(s => s.id === discussion)?.taskId).toBe(taskId);
    const follow = "核对库存筛选和分页能否一起使用。";
    const reply = page2.getByRole("textbox", { name: "输入消息", exact: true });
    await reply.fill(follow);
    await reply.press("Enter");
    await expect.poll(async () => (await studio2.api<SessionItem[]>("GET", `/api/sessions/${discussion}/items`))
      .filter(i => i.type === "user" && !i.delivery && i.text === follow)).toHaveLength(1);
    await screenshot(app2, "studio", "bot-work-recovery-followup", page2);
  } finally {
    await studio2.close();
  }
}
