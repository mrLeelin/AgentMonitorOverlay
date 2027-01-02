import { expect, test, type Page } from "@playwright/test";
import type { ReviewBoardState, SessionItem, StateSnapshot, StudioBot, Task, TaskWorkflow, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, studioRoot } from "../support/studio.js";
import { submitLegacyCommission } from "../support/legacy-commission.js";

async function design(page: Page, name: string, height = 350) {
  const png = await page.evaluate(({ name, height }) => {
    const c = document.createElement("canvas");
    c.width = 320; c.height = height;
    const g = c.getContext("2d")!;
    const rect = (x: number, y: number, w: number, h: number, fill: string) => { g.fillStyle = fill; g.fillRect(x, y, w, h); };
    const text = (s: string, x: number, y: number, size: number) => { g.font = "bold " + size + "px sans-serif"; g.fillStyle = "#e4edf6"; g.fillText(s, x, y); };
    rect(0, 0, 320, height, "#132234");
    rect(0, 0, 320, 66, name === "基准" ? "#253b53" : "#21646c");
    text("旅行背包", 22, 41, 19); text(name, 225, 40, 13);
    for (let i = 0; i < 4; i++) {
      rect(20 + i * 72, 94, 62, 68, "#263d59");
      text(["绳索", "帐篷", "水壶", "指南针"][i]!, 28 + i * 72, 135, 13);
    }
    rect(90, 193, 140, 43, name === "方案 C" ? "#297d77" : "#31578c"); text("整理物品", 126, 219, 15);
    const foot = name === "新版" ? 95 : 64;
    rect(0, height - foot, 320, foot, name === "新版" ? "#266e69" : "#284461"); text("已用  4 / 24", 21, height - 24, 15);
    return c.toDataURL().split(",")[1]!;
  }, { name, height });
  return { name: name + ".png", mimeType: "image/png", buffer: Buffer.from(png, "base64") };
}

test("组合选稿从 A、C 和基准取三处，原卡重交后只退回底部，异尺寸不能通过", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Client") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "设计助手", purpose: "背包改稿", enabled: true, profileId: "codex-mock", workspaceId: project.id, memory: "" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const payload = { summary: "背包四套方案", verification: "已核对", acceptanceChecks: [{ criterion: "正常窗口", status: "verified", detail: "已截图" }] };
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start", {
      workspaceId: project.id, title: "背包改稿", text: "提交四套背包方案。", operationId: "design",
    });
    await submitLegacyCommission(studio, taskId, payload, true);
    const report = page.getByTestId("delivery-chat-card");
    const review = page.getByTestId("root-delivery-review-dialog");
    const open = async () => {
      await report.getByRole("button",{name:/查看交付/}).click({timeout:15000});
      await review.getByRole("button",{name:"组合选稿",exact:true}).click();
    };
    const modal = page.locator(".rb-visual");
    await open();
    const upload = modal.locator("input[type=file]");
    await upload.setInputFiles(await Promise.all(["基准", "方案 A", "方案 C"].map(name => design(page, name))));
    const candidate = modal.getByLabel("候选版本");
    await expect(candidate.locator("option")).toHaveCount(3);
    const select = async (index: number) => {
      await candidate.selectOption({ index });
      await expect.poll(() => candidate.evaluate((e: HTMLSelectElement) => e.selectedIndex)).toBe(index);
      await expect(candidate).toBeEnabled();
    };
    async function draw(pane: number, rect: number[], role: string, note: string, result: string) {
      const box = (await modal.locator(".rb-photo").nth(pane).boundingBox())!;
      await page.mouse.move(box.x + rect[0]!, box.y + rect[1]!);
      await page.mouse.down();
      await page.mouse.move(box.x + rect[2]!, box.y + rect[3]!, { steps: 4 });
      await page.mouse.up();
      await modal.getByLabel("区域用途").selectOption(role);
      await modal.getByLabel("区域批注").fill(note);
      await modal.getByLabel("期待结果").fill(result);
      await modal.getByText("保存批注").click();
      await expect(modal.locator(".rb-editor")).toHaveCount(0);
    }
    await select(1);
    await draw(1, [8, 6, 308, 61], "adopt", "顶部采用 A", "使用青色顶栏");
    await select(2);
    await draw(1, [85, 188, 234, 242], "refer", "按钮参考 C", "沿用按钮配色");
    await draw(0, [5, 286, 315, 348], "keep", "底部保持原样", "高度保持 64");
    await screenshot(app, "studio", "review-board-combine", page);
    await modal.getByText("滑动对比").click();
    await expect(modal.getByLabel("对比分界")).toBeVisible();
    await modal.getByRole("button", { name: "并排" }).click();
    for (const n of [1, 2, 3]) await modal.getByLabel("退回第 " + n + " 条").check();
    await modal.getByText("预览退回").click();
    await expect(modal.locator("pre")).toContainText("高度保持 64");
    await expect(modal.locator(".rb-send img")).toHaveCount(3);
    await screenshot(app, "studio", "review-board-send", page);
    await modal.getByText("确认退回").click();
    await expect(modal).toContainText("原卡已退回");
    await modal.getByText("关闭", { exact: true }).click();
    await review.getByRole("button",{name:"关闭",exact:true}).first().click();
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const session = state.sessions.find(s => s.taskId === taskId)!;
    const attachments = async () => (await studio.api<SessionItem[]>("GET", "/api/sessions/" + session.id + "/items"))
      .flatMap(item => item.type === "user" && item.text.includes("【用户退回交付】") ? [item.images?.map(i => i.id)] : []);
    await expect.poll(async () => (await attachments()).map(a => a?.length)).toEqual([3]);
    await expect.poll(async () => (await studio.api<SessionItem[]>("GET", "/api/sessions/" + session.id + "/items"))
      .filter(i => i.type === "turn" && i.state === "completed").length).toBeGreaterThanOrEqual(2);
    const next = await studio.api<{id:string}>("POST", "/api/tasks/" + taskId + "/workflow/submit", { sessionId: session.id, ...payload, summary: "新版背包" });
    await expect(report).toHaveAttribute("data-result-id",next.id);
    await open();
    await expect(modal.locator("article")).toHaveCount(3);
    await upload.setInputFiles([await design(page, "新版"), await design(page, "异尺寸", 300)]);
    await expect(candidate.locator("option")).toHaveCount(5);
    await expect(modal.getByLabel("复验第 3 条").locator('option[value="done"]')).toBeDisabled();
    const load = () => studio.api<ReviewBoardState>("POST", "/api/workspaces/" + project.id + "/visual-review", { taskId });
    const mismatch = await load();
    const post = (state: ReviewBoardState) => studio.api("POST", "/api/workspaces/" + project.id + "/visual-review", { taskId, revision: state.revision, board: state.board });
    mismatch.board.regions[2]!.checks[mismatch.board.candidate] = "done";
    await expect(post(mismatch)).rejects.toThrow(/尺寸不同/);
    await select(3);
    for (const n of [1, 2, 3]) {
      await modal.getByLabel("复验第 " + n + " 条").selectOption(n === 3 ? "different" : "done");
      await expect(modal.getByLabel("复验第 " + n + " 条")).toBeEnabled();
    }
    await expect(post(mismatch)).rejects.toThrow(/另一个窗口/);
    await draw(1, [6, 287, 302, 342], "adopt", "改高底栏", "下方改为 95");
    await modal.getByLabel("退回第 3 条").check();
    await modal.getByLabel("退回第 4 条").check();
    await expect(modal.getByText("预览退回")).toBeEnabled();
    await modal.getByText("预览退回").click();
    await expect(modal.locator(".rb-send .rb-warn")).toContainText("第 3、4 条");
    await expect(modal.locator("pre")).toContainText("高度保持 64");
    await expect(modal.locator("pre")).toContainText("下方改为 95");
    await modal.getByRole("button",{name:"取消",exact:true}).click();
    const conflict = await load();
    const preview = (numbers: number[], token?: string, resultId = conflict.pending) => studio.api<{token:string;returned:boolean}>("POST", "/api/workspaces/" + project.id + "/visual-return", {
      taskId, revision: conflict.revision, resultId, regionIds: numbers.map(n => conflict.board.regions[n - 1]!.id), preview: token,
    });
    const pair = await preview([3,4]);
    expect(pair.returned).toBe(false);
    await expect(preview([3,4],pair.token,"stale-version")).rejects.toThrow(/交付版本/);
    await expect(preview([3],pair.token)).rejects.toThrow(/重新确认/);
    await expect(preview([1])).rejects.toThrow(/已经处理/);
    await expect(preview([3], "旧确认")).rejects.toThrow(/重新确认/);
    expect(await attachments()).toHaveLength(1);
    await modal.getByLabel("退回第 4 条").uncheck();
    await draw(1, [6, 287, 302, 342], "refer", "底栏参考新版颜色", "采用新版底色");
    await modal.getByText(/3 · 保持/).click();
    await modal.getByLabel("退回第 3 条").check();
    await modal.getByLabel("退回第 5 条").check();
    await screenshot(app, "studio", "review-board-recheck", page);
    await modal.getByText("预览退回").click();
    await expect(modal.locator(".rb-send .rb-warn")).toContainText("第 3、5 条");
    await expect(modal.locator("pre")).toContainText("采用新版底色");
    await expect(modal.locator("pre")).not.toContainText("下方改为 95");
    await expect(modal.locator("pre")).not.toContainText("顶部采用");
    await screenshot(app, "studio", "review-board-overlay-preview", page);
    await modal.getByText("确认退回").click();
    await expect(modal).toContainText("原卡已退回");
    const flow = await studio.api<TaskWorkflow>("GET", "/api/tasks/" + taskId + "/workflow");
    const latest = flow.results.at(-1)!;
    expect(latest.state).toBe("returned");
    expect(latest.review).toContain("高度保持 64");
    expect(latest.review).toContain("3. 保持");
    expect(latest.review).toContain("5. 参考");
    expect(latest.review).toContain("采用新版底色");
    expect(latest.review).not.toContain("按钮参考");
    expect(latest.review).not.toContain("改高底栏");
    expect(latest.reviewImages?.ids).toHaveLength(2);
    await expect.poll(attachments).toEqual(flow.results.map(r => r.reviewImages?.ids));
  } finally { await studio.close(); }
});

test("Git Review 只读核对当前共享树，不创建提交或暂存", async () => {
  const studio = await launchStudio();
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studioRoot });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "预演核对", workspaceId: ws.id });
    const opened = studio.app.waitForEvent("window");
    await studio.page.evaluate(target => (window as unknown as { amo: { openReview(t: unknown): Promise<void> } }).amo.openReview(target), { workspaceId: ws.id });
    const page = await opened;
    await page.getByText("按任务预演").click();
    const dialog = page.locator(".rb-git");
    await dialog.getByLabel("预演任务").selectOption(task.id);
    await dialog.getByText("只读预演").click();
    await expect(dialog).toContainText("暂存区和工作区一致", { timeout: 25000 });
    await expect(dialog.getByRole("button", { name: /来源不明/ })).toBeVisible();
    await dialog.getByRole("button", { name: /本任务匹配/ }).click();
    await screenshot(studio.app, "studio", "review-board-git", page, "review");

    // UI fixture only. Never send a commit request to the workspace backing the read-only smoke test.
    const source = { taskId:task.id, title:task.title, itemId:"mock-edit", sessionId:"mock-session" };
    const base = {path:"inventory.ts",line:8,patch:"-const size = 72;\n+const size = 64;\n",sources:[source]};
    let confirmed = false;
    await page.route("**/git/selection", async route => {
      const body = route.request().postDataJSON();
      expect(body.selected).toEqual(["mock-piece"]);
      confirmed = !!body.confirm;
      await route.fulfill({json:{patch:"diff --git a/inventory.ts b/inventory.ts\n@@ -8 +8 @@\n" + base.patch,token:"mock-token"}});
    });
    await page.route("**/git/rehearsal?*",route => route.fulfill({json:{
      root:"示例项目",branch:"feature/inventory",head:"abcdef123456",unchanged:true,revision:"ui-fixture",parts:[
        {...base,status:"mine",selectable:"mock-piece"},
        {...base,status:"staged",line:2,patch:"-old name\n+human edit\n",sources:[]},
        {...base,status:"unknown",line:10,patch:"-x\n+y\n",sources:[]},
      ],
    }}));
    await dialog.getByText("只读预演").click();
    await dialog.getByRole("checkbox",{name:"将提交"}).check();
    await dialog.getByPlaceholder("本地提交说明").fill("恢复背包底部高度");
    await dialog.getByText("核对所选 1 段").click();
    await expect(dialog.getByText("确认仅提交所选片段")).toBeEnabled();
    await dialog.getByText(/已有暂存 · inventory/).click();
    await dialog.getByText(/来源不明 · inventory/).click();
    await expect(dialog).toContainText("human edit");
    expect(confirmed).toBe(false);
    await screenshot(studio.app, "studio", "review-board-selection", page, "review");
  } finally { await studio.close(); }
});
