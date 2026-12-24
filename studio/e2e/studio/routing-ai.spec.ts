import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import { DEFAULT_ROUTING_BEHAVIORS, type StateSnapshot, type StudioSettings } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("派工组界面调用所选渠道，应用模型返回的分工并拒绝无效结果", async () => {
  const first = "只把疑难排查交给快速模型，其他行为留在公用池，组名叫告警优先";
  const second = "保持组名，把该组的行为改成只做代码验收";
  const invalid = "生成一个格式不正确的派工结果";
  type GenerationInput = { prompt: string; currentGroup?: { name: string }; channels: unknown[]; behaviors: unknown[] };
  const prompts: Array<GenerationInput & { generator: string }> = [];
  function reply(text: string, generator: string) {
    if (!text.startsWith('{"prompt":')) return { kind: "text" as const, text: "Mock" };
    const input = JSON.parse(text) as GenerationInput;
    prompts.push({ ...input, generator });
    if (input.prompt === invalid) return { kind: "text" as const, text: "无效响应，请勿应用" };
    const behaviorIds = input.prompt === first ? ["beh-debug"] : ["beh-review"];
    return { kind: "text" as const, text: JSON.stringify({
      name: input.prompt === first ? "告警优先" : "本次回复的建议名",
      lanes: [{ profileId: "codex-mock", model: "mock-model", effort: "low", fast: false, isFallback: true, behaviorIds }],
    }), chunks: 1 };
  }
  const studio = await launchStudio({
    mockScript: (request) => reply(request.lastUserText, "codex-mock"),
    claudeMockScript: (request) => reply(request.lastUserText, "claude-mock"),
  });
  const { app, page } = studio;
  const settings = () => studio.api<StudioSettings>("GET", "/api/settings").then((value) => value.routingConfig);
  try {
    await studio.api("PUT", "/api/settings", { routingConfig: { behaviors: DEFAULT_ROUTING_BEHAVIORS, groups: [], defaultGroupId: null } });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "模型分工");
    const open = dialog.getByRole("button", { name: "AI 生成配置", exact: true });
    const model = dialog.getByRole("combobox", { name: "生成渠道", exact: true });
    const prompt = dialog.getByRole("textbox", { name: "模型分工要求", exact: true });
    const apply = dialog.getByRole("button", { name: "生成并应用", exact: true });
    const undo = dialog.getByRole("button", { name: "撤销 AI 生成", exact: true });
    const api = () => page.waitForResponse((response) => response.url().endsWith("/api/routing/generate") && response.request().method() === "POST");

    await open.click();
    await model.selectOption("codex-mock");
    await prompt.fill(first);
    await screenshot(app, "studio", "routing-ai-generation", page);
    let response = api();
    await apply.click();
    const generated = await response;
    expect(generated.ok(), await generated.text()).toBe(true);
    await expect(undo).toBeVisible();
    const original = await settings();
    expect(original.groups).toMatchObject([{ name: "告警优先", lanes: [{ model: "mock-model", effort: "low", behaviorIds: ["beh-debug"] }] }]);
    expect(original.defaultGroupId).toBe(original.groups[0]?.id);
    expect(prompts[0]).toMatchObject({ prompt: first, channels: expect.arrayContaining([expect.objectContaining({ id: "codex-mock" })]), behaviors: DEFAULT_ROUTING_BEHAVIORS });

    await open.click();
    await model.selectOption("claude-mock");
    await dialog.getByRole("radio", { name: /覆盖当前组/ }).check();
    await prompt.fill(second);
    response = api();
    await apply.click();
    const overwritten = await response;
    expect(overwritten.ok(), await overwritten.text()).toBe(true);
    await expect(prompt).toHaveCount(0);
    expect((await settings()).groups).toMatchObject([{ id: original.groups[0]?.id, name: "告警优先", lanes: [{ behaviorIds: ["beh-review"] }] }]);
    expect(prompts[1]).toMatchObject({ prompt: second, generator: "claude-mock", currentGroup: { name: "告警优先" } });

    await undo.click();
    await expect.poll(settings).toEqual(original);
    await open.click();
    await model.selectOption("codex-mock");
    await prompt.fill(invalid);
    response = api();
    await apply.click();
    expect((await response).ok()).toBe(false);
    await expect(dialog.getByRole("alert")).toContainText("回复不是 JSON");
    expect(await settings()).toEqual(original);
    expect((await studio.api<StateSnapshot>("GET", "/api/state")).sessions).toHaveLength(0);
  } finally {
    await studio.close();
  }
});
