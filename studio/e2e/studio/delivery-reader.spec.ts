import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NewTaskInput, Session, Task, TaskResult, Topic } from "@amo-studio/protocol";
import { items, otherWindow, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("delivery chapters, Git Review and revision comparison follow the active Studio skin", async () => {
  const own = await launchStudio();
  const { page, app, api } = own;
  try {
    const ws = await project(own, "SuperCards");
    const topic = await api<Topic>("POST", "/api/topics", { title: "项目说明", workspaceIds: [ws.id] });
    const create = (title: string, fields: NewTaskInput) => api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, topicId: topic.id, ...fields, firstSession: { profileId: "codex-mock", text: "检查目录说明。" },
    });
    const root = await create("整理项目目录，补充阅读入口", { lead:true, leadMode:"local", requireUserReview:true });
    const child = await create("检查资源入口", { managerTaskId:root.task.id });
    const wait = async (id: string) => {
      await expect.poll(async () => (await items(own,id)).some(i => i.type === "turn" && i.state === "completed"), {timeout:30000}).toBe(true);
      await expect.poll(async () => (await snapshot(own)).sessions.find(s => s.id === id)?.status).toBe("idle");
    };
    await wait(root.session.id);
    await wait(child.session.id);
    const dir = (await snapshot(own)).sessions.find(s => s.id === child.session.id)!.cwd!;
    expect(dir).toBeTruthy();
    const update = (suffix:string) => writeFileSync(join(dir,"sample.txt"), "lark\ntern\n" + suffix + "\n");
    update("committed-entry");
    execFileSync("git", ["-c","user.name=Studio Fixture","-c","user.email=fixture@example.invalid","commit","-qam","Record entry"], { cwd:dir, windowsHide:true });
    const submit = (row:typeof root, body:string) => api<TaskResult>("POST", "/api/tasks/" + row.task.id + "/workflow/submit", {
      sessionId:row.session.id, summary:"已整理项目入口。", deliveryBody:body, verification:"已核对目录与文件内容。",
      acceptanceChecks:[{criterion:"文件入口", status:"verified", detail:"已对照当前提交。"}],
    });
    const worker = await submit(child, "已检查资源入口。");
    const endpoint = "/api/tasks/" + root.task.id + "/workflow";
    await api("POST",endpoint + "/review", {sessionId:root.session.id,resultId:worker.id,accept:true,review:"已核对。"});
    const body = (extra:string) => [
      "# SuperCards 项目目录结构与用途说明", "## 阅读范围", "按项目当前工作树整理源码、资源和构建产物。",
      "## 从哪里开始", extra, "先读 README.md 了解运行方式，再从 src/main.ts 跟读初始化流程。",
      "## 目录总览", "```text\nSuperCards/\n├── src/\n│   ├── main.ts\n│   └── core/\n├── docs/\n├── assets/\n└── sample.txt\n```",
      "## 核心模块", "会话与场景分开管理。", "## 构建与运行", "保留同级的 dist 目录。"
    ].join("\n\n");
    const first = await submit(root,body("初稿仅标注源码目录。"));
    await api("POST", endpoint + "/user-review", {resultId:first.id,accept:false,review:"请补充浏览器入口。"});
    await expect.poll(async () => (await items(own, root.session.id)).some(i => i.type === "user" && i.text.includes("请补充浏览器入口"))).toBe(true);
    await wait(root.session.id);
    const second = await submit(root,body("从 index.html 打开浏览器版。"));
    expect(second.worktrees?.some(t => t.headCommit !== t.baseCommit)).toBe(true);
    await page.getByTestId("scope-all").click();
    await page.getByTestId("board-fold-leads").check();
    const card = page.getByTestId("task-card").filter({ hasText:root.task.title }).first();
    await card.getByText("验收交付").click();
    const modal = page.getByTestId("root-delivery-review-dialog");
    const tab = (name:RegExp) => modal.getByRole("tab",{name});
    const nav = modal.getByRole("navigation",{name:"交付章节"});
    await expect(nav.getByText("目录总览")).toBeVisible();
    await expect(modal.getByRole("tab")).toHaveCount(4);
    const skin = async (id:string) => {
      const secondWindow = await otherWindow(own);
      await secondWindow.evaluate(value => {
        if (value === "custom-test") localStorage.setItem("amo.skin.custom", JSON.stringify([{
          id: value, name:"自定义炭灰", base:"carbon", brand:"#2dd4bf", brightness:109, radius:16, mode:"dark", panelStyle:"glass", borderLevel:"standard",
        }]));
        localStorage.setItem("amo.skin.active",value);
      },id);
      await expect(page.locator("html")).toHaveAttribute("data-skin",id);
      await secondWindow.close();
      const selected = modal.getByRole("tab",{selected:true});
      await expect.poll(() => selected.evaluate(el => {
        const token = document.createElement("span");
        token.style.color = "var(--primary)";
        el.appendChild(token);
        const match = getComputedStyle(token).color === getComputedStyle(el).color;
        token.remove();
        return match;
      })).toBe(true);
    };
    await skin("custom-test");
    await screenshot(app,"studio","delivery-reader-dark",page);
    await modal.getByRole("button",{name:/主控工作流/}).click();
    const contributors = page.getByTestId("delivery-contributors");
    await expect(contributors.getByRole("navigation",{name:"下级交付"})).toContainText(child.task.title);
    await expect(contributors.getByRole("article")).toContainText("已检查资源入口");
    await screenshot(app,"studio","delivery-reader-workflow",page);
    await contributors.getByRole("button",{name:"返回总交付"}).click();
    await nav.getByText("目录总览").click();
    const pos = () => modal.locator(".plane-bot-review-body").evaluate(el=>el.scrollTop);
    await expect.poll(pos).toBeGreaterThan(0);
    const top = await pos();
    await tab(/查代码/).click();
    await expect(modal.getByTestId("diff-lines")).toContainText("committed-entry");
    await expect(modal.getByTestId("add-comment")).toHaveCount(0);
    await modal.getByRole("button",{name:"双栏"}).click();
    await expect(modal.getByTestId("diff-split")).toBeVisible();
    await modal.getByRole("button",{ name:"查看交付依据" }).click();
    await expect(modal.getByRole("heading",{ name:"提交时记录的工作树" })).toBeVisible();
    await modal.getByRole("button",{ name:"返回差异" }).click();
    await expect(modal.getByTestId("diff-split")).toBeVisible();
    await screenshot(app,"studio","delivery-reader-review",page);
    await tab(/看效果/).click();
    await expect.poll(pos).toBe(top);
    await tab(/版本对照/).click();
    await modal.getByRole("checkbox",{name:"仅看差异"}).check();
    await expect(modal.locator(".delivery-compare")).toContainText("初稿仅标注源码目录");
    await expect(modal.locator(".delivery-compare")).toContainText("index.html");
    await expect(modal.locator(".delivery-compare")).not.toContainText("核心模块");
    await skin("paper");
    await modal.getByRole("checkbox",{name:"仅看差异"}).uncheck();
    await screenshot(app,"studio","delivery-reader-compare",page);
    await modal.getByRole("button",{name:"单独查看"}).click();
    await expect(modal.getByTestId("delivery-body")).toContainText("初稿仅标注源码目录");
    await tab(/查代码/).click();
    await expect(modal.getByRole("button",{name:"Review 当前工作区"})).toHaveCount(0);
    await modal.getByRole("button",{name:"查看最新版本"}).click();
    await tab(/看效果/).click();
    await screenshot(app,"studio","delivery-reader-light",page);
    update("working-entry");
    await tab(/查代码/).click();
    await expect(modal.getByTestId("diff-lines")).not.toContainText("working-entry");
    await modal.getByRole("button",{name:"Review 当前工作区"}).click();
    await expect(modal.getByTestId("diff-lines")).toContainText("working-entry");
    await modal.getByTestId("add-comment").last().click();
    await page.getByTestId("comment-draft").locator("textarea").fill("请确认目录入口。");
    await page.getByTestId("comment-draft").getByText("保存").click();
    await expect(page.getByTestId("review-comment").first()).toContainText("请确认目录入口。");
    await skin("forest");
    await expect(modal.getByTestId("review-comment").first()).toBeInViewport();
    await screenshot(app,"studio","delivery-reader-notes",page);
    await tab(/看效果/).click();
    await modal.evaluate(el=>el.style.width="620px");
    await modal.getByRole("button", {name:"目录",exact:true}).click();
    await nav.getByText("核心模块").click();
    await expect(modal.locator(".md-h").filter({hasText:"核心模块"})).toBeInViewport();
    expect(await modal.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await screenshot(app,"studio","delivery-reader-narrow",page);
  } finally { await own.close(); }
});

test("an ordinary delivery without a saved checkout can review the verified project working directory", async () => {
  const own = await launchStudio();
  try {
    const { api, page } = own;
    const ws = await project(own, "workspace-review");
    const { task, session } = await api<{task: Task; session: Session}>("POST", "/api/tasks", {
      title:"核对目录", workspaceId:ws.id, requireUserReview:true, firstSession:{ profileId:"codex-mock", text:"请核对入口。" },
    });
    await expect.poll(async () => (await items(own,session.id)).some(i => i.type === "turn" && i.state === "completed"), {timeout:30000}).toBe(true);
    const result = await api<TaskResult>("POST", "/api/tasks/" + task.id + "/workflow/submit", {
      sessionId:session.id, summary:"已核对目录。", verification:"已核对。", acceptanceChecks:[{criterion:"文件",status:"verified",detail:"已核对。"}],
    });
    expect(result.worktrees?.length ?? 0).toBe(0);
    writeFileSync(join(ws.path,"sample.txt"), "workspace-change\n");
    await page.getByTestId("scope-all").click();
    await page.locator(`[data-task-id="${task.id}"][data-testid="task-card"]`).first().click();
    await page.locator(`[data-testid="delivery-chat-card"][data-result-id="${result.id}"] .dc-open`).click({timeout:8000});
    const modal = page.getByTestId("root-delivery-review-dialog");
    await modal.getByRole("tab",{name:/查代码/}).click();
    await expect(modal.getByText("本版未记录工作树或文件改动。")).toBeVisible();
    await modal.getByRole("button",{name:"Review 当前工作区"}).click();
    await expect(modal.getByTestId("diff-lines")).toContainText("workspace-change");
    await modal.getByRole("button",{name:"关闭",exact:true}).click();
    await page.getByTestId("thread-head").getByTestId("delivery-inbox-trigger").click();
    await expect(modal.getByRole("navigation",{name:"交付章节"})).toBeVisible();
  } finally { await own.close(); }
});
