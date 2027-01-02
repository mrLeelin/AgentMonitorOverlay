import { selectSettingsPage } from "../support/settings.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Session, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { startMockAnthropic, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { pickDraftProject } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// Stage 11 (S11-B): images and file references in the conversation — paste, drop from Explorer, the paperclip, how the
// transcript shows them. Real Codex app-server and the mock model, which says how many images it saw.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

async function openTask(s: Studio, dir: string, text = "hello") {
  // Start this attachment flow on a connected board. The initial snapshot gap has its own board-startup test.
  await expect(s.page.getByTestId("host-status")).toHaveText("Host 运行中", { timeout: 15_000 });
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const created = await s.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "附件", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text } });
  await s.page.locator(`[data-testid="task-card"][data-task-id="${created.task.id}"]`).click();
  await expect(s.page.getByTestId("task-title")).toHaveText("附件");
  await expect(lastAgent(s.page)).toContainText(`MOCK: ${text}`, { timeout: 30_000 });
  return { ws, ...created };
}

const composer = (page: Page) => page.getByLabel("输入消息");
const lastAgent = (page: Page) => page.getByTestId("msg-agent").last();

test("split badges distinguish task, topic, project, session and file in one message", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "外观皮肤" }).click();
  await page.getByTestId("skin-card-forest").click();
  await page.getByTestId("skin-save").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-link-style", "split-badge");
  const dir = studio.workspace("alpha");
  const { session } = await openTask(studio, dir);
  const file = join(dir, "error-context.md");
  writeFileSync(file, "# Test");
  const title = "请按主玩法联调计划梳理资源加载失败时的错误提示与恢复流程";
  const text = [
    `请核对 @MergeGame主玩法 和 @Merge服务器联调 的进度。\n项目 @JellybeanUnity ，参考 @${title} 和 【资源 1：error-context.md】。`,
    "提到的专题：\n- @Merge服务器联调：AMO 专题 tp-demo",
    `提到的项目：\n- @JellybeanUnity：AMO 项目 ws-demo，文件夹 ${dir}`,
    "提到的任务：\n- @MergeGame主玩法：AMO 任务 task-demo",
    `提到的会话：\n- @${title}：AMO 会话 s-demo，属于任务 task-demo`,
    `引用文件：\n- ${file}（说明：文中资源 1）`,
  ].join("\n\n");
  await studio.api("POST", `/api/sessions/${session.id}/messages`, { text });
  await expect(lastAgent(page)).toContainText("文中资源 1", { timeout: 30_000 });
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.locator(".amo-ref")).toHaveCount(5);
  expect(await bubble.locator(".amo-ref").first().evaluate(el => getComputedStyle(el, "::before").content)).toContain("任务");
  expect(await bubble.locator(".amo-ref").evaluateAll(els => els.map(el => el.getAttribute("data-ref-tag")))).toEqual(["任务", "专题", "项目", "会话", "文件"]);
  const link = bubble.locator('[data-ref-kind="session"]');
  await expect(link).toHaveAttribute("title", new RegExp(title));
  expect(await link.locator(".amo-ref-label").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await bubble.screenshot({ path: "screenshots/studio/skin-link-message.png" });
});

test("composer recalls commands and skills without executing on arrows", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const calls: string[] = [];
  await page.route("**/api/sessions/*/commands", route => {
    if (route.request().method() === "POST") calls.push(route.request().postDataJSON().name);
    return route.fulfill({ json: { commands: [{ name: "context", group: "runtime", description: "上下文" }, { name: "example-skill", group: "skill", description: "示例" }] } });
  });
  await openTask(studio, studio.workspace("alpha"));
  const field = composer(page);
  await field.pressSequentially("/con");
  await page.getByTestId("slash-menu").getByRole("option", { name: /context/ }).click();
  await expect.poll(() => calls.length).toBe(1);
  await field.fill("/context abc");
  await field.press("End");
  await field.press("Enter");
  await expect.poll(() => calls.length).toBe(2);
  await field.fill("使用 $example-skill 处理");
  await field.press("End");
  await field.press("Enter");
  await expect(lastAgent(page)).toContainText("使用 $example-skill 处理", { timeout: 30_000 });
  await expect(page.getByTestId("msg-user").last().locator('[data-ref-kind="skill"]')).toHaveText("$example-skill");
  const bubble = page.getByTestId("msg-user").last();
  const skill = bubble.getByRole("button", { name: "打开技能 example-skill" });
  await skill.click();
  await expect(page.getByText("这个技能未提供文件位置，暂时无法打开。")).toBeVisible();
  await field.focus();
  await field.press("ArrowUp");
  await expect(field.locator(".skill-token")).toHaveText("$example-skill");
  for (const expected of ["/context abc", "/context", "hello"]) {
    await field.press("ArrowUp");
    await expect(field).toHaveText(expected);
  }
  expect(calls).toEqual(["context", "context"]);
  const skillPath = join(studio.workspace("alpha"), "SKILL.md");
  writeFileSync(skillPath, "# 已发送消息技能测试\n");
  await page.route("**/api/sessions/*/commands", route => route.fulfill({ json: { commands: [{ name: "example-skill", group: "skill", description: "示例", skillPath }] } }));
  await field.fill("");
  await page.reload();
  await expect(page.getByTestId("task-card").first().or(field).first()).toBeVisible();
  if (!await field.isVisible()) await page.getByTestId("task-card").first().click();
  await expect(skill).toHaveText("$example-skill");
  await bubble.screenshot({ path: "screenshots/studio/sent-skill.png" });
  const opened = studio.app.waitForEvent("window");
  await skill.click();
  const viewer = await opened;
  await expect(viewer.getByTestId("viewer-name")).toHaveText("SKILL.md");
  await expect(viewer.locator(".fp-md")).toContainText("已发送消息技能测试");
});

test("composer restores bindings on a plain repeat of a previously linked message", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const { session } = await openTask(studio, studio.workspace("alpha"));
  const field = composer(page);
  const body = "@JellybeanUnity  123  @Merge服务器联调  @MergeGame主玩法  333";
  const refs = "提到的专题：\n- @Merge服务器联调：AMO 专题 tp-a\n\n提到的项目：\n- @JellybeanUnity：AMO 项目 ws-a，文件夹 E:\\Project\\Work\\JellybeanUnity（可以用 AMO 的 project_context 查看）\n\n提到的任务：\n- @MergeGame主玩法：AMO 任务 task-a（可用当前会话的 AMO 任务查询工具查看）";
  const path = `/api/sessions/${session.id}/messages`;
  await studio.api("POST", path, { text: body + "\n\n" + refs });
  await expect(lastAgent(page)).toContainText("提到的专题");
  await field.fill(body);
  await field.press("End");
  await field.press("Enter");
  await expect(lastAgent(page)).toHaveText("MOCK: " + body);
  await field.press("ArrowUp");
  await expect(field).toHaveText(body);
  await expect(field.locator(".mention-token")).toHaveText(["@JellybeanUnity", "@Merge服务器联调", "@MergeGame主玩法"]);
  await screenshot(studio.app, "studio", "history-plain-repeat", page);
  await page.reload();
  await expect(page.getByTestId("task-card").first().or(field).first()).toBeVisible();
  if (!await field.isVisible()) await page.getByTestId("task-card").first().click();
  await expect(field.locator(".mention-token")).toHaveCount(3);
  await field.press("Control+End");
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().includes(path));
  await field.press("Enter");
  expect((await posted).postDataJSON().text).toBe(body + "\n\n" + refs);
});

test("composer recalls project, topic and task bindings and resends each once", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const { session } = await openTask(studio, studio.workspace("alpha"), "第一条");
  const body = "@项目甲  123  @专题甲  @任务甲  333";
  const refs = "提到的专题：\n- @专题甲：AMO 专题 tp-a\n\n提到的项目：\n- @项目甲：AMO 项目 ws-a，文件夹 E:\\Project\\alpha（可以用 AMO 的 project_context 查看）\n\n提到的任务：\n- @任务甲：AMO 任务 task-a（可用当前会话的 AMO 任务查询工具查看）";
  const path = `/api/sessions/${session.id}/messages`;
  await studio.api("POST", path, { text: body + "\n\n" + refs });
  await expect(lastAgent(page)).toContainText("MOCK: @项目甲", { timeout: 30_000 });
  const field = composer(page);
  await field.press("ArrowUp");
  await expect(field).toHaveText(body);
  await expect(field.locator(".mention-token")).toHaveCount(3);
  await field.press("ArrowUp");
  await expect(field.locator(".mention-token")).toHaveCount(0);
  await field.press("ArrowDown");
  await expect(field.locator(".mention-token")).toHaveCount(3);
  await screenshot(studio.app, "studio", "composer-history-mentions", page);
  await page.keyboard.insertText("补充");
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().includes(path));
  await field.press("Enter");
  expect((await posted).postDataJSON().text).toBe(body + "补充\n\n" + refs);
});

test("composer recalls only the author's text and skips automatic context", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const { session } = await openTask(studio, studio.workspace("alpha"), "第一条");
  const send = async (text: string) => {
    await studio!.api("POST", `/api/sessions/${session.id}/messages`, { text });
    await expect(lastAgent(page)).toContainText(`MOCK: ${text.split("\n")[0]}`, { timeout: 30_000 });
  };
  await send("看看 @任务甲\n\n提到的任务：\n- @任务甲：task-a\n\n【AMO：你的任务有变化】\n- 更新");
  await send("【引用的批注】\n【批注1】针对你回复中的这段：\n> 引用\n我的批注：备注");
  const field = composer(page);
  await field.press("ArrowUp");
  await expect(field).toHaveText("看看 @任务甲");
  await field.press("ArrowUp");
  await expect(field).toHaveText("第一条");
  await field.press("ArrowDown");
  await field.press("ArrowDown");
  await expect(field).toHaveText("");
});

test("composer recalls inputs only when empty or browsing unedited history", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, studio.workspace("alpha"), "第一条");
  const field = composer(page);
  await field.fill("第二条");
  await field.press("Enter");
  await expect(lastAgent(page)).toContainText("MOCK: 第二条", { timeout: 30_000 });
  await field.fill("未发送的草稿");
  await field.press("ArrowUp");
  await expect(field).toHaveText("未发送的草稿");
  await field.fill("");
  for (const expected of ["第二条", "第一条", "第一条"]) {
    await field.press("ArrowUp");
    await expect(field).toHaveText(expected);
  }
  await field.press("ArrowDown");
  await expect(field).toHaveText("第二条");
  await screenshot(studio.app, "studio", "composer-history", page);
  await field.press("ArrowDown");
  await expect(field).toHaveText("");
  await field.press("ArrowUp");
  await page.keyboard.insertText("修改");
  for (const key of ["ArrowUp", "ArrowDown"]) {
    await field.press(key);
    await expect(field).toHaveText("第二条修改");
  }
  await field.press("End");
  await field.press("Shift+Enter");
  await page.keyboard.insertText("下一行");
  await field.press("ArrowUp");
  await expect(field).toContainText("下一行");
  await field.fill("");
  await field.press("ArrowUp");
  await expect(field).toHaveText("第二条");
});

/** Pastes an in-memory PNG into the composer (or `into`), the way Ctrl+V with a screenshot does. */
async function pasteImage(page: Page, name = "截图.png", into = composer(page)) {
  await into.evaluate(
    (el, { b64, name }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: "image/png" }));
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    { b64: TINY_PNG_BASE64, name },
  );
}

/**
 * Drops files from disk on the conversation, the way Explorer does: the files go through a file input first so that
 * they have a real path (Electron's webUtils reads it), then travel in a drop event's DataTransfer.
 */
async function dropFiles(page: Page, paths: string[]) {
  await page.evaluate(() => {
    const input = Object.assign(document.createElement("input"), { type: "file", multiple: true, id: "e2e-drop-source" });
    input.hidden = true;
    document.body.append(input);
  });
  await page.setInputFiles("#e2e-drop-source", paths);
  await page.evaluate(() => {
    const input = document.getElementById("e2e-drop-source") as HTMLInputElement;
    const dt = new DataTransfer();
    for (const f of input.files ?? []) dt.items.add(f);
    const target = document.querySelector('[data-testid="thread"]')!;
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    input.remove();
  });
}

test("third-party DeepSeek routes pasted screenshots automatically and saves an explicit backup only on request", async () => {
  const relay = await startMockAnthropic({ port: 47986, script: () => ({ kind: "text", text: "按钮文字被截断" }) });
  try {
    studio = await launchStudio({ dsh: true });
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("vision") });
    const backup = await studio.api<{ id: string }>("POST", "/api/channels", { kind: "dsh", label: "备用视觉服务", baseUrl: "https://vision.example/anthropic", key: "test-backup", models: ["deepseek-flash"] });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(settings, "模型与渠道");
    await settings.getByTestId("channel-add-dsh").click();
    const form = page.getByTestId("channel-dialog");
    await form.getByTestId("channel-label").fill("项目 DeepSeek");
    await form.getByTestId("channel-url").fill(relay.baseUrl);
    await form.getByTestId("channel-key").fill("test-only");
    await form.getByTestId("channel-models").fill("relay/deepseek-v4-pro\nrelay/deepseek-flash");
    const select = form.getByTestId("channel-vision-fallback");
    await expect(select).toHaveValue("");
    await expect(form.getByTestId("channel-vision-hint")).toContainText("不会发往其他渠道");
    await screenshot(app, "studio", "deepseek-vision-default", page);
    await select.selectOption(backup.id);
    await expect(form.getByTestId("channel-vision-hint")).toContainText("https://vision.example/anthropic");
    await screenshot(app, "studio", "deepseek-vision-consent", page);
    await form.getByTestId("channel-save").click();
    await expect(form).toHaveCount(0);
    await expect(settings.getByTestId("channel-page").getByTestId("channel-title")).toHaveText("项目 DeepSeek");
    await settings.getByTestId("channel-edit").click();
    await expect(select).toHaveValue(backup.id);
    await select.selectOption("");
    await form.getByTestId("channel-save").click();
    await expect(form).toHaveCount(0);
    await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
    const channel = (await studio.api<{ id: string; label: string; visionFallback?: unknown }[]>("GET", "/api/channels")).find((c) => c.label === "项目 DeepSeek")!;
    expect(channel.visionFallback).toBeUndefined();
    const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "截图验收", workspaceId: ws.id, firstSession: { profileId: channel.id, text: "准备看图" } });
    await page.getByTestId("task-card").filter({ hasText: "截图验收" }).click();
    await expect(lastAgent(page)).toContainText("准备看图");
    for (const [text, reply] of [["检查按钮", "按钮文字被截断"], ["直接看图", "1 张图 image/png"]] as const) {
      await composer(page).fill(text);
      await pasteImage(page);
      await expect(composer(page).locator(".resource-image")).toHaveAttribute("data-state", "ready");
      await composer(page).press("Enter");
      await expect(lastAgent(page)).toContainText(reply, { timeout: 20_000 });
      await expect(page.getByTestId("msg-user").last().getByTestId("msg-images").locator("img")).toHaveCount(1);
      if (text === "检查按钮") await studio.api("PATCH", `/api/sessions/${session.id}/options`, { model: "deepseek-official/relay/deepseek-flash" });
    }
    expect(relay.requests.map((req) => [req.body.model, req.images])).toEqual([["relay/deepseek-flash", 1]]);
  } finally { await relay.close(); }
});

test("pastes an image, sends it with the message, and shows it in the transcript", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, studio.workspace("alpha"));

  await composer(page).fill("这张图里是什么");
  await pasteImage(page);
  const thumb = composer(page).locator(".resource-image");
  await expect(thumb).toHaveCount(1);
  await expect(thumb).toHaveAttribute("data-state", "ready");
  // A second one, removed again with its ×.
  await pasteImage(page, "多余.png");
  await expect(thumb).toHaveCount(2);
  await page.getByRole("button", { name: /移除.*多余\.png/ }).click();
  await expect(thumb).toHaveCount(1);
  // Before sending, a click on the thumbnail shows it large (2026-10-25); Esc closes only that.
  await thumb.getByRole("button", { name: /^查看大图/ }).click();
  await expect(page.getByTestId("lightbox")).toBeVisible();
  await expect.poll(() => page.getByTestId("lightbox").locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await expect(thumb).toHaveCount(1);
  await screenshot(studio.app, "stage-11", "S11-B-01-composer-image", page);
  await composer(page).press("Enter");

  await expect(lastAgent(page)).toContainText("MOCK: 这张图里是什么【图片 1：截图.png】 [images: 1]", { timeout: 30_000 });
  await expect(thumb).toHaveCount(0);
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.getByTestId("msg-images").locator("img")).toHaveCount(1);
  // The thumbnail really loads from the Host (?token=).
  await expect.poll(() => bubble.locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1);
  await screenshot(studio.app, "stage-11", "S11-B-02-transcript-image", page);

  const opened = studio.app.waitForEvent("window");
  await bubble.getByTitle("查看大图").click();
  const viewer = await opened;
  await expect(viewer.getByTestId("file-preview-image")).toBeVisible();
  await expect.poll(() => viewer.getByTestId("file-preview-image").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await viewer.close();

  // An image alone, without text, can be sent too.
  await pasteImage(page);
  await expect(thumb).toHaveAttribute("data-state", "ready");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(lastAgent(page)).toContainText("[images: 1]", { timeout: 30_000 });
  await expect(page.getByTestId("msg-user").last().locator(".msg-text img")).toHaveCount(1);
});

test("pastes an image into the new-task page: it goes with the first sentence (2026-10-19)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "alpha");
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  const first = page.getByLabel("第一句话");
  await first.fill("这张图里是什么");
  await pasteImage(page, "截图.png", first);
  const thumb = first.locator(".resource-image");
  await expect(thumb).toHaveAttribute("data-state", "ready");
  await thumb.getByRole("button", { name: /查看大图.*截图\.png/ }).click();
  await expect(page.getByTestId("lightbox")).toBeVisible();
  await page.getByTestId("lightbox").click();
  await expect(page.getByTestId("lightbox")).toHaveCount(0);
  await expect(page.getByTestId("draft-file")).toBeEnabled();
  await screenshot(studio.app, "stage-18", "S18-newtask-image", page);
  await first.press("Enter");

  await expect(lastAgent(page)).toContainText("MOCK: 这张图里是什么【图片 1：截图.png】 [images: 1]", { timeout: 30_000 });
  await expect(page.getByTestId("msg-user").first().getByTestId("msg-images").locator("img")).toHaveCount(1);
  // The page is empty again for the next task.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(page.getByTestId("inline-resource")).toHaveCount(0);
});

for (const action of ["button", "Ctrl+Shift+Enter"] as const) {
  test(`files two images in 待办 via ${action} and sends them from the first session`, async () => {
    studio = await launchStudio();
    const { page } = studio;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "界面");
    await settings.getByLabel("放进待办快捷键").selectOption("ctrlShift");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "+ 新任务" }).click();
    const first = page.getByLabel("第一句话");
    const description = "比较这两张图，说明右侧的区别";
    await first.fill(description);
    await pasteImage(page, "参考.png", first);
    await expect(first.locator('.resource-image[data-state="ready"]')).toHaveCount(1);
    await pasteImage(page, "改稿.png", first);
    await expect(first.locator('.resource-image[data-state="ready"]')).toHaveCount(2);
    const reference = join(studio.workspace("references"), "对比说明.md");
    if (action === "Ctrl+Shift+Enter") {
      writeFileSync(reference, "# 对比说明\n");
      await page.getByTestId("draft-attach-input").setInputFiles(reference);
      await expect(first.locator(".resource-file")).toHaveAttribute("title", reference);
    }
    const file = page.getByTestId("draft-file");
    await expect(file).toBeEnabled();
    await expect(file).toContainText("Ctrl+Shift+Enter");
    if (action === "button") {
      await screenshot(studio.app, "studio", "newtask-todo-two-images", page);
      await file.click();
    } else {
      await first.press("Control+Shift+Enter");
    }

    const card = page.getByTestId("task-card").filter({ hasText: description });
    await expect(card).toBeVisible();
    const { tasks, sessions } = await studio.api<StateSnapshot>("GET", "/api/state");
    const task = tasks.find((candidate) => candidate.title.includes(description))!;
    expect(task.column).toBe("todo");
    expect(task.firstMessageAttachments).toHaveLength(2);
    expect(sessions.filter((session) => session.taskId === task.id)).toEqual([]);
    // The filed task must carry the images even after the original composer's upload cache is gone.
    await page.evaluate(() => localStorage.removeItem("amo.inlineImages"));
    await page.reload();
    await card.click();
    await expect(page.getByTestId("task-first-message")).toContainText(description);
    await page.getByRole("button", { name: "开始新会话" }).click();
    await expect(lastAgent(page)).toContainText(`MOCK: ${description}【图片 1：参考.png】【图片 2：改稿.png】`, { timeout: 30_000 });
    await expect(lastAgent(page)).toContainText("[images: 2]");
    if (action === "Ctrl+Shift+Enter") await expect(lastAgent(page)).toContainText(reference);
    const sentImages = page.getByTestId("msg-user").first().getByTestId("msg-images").locator("img");
    await expect(sentImages).toHaveCount(2);
    const sentIds = await sentImages.evaluateAll((images: HTMLImageElement[]) => images.map((image) => new URL(image.src).pathname.split("/").pop()));
    expect(sentIds).toEqual(task.firstMessageAttachments);
  });
}

for (const start of ["button", "Enter"] as const) {
  test(`starts a new task with only an image via ${start} (2026-11-06)`, async () => {
    studio = await launchStudio();
    const { page } = studio;
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await page.getByTestId("all-models").click();
    await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
    const first = page.getByLabel("第一句话");
    await first.fill(start === "button" ? "   " : "");
    await pasteImage(page, "截图.png", first);
    await expect(first.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    await expect(page.getByTestId("draft-start")).toBeEnabled();
    if (start === "button") await screenshot(studio.app, "studio", "newtask-image-only", page);
    if (start === "button") await page.getByTestId("draft-start").click();
    else await first.press("Enter");

    await expect(page.getByTestId("task-title")).toBeVisible();
    await expect(lastAgent(page)).toContainText("[images: 1]", { timeout: 30_000 });
    const bubble = page.getByTestId("msg-user").first();
    await expect(bubble.locator(".msg-text img")).toHaveCount(1);
    await expect(bubble.getByTestId("msg-images").locator("img")).toHaveCount(1);
    if (start === "button") await screenshot(studio.app, "studio", "newtask-image-only-sent", page);
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await expect(first).toHaveText("");
    await expect(page.getByTestId("inline-resource")).toHaveCount(0);
    // Empty input still cannot start, including after its last image is removed.
    await pasteImage(page, "多余.png", first);
    await page.getByRole("button", { name: /移除.*多余\.png/ }).click();
    await expect(page.getByTestId("draft-start")).toBeDisabled();
    await first.press("Enter");
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByTestId("task-title")).toHaveCount(0);
  });
}

test("an image-only new task waits for upload and refuses a failed image (2026-11-06)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const upload = new Promise<import("@playwright/test").Route>((resolve) => {
    void page.route("**/api/attachments?*", resolve);
  });
  await pasteImage(page, "截图.png", page.getByLabel("第一句话"));
  const route = await upload;
  await expect(page.getByTestId("inline-resource")).toHaveAttribute("data-state", "uploading");
  await expect(page.getByTestId("draft-file")).toBeDisabled();
  await page.getByTestId("draft-start").click();
  await expect(page.getByRole("alert")).toContainText("图片还在上传");
  await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "upload rejected" } }) });
  await expect(page.getByTestId("inline-resource")).toHaveAttribute("data-state", "failed");
  await expect(page.getByTestId("draft-file")).toBeDisabled();
  await page.getByLabel("第一句话").press("Enter");
  await expect(page.getByRole("alert")).toContainText("有图片上传失败");
  await expect(page.getByTestId("task-title")).toHaveCount(0);
});

test("drops an image and a file from disk: thumbnail, file reference, both in the transcript", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const dir = studio.workspace("alpha");
  const png = join(dir, "diagram.png");
  const doc = join(dir, "notes.md");
  writeFileSync(png, Buffer.from(TINY_PNG_BASE64, "base64"));
  writeFileSync(doc, "# notes\n");
  await openTask(studio, dir);

  await composer(page).fill("对照一下");
  await dropFiles(page, [png, doc]);
  await expect(composer(page).locator(".resource-image")).toHaveAttribute("data-state", "ready");
  const chip = composer(page).locator(".resource-file");
  await expect(chip).toContainText("notes.md");
  await expect(chip).toHaveAttribute("title", doc);
  await screenshot(studio.app, "stage-11", "S11-B-03-composer-drop", page);
  await composer(page).press("Enter");

  await expect(lastAgent(page)).toContainText("[images: 1]", { timeout: 30_000 });
  // The mock echoes the text it got: the reference block went to the model.
  await expect(lastAgent(page)).toContainText("引用文件：");
  await expect(lastAgent(page)).toContainText("notes.md");
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.locator(".msg-text")).toContainText("对照一下");
  await expect(bubble.locator(".msg-text img")).toHaveCount(1);
  await expect(bubble.getByTestId("msg-file")).toContainText("notes.md");
  await screenshot(studio.app, "stage-11", "S11-B-04-transcript-files", page);
});

test("@ offers tasks, sessions and recent files; 找文件… and Ctrl+P open the file selector", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const dir = studio.workspace("alpha");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore" });
  mkdirSync(join(dir, "src", "app"), { recursive: true });
  writeFileSync(join(dir, "src", "app", "main.ts"), "export {};\n");
  writeFileSync(join(dir, "src", "importer.py"), "import requests\n");
  writeFileSync(join(dir, "README.md"), "# alpha\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  writeFileSync(join(dir, "README.md"), "# alpha, changed\n");
  writeFileSync(join(dir, "src", "new_feature.ts"), "");
  const { task } = await openTask(studio, dir);
  await studio.api("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock", text: "摸底" });
  await page.getByTestId("session-row").filter({ hasText: "hello" }).click();

  const suggest = page.getByTestId("suggest");
  await composer(page).pressSequentially("@");
  await expect(suggest).toContainText("任务");
  await expect(suggest.getByRole("option", { name: /摸底/ })).toBeVisible();
  await expect(suggest).toContainText("最近改动的文件");
  await expect(suggest.getByRole("option", { name: /README\.md/ })).toBeVisible();
  await expect(suggest.getByRole("option", { name: /new_feature\.ts/ })).toBeVisible();
  await expect(suggest.getByRole("option").last()).toContainText("找文件…");
  await expect(suggest.getByText("AMO 扩展功能")).toHaveCount(0);
  await expect(suggest.getByRole("option", { name: /开子会话…|快速提交|提示词模板…/ })).toHaveCount(0);
  await screenshot(studio.app, "stage-11", "S11-B-05-at-menu", page);

  // A session keeps its name in the text; the message will say which session it is.
  await composer(page).pressSequentially("摸");
  await expect(suggest.getByRole("option").first()).toContainText("摸底");
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveText("@摸底 ");
  // A file becomes a reference chip, and its @ text goes away.
  await composer(page).pressSequentially("看 @");
  await suggest.getByRole("option", { name: /README\.md/ }).click();
  await expect(composer(page).locator(".resource-file")).toHaveAttribute("title", join(dir, "README.md"));
  await expect(composer(page)).toContainText("@摸底 看 ");
  // The picked name is coloured in the editor, alongside the inline file reference.
  const token = composer(page).locator(".mention-token");
  await expect(token).toHaveText("@摸底");
  expect(await token.evaluate((el) => getComputedStyle(el).color)).not.toBe(await composer(page).evaluate((el) => getComputedStyle(el).color));
  await expect(composer(page).locator(".resource-file")).toContainText("README.md");
  await screenshot(studio.app, "stage-18", "S18-mention-colour", page);

  // 找文件… opens the selector with what was typed after @.
  await composer(page).pressSequentially("@imp");
  await suggest.getByRole("option", { name: /找文件/ }).click();
  const picker = page.getByTestId("file-picker");
  await expect(picker.getByLabel("找文件")).toHaveValue("imp");
  await expect(picker.getByTestId("file-row").first()).toContainText("src/importer.py");
  await expect(picker.getByTestId("file-row").first().locator("mark")).toHaveText("imp");
  await screenshot(studio.app, "stage-11", "S11-B-06-file-picker", page);
  await picker.getByLabel("找文件").press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(composer(page).locator(".resource-file")).toHaveCount(2);

  // Ctrl+P: the whole list, narrowed as you type; arrows move, Esc closes.
  await composer(page).press("Control+p");
  await expect(picker.getByTestId("file-row")).toHaveCount(4);
  await expect(picker.getByTestId("file-row").first()).toHaveAttribute("aria-selected", "true");
  await picker.getByLabel("找文件").press("ArrowDown");
  await expect(picker.getByTestId("file-row").nth(1)).toHaveAttribute("aria-selected", "true");
  await picker.getByLabel("找文件").fill("app main");
  await expect(picker.getByTestId("file-row")).toHaveCount(1);
  await expect(picker.getByTestId("file-row").first()).toContainText("src/app/main.ts");
  await picker.getByLabel("找文件").press("Escape");
  await expect(picker).toHaveCount(0);

  await composer(page).press("Enter");
  await expect(lastAgent(page)).toContainText("AMO 会话", { timeout: 30_000 });
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.getByTestId("msg-file")).toHaveCount(2);
  await expect(bubble.getByTestId("msg-file").first()).toContainText("README.md");
  await expect(bubble.getByTestId("msg-file").last()).toContainText("importer.py");
});

test("@派工组 selects only the current message and can be recalled", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const lanes = [{ id: "worker", profileId: "codex-mock", model: null, behaviorIds: ["review"], isFallback: true }];
  await studio.api("PUT", "/api/settings", { routingConfig: {
    behaviors: [{ id: "review", key: "review", name: "代码审查", description: "检查变更和测试" }],
    groups: [{ id: "daily", name: "日常开发", lanes }, { id: "audit", name: "专项审查", lanes }], defaultGroupId: "daily",
  } });
  const { session } = await openTask(studio, studio.workspace("alpha"));
  await composer(page).pressSequentially("请开子会话复核代码 @派工组");
  const menu = page.getByTestId("suggest");
  await expect(menu.locator('[data-kind="routing"]')).toHaveCount(2);
  await expect(menu.getByRole("option", { name: /日常开发/ })).toContainText("默认");
  await screenshot(studio.app, "studio", "session-routing-menu", page);
  await menu.getByRole("option", { name: /专项审查/ }).click();
  const tag = "@派工组·专项审查";
  await composer(page).locator(".mention-token").click();
  await expect(page.getByRole("heading", { name: "模型分工" })).toBeVisible();
  await expect(page.getByRole("button", { name: "切换或管理派工组" })).toContainText("专项审查");
  await screenshot(studio.app, "studio", "routing-chip-settings", page);
  await page.keyboard.press("Escape");
  await expect(composer(page).locator(".mention-token")).toHaveText(tag);
  await page.reload();
  await expect(page.getByTestId("task-card").first().or(composer(page)).first()).toBeVisible();
  if (!await composer(page).isVisible()) await page.getByTestId("task-card").first().click();
  await expect(composer(page).locator(".mention-token")).toHaveText(tag);
  const post = () => page.waitForRequest(r => r.method() === "POST" && r.url().includes(`/api/sessions/${session.id}/messages`));
  const posted = post();
  await composer(page).press("Enter");
  const body = (await posted).postDataJSON();
  expect(body).not.toHaveProperty("subsessions");
  expect(body.text).toContain('子会话派工组（仅本条消息） "audit"');
  await expect(lastAgent(page)).toContainText("MOCK: 请开子会话复核代码", { timeout: 30_000 });
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.getByTestId("msg-mention")).toHaveText([tag]);
  await expect(bubble.getByTestId("msg-mention-brief")).toHaveText("AMO：已指定本条消息的子会话派工组");
  await screenshot(studio.app, "studio", "session-routing-sent", page);
  await composer(page).press("ArrowUp");
  await expect(composer(page).locator(".mention-token")).toHaveText(tag);
  const repeat = post();
  await composer(page).press("Enter");
  expect((await repeat).postDataJSON().text).toBe(body.text);
});

test("快速提交: from / or Ctrl+Shift+P, a choice of pushing too; the message tells how to commit, pull and merge", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const { session } = await openTask(studio, studio.workspace("alpha"));
  const dialog = page.getByTestId("quickcommit-dialog");
  await composer(page).pressSequentially("改完了 /");
  await expect(page.getByTestId("slash-menu").getByRole("option")).toHaveText([/快速提交/, /提示词模板…/, /goal/]);
  await composer(page).press("Tab");
  await expect(dialog).toBeVisible();
  // The first choice (no push) is the default; Esc puts nothing in.
  await expect(dialog.getByRole("radio").first()).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(composer(page)).toHaveText("改完了 ");

  await composer(page).press("Control+Shift+P");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("2");
  await expect(dialog.getByRole("radio").nth(1)).toBeChecked();
  await screenshot(studio.app, "stage-18", "S18-quick-commit", page);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(composer(page)).toHaveText("改完了 @快速提交 ");
  await expect(composer(page).locator(".mention-token")).toHaveText("@快速提交");
  await composer(page).press("Enter");
  await expect
    .poll(async () => (await studio!.api<Array<{ type: string; text?: string }>>("GET", `/api/sessions/${session.id}/items`)).filter((i) => i.type === "user").at(-1)?.text ?? "", { timeout: 15_000 })
    .toContain("「@快速提交」是人要你现在做的事");
  const sent = (await studio.api<Array<{ type: string; text?: string }>>("GET", `/api/sessions/${session.id}/items`)).filter((i) => i.type === "user").at(-1)!.text!;
  expect(sent).toContain("git push 到上游");
  // In the conversation (2026-10-28): 「@快速提交」 coloured as in the composer, the instructions behind a tag.
  const bubble = page.getByTestId("msg-user").last();
  await expect(bubble.getByTestId("msg-mention")).toHaveText("@快速提交");
  await expect(bubble.locator(".msg-text")).toHaveText("改完了 @快速提交");
  await expect(bubble.getByTestId("msg-mention-brief")).toHaveText("快速提交 · 提交、合并并推送");
  await expect(bubble.getByTestId("msg-mention-brief")).toHaveAttribute("title", /是人要你现在做的事/);
  await screenshot(studio.app, "stage-18", "S18-quick-commit-sent", page);
  await composer(page).press("ArrowUp");
  await expect(composer(page).locator(".mention-token")).toHaveText("@快速提交");
  await expect(page.getByTestId("commit-scope")).toContainText("并推送");
  await expect(page.getByTestId("commit-scope")).toContainText("本次仅保留文字");
  await screenshot(studio.app, "studio", "history-commit", page);
  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveText("hello");
  await composer(page).press("ArrowDown");
  await page.getByTestId("commit-scope").getByRole("button", { name: "重新选择" }).click();
  await expect(dialog.getByRole("radio").first()).toBeChecked();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("commit-scope")).toContainText("不推送");
  await expect(composer(page).locator(".mention-token")).toHaveCount(1);
  await composer(page).press("Control+a");
  await composer(page).evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "只是解释“@快速提交”四个字。");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(page.getByTestId("commit-scope")).toHaveCount(0);
  await expect(composer(page).locator(".mention-token")).toHaveCount(0);
  await composer(page).press("Enter");
  await expect.poll(async () => (await studio!.api<Array<{ type: string; text?: string }>>("GET", `/api/sessions/${session.id}/items`))
    .filter(i => i.type === "user").at(-1)?.text).toBe("只是解释“@快速提交”四个字。");
});
