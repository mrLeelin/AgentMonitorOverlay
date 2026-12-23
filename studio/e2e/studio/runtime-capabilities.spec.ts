import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { ProfileChoices, Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("会话标题、输入栏和目标菜单按运行时与型号显示能力", async () => {
  const agent = fileURLToPath(new URL("../../packages/testkit/scripts/mock-agy-acp.mjs", import.meta.url));
  const studio = await launchStudio({ dsh: true, env: { AMO_STUDIO_TEST_AGY_AGENT: agent } });
  try {
    const { page, api } = studio;
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Capabilities") });
    const cases = [
      { profileId: "claude-mock", label: "Mock Claude", mark: "M", model: "快速型号", fast: true, goal: true },
      { profileId: "dsh-mock", label: "Mock DSH", mark: "M", model: "目标型号", fast: false, goal: true },
      { profileId: "antigravity", label: "Antigravity", mark: "AG", model: "常规型号", fast: false, goal: false },
    ];
    // An inconsistent catalog can advertise Fast even on an engine that cannot accept it.
    // Keep the malformed metadata in the renderer test. No conversation receives a prompt.
    const headers = { "access-control-allow-origin": "*" };
    await page.route("**/api/sessions/*/goal", route => route.fulfill({ headers, json: { goal: null } }));
    for (const c of cases) {
      const { task, session } = await api<{ task: Task; session: Session }>("POST", "/api/tasks", {
        title: c.model, workspaceId: ws.id, firstSession: { profileId: c.profileId },
      });
      const choices: ProfileChoices = {
        profileId: c.profileId, source: "cli", defaultPermission: "read-only", permissions: [],
        models: [{ id: session.options.model || "default", label: c.model, isDefault: true, efforts: [], fast: { tier: "priority" } }],
      };
      await page.route(`**/api/profiles/${c.profileId}/choices*`, route => route.fulfill({ headers, json: choices }));
      await page.reload();
      await page.locator(`[data-task-id="${task.id}"].card`).click();
      const heading = page.locator(".thread-model");
      const picker = page.getByTestId("switch-model");
      const check = async () => {
        await expect(page.getByTestId("session-id")).toHaveAttribute("data-id", session.id);
        await expect(heading.locator(".mark")).toHaveText(c.mark);
        await expect(page.getByTestId("thread-model")).toHaveText(`${c.label} · ${c.model}`);
        await expect(heading.locator(".thread-model-effort")).toHaveText("思考 不支持");
        await expect(picker.locator(".mark")).toHaveText(c.mark);
        await expect(picker).toContainText(c.model);
        await expect(page.getByTestId("effort")).toHaveCount(0);
        const fast = page.getByTestId("session-options").getByTestId("effort-fast");
        await expect(fast).toHaveCount(c.fast ? 1 : 0);
        if (c.fast) {
          await expect(fast).toBeVisible();
          await expect(fast).toBeEnabled();
          await expect(fast).toHaveAttribute("aria-pressed", "false");
          await expect(fast.locator("svg path")).toHaveCount(1);
          await expect(fast.locator("svg path")).toHaveCSS("fill", "none");
          await expect(fast.locator("svg path")).toHaveCSS("stroke", await fast.evaluate(el => getComputedStyle(el).color));
        }
        await expect(heading.locator(".thread-model-fast")).toHaveText(c.fast ? "默认" : "不支持");
        await page.getByRole("button", { name: "添加", exact: true }).click();
        const goal = page.getByRole("menuitem", { name: /目标模式/ });
        await expect(goal).toBeEnabled({ enabled: c.goal });
        await expect(goal).toContainText(c.goal ? "把下一条消息设为目标" : "当前会话暂不支持");
        await page.keyboard.press("Escape");
      };
      await check();
      await screenshot(studio.app, "studio", "capability-" + c.profileId, page);
      await page.reload();
      await check();
      await page.getByTestId("back").click();
      await expect(page.getByTestId("thread-model")).toHaveCount(0);
    }
  } finally {
    await studio.close();
  }
});
