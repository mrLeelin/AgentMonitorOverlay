import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, Task, Topic } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus uses the live contact and never promotes a step or a stale origin", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const topic = await api<Topic>("POST", "/api/topics", { title: "协作验证" });
    const create = async (title: string, inTopic = false) => {
      const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title, ...(inTopic ? { topicId: topic.id } : {}) });
      const session = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
      return { task, session };
    };
    const origin = await create("采纳上游建议");
    const lead = await create("协作 · 采纳上游建议", true);
    const step = await create("独立验证三项改动", true);
    const second = await create("核对更新说明", true);
    const otherOrigin = await create("复查交付内容");
    const state = await api<StateSnapshot>("GET", "/api/state");
    const holderBot = { id: "checker", name: "验证助手", profileId: "codex-mock", avatar: "mascot:B1" };
    const originBrief = { taskId: origin.task.id, sessionId: origin.session.id, workspaceId: origin.task.workspaceId, evidenceIds: [], summary: "", goal: origin.task.title };
    state.tasks = state.tasks.map(t => t.id === lead.task.id ? { ...t, lead: true, originBrief }
      : t.id === step.task.id ? { ...t, holderBot, managerTaskId: lead.task.id } : t);
    state.sessions = state.sessions.map(s => ({ ...s, status: s.id === step.session.id ? "running" : "idle" }));
    await app.context().route("**/api/state", route => route.fulfill({ json: state }));
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const working = focus.getByTestId("focus-working");
    const card = working.getByTestId("focus-working-lead");
    const bots = focus.getByTestId("focus-bots");
    await expect(focus.getByTestId("focus-running")).toHaveText("运行中 1");
    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "focus-collaboration", focus, "focus");
    await expect(bots.getByText(step.task.title)).toHaveCount(0);
    await expect(working).toContainText("进行中 1");
    await expect(card.getByText(lead.task.title, { exact: true })).toBeVisible();
    await expect(card.getByText("总主控", { exact: true })).toBeVisible();
    await expect(card.getByText(step.task.title)).toHaveCount(0);
    await expect(card.locator(".bot-avatar")).toHaveCount(0);
    await card.locator(".focus-row").click();
    await expect(page.getByTestId("task-title")).toHaveText(lead.task.title);
    await screenshot(app, "studio", "focus-collaboration", focus, "focus");

    const nextHolder = { ...holderBot, id: "editor", name: "文档助手", avatar: "mascot:A1" };
    state.tasks = state.tasks.map(t => t.id === lead.task.id ? { ...t, title: "协作 · 复查交付内容", originBrief: { ...originBrief, taskId: otherOrigin.task.id, sessionId: otherOrigin.session.id } }
      : t.id === step.task.id ? { ...t, holderBot: nextHolder }
      : t.id === second.task.id ? { ...t, managerTaskId: lead.task.id } : t);
    state.sessions = state.sessions.map(s => s.id === second.session.id || s.id === lead.session.id ? { ...s, status: "running" } : s);
    await focus.reload();
    await expect(focus.getByTestId("focus-running")).toHaveText("运行中 1");
    await expect(working).toContainText("进行中 1");
    await expect(card.getByText("协作 · 复查交付内容", { exact: true })).toBeVisible();
    await expect(card.getByText(second.task.title)).toHaveCount(0);
    await expect(card.getByText(nextHolder.name)).toHaveCount(0);
    await expect(bots).toHaveCount(0);
    await screenshot(app, "studio", "focus-collaboration-refreshed", focus, "focus");
    state.tasks = state.tasks.map(t => t.id === lead.task.id ? { ...t, originBrief: { ...originBrief, sessionId: otherOrigin.session.id } } : t);
    await focus.reload();
    await expect(card.getByText("发起任务")).toHaveCount(0);
    await focus.route("**/api/responsibility/focus", route => route.fulfill({json:{
      contacts:[{rootId:lead.task.id,contact:{kind:"task",id:otherOrigin.task.id,sessionId:otherOrigin.session.id}}],operations:[],conversations:[],requests:[],
    }}));
    await focus.reload();
    await expect(working.locator(".focus-title")).toHaveText([otherOrigin.task.title]);
    await expect(working.getByText(step.task.title)).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
