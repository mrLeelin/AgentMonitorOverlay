import { expect, test } from "@playwright/test";
import type { Session, Task, TaskColumn, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("scope dots follow live task columns, sit beside names and update without a reload", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const projects: Workspace[] = [];
  const topics: Topic[] = [];
  for (const name of ["JellybeanUnity", "AmoStudio", "没有活跃任务的项目"]) {
    projects.push(await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) }));
    topics.push(await studio.api<Topic>("POST", "/api/topics", { title: `${name}专题` }));
  }
  const add = async (index: number, column: TaskColumn) => {
    const { task } = await studio!.api<{ task: Task }>("POST", "/api/tasks", { title: `${index}-${column}`, workspaceId: projects[index]!.id, topicId: topics[index]!.id });
    await studio!.api("PATCH", `/api/tasks/${task.id}`, { column });
    return task;
  };
  const doing = await add(0, "doing");
  const review = await add(0, "review");
  await add(1, "review");
  await add(2, "todo");
  await add(2, "done");
  const archived = await add(2, "doing");
  await studio.api("POST", `/api/tasks/${archived.id}/archive`);

  const rows = (index: number) => [page.getByTestId(`scope-ws-${projects[index]!.name}`), page.getByTestId(`scope-topic-${topics[index]!.title}`)];
  for (const row of rows(0)) {
    await expect(row.locator('.nav-task-dot[data-status="doing"]')).toBeVisible();
    await expect(row.locator('.nav-task-dot[data-status="review"]')).toBeVisible();
    await expect(row.locator(".count")).toHaveCount(0);
    const gap = await row.evaluate((el) => {
      const name = el.querySelector(".name")!.getBoundingClientRect();
      const dot = el.querySelector(".nav-task-dot")!.getBoundingClientRect();
      return dot.left - name.right;
    });
    expect(gap).toBe(6);
    const alignment = await row.evaluate((el) => {
      const row = el.getBoundingClientRect();
      const name = el.querySelector(".name")!.getBoundingClientRect();
      return [...el.querySelectorAll(".nav-task-dot")].map((dot) => {
        const box = dot.getBoundingClientRect();
        return { width: box.width, height: box.height, rowOffset: box.top + box.height / 2 - row.top - row.height / 2, nameOffset: box.top + box.height / 2 - name.top - name.height / 2 };
      });
    });
    for (const dot of alignment) {
      expect(dot.width).toBe(7);
      expect(dot.height).toBe(7);
      expect(Math.abs(dot.rowOffset)).toBeLessThan(0.5);
      expect(Math.abs(dot.nameOffset)).toBeLessThan(0.5);
    }
  }
  for (const row of rows(1)) {
    await expect(row.locator(".nav-task-dot")).toHaveCount(1);
    await expect(row.locator(".nav-task-dot")).toHaveAttribute("data-status", "review");
  }
  for (const row of rows(2)) await expect(row.locator(".nav-task-dot")).toHaveCount(0);
  await expect(page.getByTestId("scope-all").locator(".count")).toHaveCount(0);
  await expect(page.getByTestId("scope-all").locator(".nav-task-dot")).toHaveCount(0);
  await page.getByTestId("scope-ws-JellybeanUnity").click();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(studio.app, "studio", "nav-status-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(studio.app, "studio", "nav-status-light", page);

  // Pinning and ellipsis must leave room for both dots at the minimum sidebar width.
  const longName = "这是一个需要截断的很长很长的项目名称";
  await studio.api("PATCH", `/api/workspaces/${projects[0]!.id}`, { name: longName });
  const longRow = page.getByTestId(`scope-ws-${longName}`);
  await longRow.locator("..").getByTestId("pin").click();
  const handle = page.getByRole("separator", { name: "调整左栏宽度" });
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 80, box.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "180");
  await expect(longRow.locator(".nav-task-dot")).toHaveCount(2);
  expect(await longRow.evaluate((el) => {
    const name = el.querySelector(".name")!;
    const dot = el.querySelector('.nav-task-dot[data-status="review"]')!.getBoundingClientRect();
    return name.scrollWidth > name.clientWidth && dot.right < el.getBoundingClientRect().right - 25;
  })).toBe(true);
  await screenshot(studio.app, "studio", "nav-status-long-name", page);

  await studio.api("PATCH", `/api/tasks/${doing.id}`, { column: "done" });
  await expect(longRow.locator('.nav-task-dot[data-status="doing"]')).toHaveCount(0);
  await expect(rows(0)[1]!.locator('.nav-task-dot[data-status="doing"]')).toHaveCount(0);
  await studio.api("POST", `/api/tasks/${review.id}/archive`);
  await expect(longRow.locator(".nav-task-dot")).toHaveCount(0);
  await expect(rows(0)[1]!.locator(".nav-task-dot")).toHaveCount(0);
  // 全部任务 stays plain even while another project still has a review task.
  await expect(rows(1)[0]!.locator(".nav-task-dot")).toHaveAttribute("data-status", "review");
  await expect(page.getByTestId("scope-all").locator(".nav-task-dot")).toHaveCount(0);
});

test("collapsed rail gives shortcuts space back to favorites and keeps all bots in contacts", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("rail") });
  for (let i = 0; i < 20; i++) {
    await studio.api("POST", "/api/bots", { name: `助手${i + 1}`, avatar: `mascot:V${101 + i}`, purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true });
  }
  await page.getByTestId("nav-collapse").click();
  const toggle = page.getByRole("button", { name: /快捷入口/ });
  const avatars = page.locator(".nav-rail-bots .nav-rail-btn");
  await expect(avatars).toHaveCount(4);
  const contacts = page.getByTestId("nav-rail-contacts");
  await contacts.click();
  const directory = page.getByRole("dialog", { name: "通讯录" });
  await expect(directory.locator(".contact-open")).toHaveCount(20);
  await screenshot(app, "studio", "contacts-open", page);
  await page.keyboard.press("Escape");
  await expect(directory).toBeHidden();
  const first = avatars.first();
  const before = await first.boundingBox();
  const visibleCount = () => avatars.evaluateAll(buttons => {
    const bounds = buttons[0]!.closest(".nav-rail-bots")!.getBoundingClientRect();
    return buttons.filter(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    }).length;
  });
  const visibleBefore = await visibleCount();
  await screenshot(app, "studio", "nav-rail-bots-expanded", page);
  await toggle.click();
  await expect(page.getByTestId("nav-rail-team")).toHaveCount(0);
  await expect(toggle.locator(".nav-rail-dot")).toHaveCount(0);
  await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(before!.y - 80);
  await expect.poll(visibleCount).toBe(4);
  await screenshot(app, "studio", "nav-rail-bots-folded", page);
  await toggle.click();
  await expect.poll(visibleCount).toBe(visibleBefore);
});

test("collapsed rail shows running/inbox triage and project/topic doing & review dots", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const wsA = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("AmoStudio") });
  const wsB = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("AudioStudio") });
  const topicA = await studio.api<Topic>("POST", "/api/topics", { title: "Merge服务" });
  const topicB = await studio.api<Topic>("POST", "/api/topics", { title: "空闲专题" });

  // Running session in wsA + review task in wsB & topicA.
  const { task: runningTask, session: runningSession } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "进行中的任务",
    workspaceId: wsA.id,
    firstSession: { profileId: "codex-mock", text: "[[slow]]" },
  });
  await studio.api("PATCH", `/api/tasks/${runningTask.id}`, { column: "doing" });
  const { task: reviewTask } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
    title: "待审阅的任务",
    workspaceId: wsB.id,
    topicId: topicA.id,
  });
  await studio.api("PATCH", `/api/tasks/${reviewTask.id}`, { column: "review" });

  await page.getByTestId("nav-collapse").click();
  await expect(page.locator("nav.scope-nav.collapsed")).toBeVisible();

  // Running/inbox triage button appears in collapsed rail with count pip.
  const triageBtn = page.getByTestId("nav-rail-agent-triage");
  await expect(triageBtn).toBeVisible();
  await expect(page.getByTestId("nav-rail-agent-pip")).toHaveText("1");

  // Project rail icon has both doing and review dots; topic rail icon has review dot.
  const projectsBtn = page.getByTestId("nav-rail-projects");
  const topicsBtn = page.getByTestId("nav-rail-topics");
  await expect(projectsBtn.locator('.nav-task-dot[data-status="doing"]')).toBeVisible();
  await expect(projectsBtn.locator('.nav-task-dot[data-status="review"]')).toBeVisible();
  await expect(topicsBtn.locator('.nav-task-dot[data-status="doing"]')).toHaveCount(0);
  await expect(topicsBtn.locator('.nav-task-dot[data-status="review"]')).toBeVisible();

  const rail = page.locator("nav.scope-nav.collapsed");
  const toggle = rail.getByRole("button", { name: /快捷入口/ });
  await expect(rail.getByRole("button", { name: "最近会话" })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle.locator(".nav-rail-dot")).toBeVisible();
  await expect(triageBtn).toHaveCount(0);
  await expect(page.getByTestId("nav-rail-all")).toHaveCount(0);
  for (const picker of [projectsBtn, topicsBtn]) {
    await expect(picker.locator('.nav-task-dot[data-status="review"]')).toBeVisible();
    await picker.click();
    await expect(page.getByTestId("nav-rail-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("nav-rail-menu")).toBeHidden();
  }
  await expect(rail.getByRole("button", { name: "机器人团队总览" })).toBeVisible();
  await expect(page.getByTestId("nav-rail-contacts")).toBeVisible();
  await screenshot(studio.app, "studio", "nav-rail-shortcuts-folded", page);
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(triageBtn).toBeVisible();
  await screenshot(studio.app, "studio", "nav-rail-shortcuts-open", page);

  // Open running/inbox popover and verify dark/light screenshots.
  await triageBtn.click();
  const popover = page.getByTestId("nav-agent-popover");
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("button", { name: "等你 1" })).toHaveAttribute("aria-pressed", "true");
  await expect(popover).toContainText("待审阅的任务");
  await popover.getByRole("button", { name: "在动 1" }).click();
  await expect(popover.getByTestId(`nav-agent-${runningSession.id}`)).toContainText("进行中的任务");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(studio.app, "studio", "nav-rail-triage-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(studio.app, "studio", "nav-rail-triage-light", page);

  // Clicking the running entry opens the task and closes the popover.
  await popover.getByTestId(`nav-agent-${runningSession.id}`).click();
  await expect(page.getByTestId("task-title")).toContainText("进行中的任务");
  await expect(popover).toBeHidden();

  // Opening project picker shows doing/review dots beside each project name.
  await projectsBtn.click();
  const menu = page.getByTestId("nav-rail-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: /AmoStudio/ }).locator('.nav-task-dot[data-status="doing"]')).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: /AudioStudio/ }).locator('.nav-task-dot[data-status="review"]')).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(studio.app, "studio", "nav-rail-projects-dark", page);

  // Opening topic picker shows review dot on Merge服务 and none on 空闲专题.
  await topicsBtn.click();
  await expect(menu.getByRole("menuitemradio", { name: /Merge服务/ }).locator('.nav-task-dot[data-status="review"]')).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: /空闲专题/ }).locator(".nav-task-dot")).toHaveCount(0);
});
