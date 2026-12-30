import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Session, StateSnapshot, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { firstSession, items } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

// 总主控的共享执行树 (2026-12-02): the project is a subfolder of its repository. Git Review opens in that folder, so the
// evidence lists every frozen file itself, the lock file at the repository's root too.
test("a card's tree evidence lists every changed file, the repository's root files too", async () => {
  studio = await launchStudio();
  const own = studio, { page, app } = own;
  const repo = own.workspace("tree-evidence");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
  mkdirSync(join(repo, "apps", "game"), { recursive: true });
  git(repo, "init", "-q");
  writeFileSync(join(repo, "apps", "game", "main.txt"), "game\n", "utf8");
  writeFileSync(join(repo, "package-lock.json"), "{}\n", "utf8");
  git(repo, "-c", "core.autocrlf=false", "add", ".");
  git(repo, "-c", "user.name=Studio Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Isolated fixture");
  const ws = await own.api<Workspace>("POST", "/api/workspaces", { path: join(repo, "apps", "game") });
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "依赖升级", workspaceIds: [ws.id] });
  const cardTitle = "升级游戏依赖";
  const plan = { summary: "升级依赖", operationKey: "tree-evidence", tasks: [{ key: "up", title: cardTitle, firstMessage: "这是隔离验证，当前回合不用提交。" }] };
  const { task: lead } = await own.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "依赖升级总主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: `[[mcp: task_plan_propose ${JSON.stringify(plan)}]]` },
  });
  let card: Task | undefined;
  await expect.poll(async () => {
    card = (await own.api<StateSnapshot>("GET", "/api/state")).tasks.find((task) => task.managerTaskId === lead.id);
    return !!card;
  }, { timeout: 30_000 }).toBe(true);
  const session = await firstSession(own, card!.id);
  await expect.poll(async () => (await items(own, session.id)).filter((item) => item.type === "turn").at(-1)?.state, { timeout: 30_000 }).toBe("completed");
  // The card works in the project's folder inside the top lead's tree (a linked checkout of the repository).
  const cwd = session.cwd!;
  expect(cwd).toBeTruthy();
  expect(git(cwd, "rev-parse", "--git-dir").replace(/\\/g, "/")).toContain("/worktrees/");
  writeFileSync(join(cwd, "main.txt"), "game v2\n", "utf8");
  writeFileSync(join(git(cwd, "rev-parse", "--show-toplevel"), "package-lock.json"), '{"v":2}\n', "utf8");
  const submitted = await own.api<TaskResult>("POST", `/api/tasks/${card!.id}/workflow/submit`, { sessionId: session.id, summary: "已升级依赖", verification: "核对了游戏目录和仓库根目录的锁文件。",
    acceptanceChecks: [{ criterion: "依赖升级涉及的两个文件均已记录", status: "verified", detail: "核对游戏目录主文件和仓库根目录的锁文件。" }] });
  const files = ["apps/game/main.txt", "package-lock.json"];
  expect(submitted.worktrees).toEqual([expect.objectContaining({ changedPaths: files, workingTreeDirty: true })]);

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await page.getByTestId("canvas-card").and(page.getByRole("button", { name: cardTitle, exact: true })).click();
  const detail = page.getByTestId("canvas-detail");
  await detail.getByRole("button", { name: /查看证据$/ }).click();
  await expect(page.getByTestId("task-title")).toContainText(cardTitle);
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
  const delivery = page.getByTestId("workflow-result").filter({ hasText: submitted.summary });
  await expect(delivery).toHaveAttribute("data-state", "submitted");
  await delivery.locator("summary").first().click();
  await delivery.getByText("工作树证据 · 1 项", { exact: true }).click();
  await delivery.getByText("改动 2 个文件（含未提交）", { exact: true }).click();
  const list = delivery.locator(".lead-workflow-files");
  await expect(list.locator("li")).toHaveText(files);
  await expect(list.getByText("路径从仓库根目录算起", { exact: false })).toBeVisible();
  await expect(delivery.getByRole("button", { name: "查看实际改动", exact: true })).toBeVisible();
  await expect(page.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  await expect(page.getByTestId("workflow-user-review")).toHaveCount(0);
  await list.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await screenshot(app, "studio", "lead-tree-evidence-files", page);
});
