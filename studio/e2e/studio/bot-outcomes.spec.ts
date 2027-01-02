import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { OutcomeGroup, OutcomePreview, Session, SessionItem, StateSnapshot, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { submitLegacyCommission } from "../support/legacy-commission.js";
import { project as gitProject } from "../support/bot-lead-local.js";

test("三个同名任务从查看器选用同路径的不同图片，项目中仍有三份独立原图与缩略图", async () => {
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const folder = studio.workspace("Images");
    const path = join(folder, "设计图.png");
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
    const originals = new Map<string, string>();
    for (const color of ["#af482e", "#156857", "#234678"]) {
      const png = await page.evaluate(fill => {
        const canvas = document.createElement("canvas");
        canvas.width = 480; canvas.height = 300;
        const context = canvas.getContext("2d")!;
        context.fillStyle = fill;
        context.fillRect(0, 0, canvas.width, canvas.height);
        return canvas.toDataURL();
      }, color);
      writeFileSync(path, Buffer.from(png.split(",")[1]!, "base64"));
      const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
        workspaceId: project.id, title: "同名设计", firstSession: { profileId: "codex-mock", text: "讨论设计" },
      });
      originals.set(task.id, png);
      const opened = studio.app.waitForEvent("window");
      await page.evaluate(target => (window as unknown as { amo: { openViewer(t: unknown): Promise<void> } }).amo.openViewer(target), { path, workspaceId: project.id, sessionId: session.id });
      const viewer = await opened;
      await viewer.getByRole("button", { name: "用这版", exact: true }).click();
      const modal = viewer.locator(".outcomes-modal");
      await expect(modal.locator(".outcome-picture")).toHaveAttribute("src", png);
      await modal.getByText("确认用这版").click();
      await expect(modal).toContainText("已选用");
      await viewer.close();
    }
    await page.getByTestId("scope-ws-Images").click();
    await page.getByRole("button", { name: "最近产出" }).click();
    const modal = page.locator(".outcomes-modal");
    await expect(modal.locator("article")).toHaveCount(3);
    for (const [id, png] of originals) {
      const row = modal.locator("article").filter({ hasText: id.slice(-8) });
      await expect.poll(() => row.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(280);
      await row.getByRole("button", { name: /我选用的版本/ }).click();
      await expect.poll(() => modal.locator(".outcome-picture").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(480);
      const saved = await modal.locator(".outcome-picture").evaluate((el: HTMLImageElement) => {
        const canvas = document.createElement("canvas");
        canvas.width = el.naturalWidth; canvas.height = el.naturalHeight;
        canvas.getContext("2d")!.drawImage(el, 0, 0);
        return canvas.toDataURL();
      });
      expect(saved).toBe(png);
      await modal.getByText("返回列表").click();
    }
    await screenshot(studio.app, "studio", "bot-outcome-images", page);
  } finally { await studio.close(); }
});

test("交付消息打开当时的正文，工位区分源文件、交付和选用版本，取消后可预览清理", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const dir = studio.workspace("Client");
    const path = join(dir, "guide.md");
    writeFileSync(path, "# 交付时的说明");
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "交付助手", purpose: "整理设计说明", profileId: "codex-mock", enabled: true, workspaceId: project.id, memory: "" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(page.getByRole("textbox", { name: "输入消息", exact: true })).toBeVisible();
    const payload = { summary: "[设计说明](guide.md)", verification: "已检查正文", acceptanceChecks: [{ criterion: "说明", status: "verified", detail: "可打开" }] };
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start", {
      workspaceId: project.id, title: "设计说明", text: "整理设计说明。", operationId: "test-outcome",
    });
    await submitLegacyCommission(studio, taskId, payload, true);
    const report = page.getByTestId("delivery-chat-card");
    await expect(page.getByRole("region", { name: "工作汇报" })).toHaveCount(0);
    await expect(report).toBeVisible({ timeout: 15000 });
    await expect(report).not.toContainText(/用这版|组合选稿/);
    writeFileSync(path, "# 当前的说明");
    await report.getByRole("button", { name: /查看交付/ }).click();
    const review = page.getByTestId("root-delivery-review-dialog");
    await expect(review.getByText("组合选稿")).toBeVisible();
    await review.getByText("用这版", { exact: true }).click();
    const modal = page.locator(".outcomes-modal");
    await expect(modal.locator("pre")).toContainText("交付时的说明");
    await modal.getByText("确认用这版").click();
    await expect(modal).toContainText("已选用");
    expect((await studio.api<StateSnapshot>("GET", "/api/state")).tasks.find(t => t.id === taskId)?.column).toBe("review");
    await modal.getByText("关闭").click();
    await review.getByRole("button", { name: "关闭", exact: true }).first().click();
    await page.getByRole("complementary", { name: bot.name + " 的 Bot 侧栏" }).getByRole("button", { name: "Bot 更多操作" }).click();
    await page.getByRole("menuitem", { name: "打开工位" }).click();
    await page.getByTestId("bot-action").getByRole("button", { name: "最近产出" }).click();
    await expect(modal.getByRole("button", { name: /最新交付/ })).toBeEnabled();
    await screenshot(app, "studio", "bot-outcome-station", page);
    await modal.getByRole("button", { name: /当前文件/ }).click();
    await expect(modal.locator("pre")).toContainText("当前的说明");
    await modal.getByText("返回列表").click();
    await modal.getByRole("button", { name: /我选用的版本/ }).click();
    await expect(modal.locator("pre")).toContainText("交付时的说明");
    await modal.getByText("取消选用", { exact: true }).click();
    await modal.getByText("确认取消选用").click();
    await expect(modal.getByRole("button", { name: /我选用的版本/ })).toBeDisabled();
    await modal.locator("summary").click();
    await modal.getByRole("button", { name: /曾选用/ }).click();
    await modal.getByText("清理快照").click();
    await expect(modal).toContainText("原文件保留");
    await modal.getByText("确认清理").click();
    await expect(modal).toContainText("已清理快照");
    await modal.getByRole("button", { name: /最新交付/ }).click();
    await expect(modal.locator("pre")).toContainText("交付时的说明");
  } finally { await studio.close(); }
});

test("选择 HTML 方案 F，覆盖文件并重启，换机器人继续时只使用已选画面和决定", async () => {
  const studio = await launchStudio();
  const folder = studio.workspace("Design");
  const path = join(folder, "背包.html");
  writeFileSync(join(folder, "variants.css"), "footer { height: 64px; }");
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="variants.css"><style>
    body{font:18px sans-serif;background:#172a42;color:white;padding:40px}button{padding:8px 18px;background:#294360;color:white;border:none;margin:4px;border-radius:6px}
    button[aria-selected=true]{background:#168779}main{font-size:46px;margin:48px 0;padding:36px;background:#234568;border-radius:15px}
    </style></head><body><h2>背包布局</h2><nav>${[..."ABCDEF"].map(x => '<button role="tab">方案 ' + x + '</button>').join("")}</nav>
    <main>请选择方案</main><footer>物品栏 · 底部高度 64</footer>
    <script>document.querySelectorAll("button").forEach(b=>b.onclick=()=>{document.querySelectorAll("button").forEach(c=>c.setAttribute("aria-selected",c===b));document.querySelector("main").textContent=b.textContent})</script></body></html>`;
  writeFileSync(path, html);
  let workspaceId: string, chosen: string, captureId: string, captureBytes: Buffer;
  try {
    const project = await gitProject(studio, "Design");
    workspaceId = project.id;
    const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { workspaceId, title: "背包设计", firstSession: { profileId: "codex-mock", text: "制作方案" } });
    await studio.api<StudioBot>("POST", "/api/bots", { name: "实现助手", purpose: "实现界面", memory: "", profileId: "codex-mock", workspaceId, enabled: true });
    const opened = studio.app.waitForEvent("window");
    await studio.page.evaluate(target => (window as unknown as { amo: { openViewer(t: unknown): Promise<void> } }).amo.openViewer(target), { path, workspaceId, sessionId: session.id });
    const viewer = await opened;
    const frame = viewer.frameLocator('[data-testid="viewer-html"]');
    await frame.getByRole("tab", { name: "方案 F" }).click();
    await expect(frame.locator("main")).toHaveText("方案 F");
    await expect(frame.locator("footer")).toHaveCSS("height", "64px");
    await viewer.getByRole("button", { name: "用这版", exact: true }).click();
    const modal = viewer.getByRole("dialog", { name: "产出与版本" });
    await expect(modal).toContainText("仅保留截图 · 方案 F");
    await modal.getByLabel("选择或否决理由").fill("顶部留白更合适");
    await modal.getByLabel("保持不变").fill("底部高度保持 64");
    await screenshot(studio.app, "studio", "bot-outcome-choice", viewer, "viewer");
    await modal.getByText("确认用这版").click();
    await expect(modal).toContainText("已选用");
    const list = await studio.api<OutcomeGroup[]>("POST", "/api/outcomes/list", { workspaceId });
    chosen = list[0]!.versions[0]!.id;
    expect(list[0]!.versions[0]).toMatchObject({ view: { tab: "方案 F", resources: ["variants.css"] }, selected: true });
    const saved = await studio.api<OutcomePreview>("POST", "/api/outcomes/preview", { taskId: list[0]!.taskId, versionId: chosen });
    captureId = saved.image!;
    const url = await modal.locator(".outcome-picture").getAttribute("src");
    captureBytes = Buffer.from(await viewer.evaluate(async src => {
      const blob = await (await fetch(src!)).blob();
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }, url));
    writeFileSync(path, "<html><body>已被新方案覆盖</body></html>");
    await viewer.close();
    await studio.page.keyboard.press("Control+k");
    await studio.page.getByText("全局搜索 · 全文、产出、决定与经验").click();
    const search = studio.page.locator(".ws-dialog");
    await search.getByPlaceholder("搜索旧要求、文件、交付或经验").fill("制作方案");
    await search.getByLabel("选用状态").selectOption("已选用");
    await search.getByLabel("搜索类型").selectOption({ label: "产出" });
    await expect(search.getByLabel("搜索类型")).toHaveValue("成果");
    await expect(search.locator(".ws-list button small")).toContainText("产出 ·");
    await search.locator(".ws-list button").click();
    await expect(search.locator("article")).toContainText("顶部留白更合适");
    await expect.poll(() => search.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await screenshot(studio.app, "studio", "work-search-f", studio.page);
    await search.getByText("← 返回搜索结果").click();
    await expect(search.locator(".ws-list button")).toHaveCount(1);
    await studio.api("POST", "/api/tasks/" + list[0]!.taskId + "/archive");
    await expect(search.locator(".ws-list button")).toHaveCount(0);
    await expect(search).toContainText("没有匹配项");
    await studio.api("POST", "/api/tasks/" + list[0]!.taskId + "/unarchive");
  } finally { await studio.close({ keepData: true }); }

  const next = await launchStudio({ root: studio.root });
  try {
    const { page, app } = next;
    await page.getByTestId("scope-ws-Design").click();
    await page.getByRole("button", { name: "最近产出" }).click();
    const modal = page.locator(".outcomes-modal");
    await expect(modal).toContainText("底部高度保持 64");
    await screenshot(app, "studio", "bot-outcome-list", page);
    await modal.getByRole("button", { name: /我选用的版本/ }).click();
    await expect(modal).toContainText("仅保留截图 · 方案 F");
    await expect(modal.locator(".outcome-picture")).toBeVisible();
    await modal.getByRole("button", { name: "继续修改" }).click();
    await modal.getByLabel("接收方").selectOption({ label: "新任务 · 实现助手" });
    await modal.getByLabel("只在原目录查看").check();
    await screenshot(app, "studio", "bot-outcome-access", page);
    await modal.getByLabel("本次补充").fill("仅调整按钮间距");
    await modal.getByText("预览发送内容").click();
    await expect(modal).toContainText("只读核对");
    await expect(modal).toContainText(chosen);
    await expect(modal).toContainText("顶部留白更合适");
    await expect(modal).not.toContainText("已被新方案覆盖");
    await screenshot(app, "studio", "bot-outcome-transfer", page);
    await modal.getByText("取消", { exact: true }).click();
    const state = () => next.api<StateSnapshot>("GET", "/api/state");
    expect((await state()).tasks.filter(t => t.title === "背包设计 · 继续修改")).toHaveLength(0);
    await modal.getByRole("button", { name: "继续修改" }).click();
    await modal.getByLabel("接收方").selectOption({ label: "新任务 · 实现助手" });
    await modal.getByLabel("本次补充").fill("仅调整按钮间距");
    await modal.getByText("预览发送内容").click();
    await expect(modal).toContainText("独立工作树，沿用机器人权限");
    await modal.getByText("确认发送").click();
    await expect(modal).toContainText("已交办给实现助手");
    const after = await state();
    const card = after.tasks.find(t => t.title === "背包设计 · 继续修改")!;
    const dest = after.sessions.find(s => s.taskId === card.id)!;
    expect(dest.cwd).toBeTruthy();
    expect(dest.cwd).not.toBe(folder);
    const items = await next.api<SessionItem[]>("GET", "/api/sessions/" + dest.id + "/items");
    const sent = items.find(i => i.type === "user");
    if (sent?.type !== "user") throw new Error("没有收到继续修改要求");
    expect(sent.text).toContain("方案 F");
    expect(sent.text).toContain("底部高度保持 64");
    expect(sent.text).toContain("仅调整按钮间距");
    expect(sent.images).toHaveLength(1);
    expect(sent.images![0]!.id).toBe(captureId);
    expect(readFileSync(sent.images![0]!.path).equals(captureBytes)).toBe(true);
  } finally { await next.close(); }
});
