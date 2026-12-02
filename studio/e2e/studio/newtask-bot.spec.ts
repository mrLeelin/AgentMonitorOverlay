import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotSkillCatalog, StateSnapshot, StudioBot, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("starts the new task's first session as the Bot selected with @", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio;
    const project = studio.workspace("验收项目");
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: project });
    const skillDir = join(project, ".agents", "skills", "draft-executor-review");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: draft-executor-review\ndescription: 核对任务交付记录。\n---\n检查验收证据。\n", "utf8");
    const profileId = "claude-mock";
    const { skills } = await studio.api<BotSkillCatalog>("POST", "/api/bot-skills/catalog", { profileId, workspaceId: workspace.id });
    const skill = skills.find((entry) => entry.name === "draft-executor-review");
    expect(skill?.source).toBe("project");
    const options = { model: "mock-claude-b", effort: "high", permission: "acceptEdits" };
    const purpose = "逐项核对交付清单，并指出缺失的验收证据。";
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "交付机器人", purpose, memory: "", profileId, workspaceId: null, enabled: true, skills: [skill], ...options });
    await studio.api<StudioBot>("POST", "/api/bots", { name: "停用机器人", purpose, memory: "", profileId, workspaceId: workspace.id, enabled: false });

    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await expect(page.getByText("要推进什么？")).toBeVisible();
    await page.getByRole("group", { name: "项目" }).getByRole("button", { name: workspace.name, exact: true }).click();
    await page.getByLabel("任务名").fill("检查交付");
    const input = page.getByLabel("第一句话");
    await input.pressSequentially("@");
    const botOption = page.getByRole("option", { name: /交付机器人/ });
    await expect(botOption).toBeVisible();
    await expect(page.getByRole("option", { name: /停用机器人/ })).toHaveCount(0);
    await expect(page.getByRole("option", { name: /验收项目/ })).toBeVisible();
    await screenshot(app, "studio", "newtask-bot-mentions", page);
    await botOption.click();
    await expect(page.getByTestId("draft-executor")).toContainText("交付机器人");
    await expect(page.getByTestId("draft-file")).toBeDisabled();
    await page.getByRole("button", { name: "移除执行机器人" }).click();
    await expect(page.getByTestId("draft-executor")).toHaveCount(0);
    await expect(page.getByTestId("all-models")).toBeVisible();
    await input.pressSequentially("@");
    await botOption.click();

    const message = "检查当前项目的交付记录。";
    await page.keyboard.insertText(message);
    await expect(input).toHaveText(message);
    await page.reload();
    await expect(input).toHaveText(message);
    await expect(page.getByTestId("draft-executor")).toContainText("交付机器人");
    await screenshot(app, "studio", "newtask-bot-selected", page);
    const started = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/api/tasks/execute-with-bot"));
    await page.getByTestId("draft-start").click();
    const response = await started;
    expect(response.status()).toBe(200);
    await expect(page.getByTestId("msg-user").filter({ hasText: message })).toBeVisible({ timeout: 30_000 });
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const task = state.tasks.find((candidate) => candidate.title === "检查交付");
    expect(task).toMatchObject({ workspaceId: workspace.id, executorBot: { id: bot.id, name: bot.name } });
    const sessions = state.sessions.filter((session) => session.taskId === task?.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ profileId: bot.profileId, runtime: "claude", workspaceId: workspace.id, options });
    expect(state.sessions).toHaveLength(1);
    const modelInput = () => JSON.stringify(studio.claudeMock?.requests.find((request) => request.tools.length && request.lastUserText.includes(message))?.body ?? {});
    await expect.poll(modelInput, { timeout: 30_000 }).toContain(purpose);
    expect(modelInput()).toContain("draft-executor-review/SKILL.md");
  } finally { await studio.close(); }
});
