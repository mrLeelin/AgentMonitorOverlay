import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("workbench navigation blends pages, local switches stay local and reduced motion is immediate", async () => {
  studio = await launchStudio();
  const { api, page, app } = studio;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Studio") });
  const { task } = await api<{ task: Task }>("POST", "/api/tasks", {
    title: "核对新建任务的交互", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "检查项目和专题选择" },
  });
  const other = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
  await api("PATCH", `/api/sessions/${other.id}`, { title: "核对键盘操作" });

  // Listen before clicking so even short compositor animations are observable on slower machines.
  const events = await page.evaluateHandle(() => {
    const seen: string[] = [];
    document.addEventListener("animationstart", event => seen.push(event.animationName));
    document.addEventListener("transitionrun", event => {
      if (event.propertyName === "flex-basis") seen.push((event.target as HTMLElement).classList[0]!);
    });
    return seen;
  });
  await page.getByTestId("task-card").click();
  await expect(page.getByTestId("task-title")).toHaveText(task.title);
  await expect.poll(() => events.jsonValue()).toContain("wb-page-out");
  await page.getByTestId("session-row").filter({ hasText: "核对键盘操作" }).click();
  await expect(page.getByTestId("thread-head")).toContainText("核对键盘操作");
  await page.getByTestId("sidebar-activity").click();
  await expect(page.locator("#task-sidebar-activity")).toBeVisible();
  await page.getByTestId("sidebar-collapse").click();
  await expect.poll(() => events.jsonValue()).toContain("task-side-slot");
  await page.getByTestId("sidebar-expand").click();
  await expect(page.getByTestId("sidebar-activity")).toHaveAttribute("aria-pressed", "true");
  await screenshot(app, "studio", "motion-task", page);
  await page.getByTestId("nav-collapse").click();
  await expect.poll(() => events.jsonValue()).toContain("scope-nav");
  await page.getByTestId("nav-expand").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect.poll(() => events.jsonValue()).toContain("wb-dialog-in");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "设置" })).toHaveCount(0);
  await expect.poll(() => events.jsonValue()).toContain("wb-dialog-out");
  expect((await events.jsonValue()).filter(name => name === "wb-page-out")).toHaveLength(1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await events.evaluate(seen => { seen.length = 0; });
  await page.getByTestId("sidebar-collapse").click();
  await expect(page.locator(".task-side-slot")).toHaveCSS("width", "38px");
  await page.getByTestId("scope-all").click();
  await expect(page.getByTestId("task-card")).toBeVisible();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "设置" })).toBeVisible();
  expect((await events.jsonValue()).filter(name => name.startsWith("wb-") || name === "task-side-slot")).toEqual([]);
  expect(errors).toEqual([]);
});
