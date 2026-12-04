import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("Gemini runs on cards and in chat, and stops when the turn ends", async () => {
  const agent = fileURLToPath(new URL("../../packages/testkit/scripts/mock-agy-acp.mjs", import.meta.url));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_AGY_AGENT: agent } });
  const { page, app } = studio;
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("gemini-runner") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "Gemini 动画验证" });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "Gemini 奔跑效果", workspaceId: workspace.id, topicId: topic.id,
    firstSession: { profileId: "antigravity", options: { model: "gemini-4-neon" }, text: "[[hold]]" },
  });
  await studio.api("PUT", `/api/tasks/${task.id}/canvas`, { onCanvas: true });

  const board = page.getByTestId("task-card").filter({ hasText: task.title }).locator(".card-runner");
  await expect(board).toHaveAttribute("data-skin", "gemini");
  const dimensions = await board.evaluate(async (el) => {
    const image = new Image();
    image.src = getComputedStyle(el).backgroundImage.slice(5, -2);
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  expect(dimensions).toEqual([768, 96]);
  const frame = await board.evaluate((el) => getComputedStyle(el).backgroundPositionX);
  await expect.poll(() => board.evaluate((el) => getComputedStyle(el).backgroundPositionX)).not.toBe(frame);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "gemini-runner-board-light", page);

  await page.getByRole("button", { name: "画布", exact: true }).click();
  const canvas = page.getByTestId("canvas-card").filter({ hasText: task.title }).locator(".card-runner");
  await expect(canvas).toHaveAttribute("data-skin", "gemini");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "gemini-runner-canvas-dark", page);

  await page.getByTestId("canvas-card").filter({ hasText: task.title }).dblclick();
  const chat = page.getByTestId("run-status").locator(".card-runner");
  await expect(chat).toHaveAttribute("data-skin", "gemini");
  await expect(chat).toHaveCSS("animation-name", "card-runner-frames");
  await screenshot(app, "studio", "gemini-runner-chat-dark", page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(chat).toHaveCSS("animation-name", "none");
  await studio.api("POST", `/api/sessions/${session.id}/interrupt`, {});
  await expect(chat).toHaveCount(0);
});
