import { expect, test } from "@playwright/test";
import type { UnityConsole, UnityControl } from "@amo-studio/protocol";
import { launchStudio, screenshot, windowState } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

test("Unity 插件自检 · 选择场景、暂停恢复、停止、逐步截图和按编号清理（模拟自检回执）", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const data: UnityConsole = {
      state: "off", stage: "未启动", paused: false, waiting: 0, resident: false, queue: [], history: [],
      sampledAt: Date.now(), settings: { team: "foreground", personal: "foreground", revision: 2 },
    };
    const actions: UnityControl[] = [];
    const id = "00000000-0000-4000-8000-000000000001";
    const nextId = "00000000-0000-4000-8000-000000000002";
    // Intercept every self-test command before opening settings. Never start a real Editor from this UI test.
    await page.route("**/api/unity/console", route => route.fulfill({ json: data }));
    await page.route("**/api/unity/control", route => {
      const command = route.request().postDataJSON() as UnityControl;
      actions.push(command);
      if (command.action === "self-test") {
        data.state = "busy";
        data.stage = "自检中";
        data.current = { id: "self-run", item: "插件诊断", taskId: "", commit: "", editor: "", state: "opening", stage: "自检中",
          source: "personal", selfTest: true, actual: "background", requested: "background" };
        data.selfTest = { id: command.scenario === "visual" ? nextId : id, scenario: command.scenario, state: "running", message: "正在核对后台进程", directory: "D:/TestData/plugins/unity/self-test",
          total: 3, completed: 1, steps: [{ name: "预热", state: "passed", pid: 7210, elapsedMs: 5000 }, { name: "连续运行", state: "running", pid: 7210 }] };
      } else if (command.action === "pause" || command.action === "resume") {
        data.paused = command.action === "pause";
        if (data.current?.selfTest) {
          data.selfTest!.state = data.paused ? "paused" : "running";
          data.selfTest!.message = data.paused ? "自检已暂停，等待恢复" : "自检继续执行";
        } else {
          data.state = data.paused ? "paused" : "off";
          data.stage = data.paused ? "已暂停接单" : "未启动";
        }
      } else if (command.action === "stop") {
        data.current = undefined;
        data.paused = true;
        data.state = "paused";
        data.stage = "已暂停接单";
        data.selfTest!.state = "canceled";
        data.selfTest!.message = "本次自检已取消";
      } else if (command.action === "clean-self-test" && command.id === data.selfTest?.id) {
        data.selfTest = undefined;
      }
      return route.fulfill({ json: data });
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "Unity 验收");
    const view = settings.getByTestId("unity-console");
    const launcher = view.getByRole("button", { name: "运行自检" });
    const picker = page.getByTestId("unity-self-test-start");
    const result = view.getByTestId("unity-self-test-result");
    await launcher.click();
    await expect(picker.getByRole("radio")).toHaveCount(6);
    await expect(picker.getByRole("radio", { name: "启动检查" })).toBeChecked();
    await expect(picker).toContainText("不含 120 秒长测");
    await picker.getByRole("radio", { name: "完整自检" }).check();
    await screenshot(app, "studio", "unity-self-test-picker", page);
    await picker.getByTestId("confirm-action").click();
    await expect(result).toContainText("已完成 1 / 3 步");
    await expect(launcher).toBeDisabled();
    await expect(result.getByRole("button", { name: "清理自检" })).toHaveCount(0);
    await expect(view.getByRole("button", { name: "本轮后退出" })).toHaveCount(0);
    await settings.getByRole("button", { name: "暂停接单" }).click();
    await expect(result).toContainText("自检已暂停");
    await settings.getByRole("button", { name: "恢复接单" }).click();
    await expect(result).toContainText("自检继续执行");
    await view.getByRole("button", { name: "停止本轮" }).click();
    await page.getByRole("alertdialog").getByTestId("confirm-action").click();
    await expect(result).toContainText("本次自检已取消");
    await expect(launcher).toBeDisabled();
    await settings.getByRole("button", { name: "恢复接单" }).click();
    await launcher.click();
    await expect(picker).toContainText("清理上次自检的专用目录");
    await picker.getByRole("radio", { name: "画面检查" }).check();
    await picker.getByTestId("confirm-action").click();
    await expect(result).toContainText("正在核对后台进程");

    const colors = await page.evaluate(() => ["#da3333", "#305fd6"].map(color => {
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 135;
      const context = canvas.getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, 240, 135);
      return canvas.toDataURL("image/png");
    }));
    data.state = "off";
    data.stage = "未启动";
    data.current = undefined;
    data.selfTest = { ...data.selfTest!, id: nextId, state: "passed", completed: 3, message: "已核对红蓝画面，后台进程已释放。",
      steps: [data.selfTest!.steps[0]!, ...colors.map((imageDataUrl, index) => ({
        imageDataUrl, name: index ? "蓝色画面" : "红色画面", pid: 7210, elapsedMs: 900, state: "passed" as const,
      }))] };
    await settings.getByRole("button", { name: "刷新验收状态" }).click();
    await expect(result).toContainText("已完成 3 / 3 步");
    // Lucide controls also expose SVG graphics. Decode the actual PNG previews and verify their colors.
    await expect(result.locator("img")).toHaveCount(2);
    const verifyPreview = async (scope: typeof result, name: string, rgba: number[]) => {
      const image = scope.getByRole("img", { name, exact: true });
      await expect(image).toBeVisible();
      expect(await image.evaluate(async (element: HTMLImageElement) => {
        await element.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(element, 120, 67, 1, 1, 0, 0, 1, 1);
        return { width: element.naturalWidth, height: element.naturalHeight, rgba: [...ctx.getImageData(0, 0, 1, 1).data] };
      })).toEqual({ width: 240, height: 135, rgba });
    };
    await verifyPreview(result, "红色画面截图", [218, 51, 51, 255]);
    await verifyPreview(result, "蓝色画面截图", [48, 95, 214, 255]);
    await result.evaluate(element => element.scrollIntoView({ block: "center" }));
    await screenshot(app, "studio", "unity-self-test-result", page);
    await result.getByRole("button", { name: "放大红色画面截图" }).click();
    const preview = page.getByRole("dialog", { name: "红色画面截图" });
    await expect(preview).toBeVisible();
    await verifyPreview(preview, "红色画面截图", [218, 51, 51, 255]);
    await page.getByRole("button", { name: "关闭截图" }).click();
    await result.getByRole("button", { name: "清理自检" }).click();
    const clear = page.getByTestId("unity-self-test-clean");
    await clear.getByRole("button", { name: "取消", exact: true }).click();
    await expect(result).toBeVisible();
    await result.getByRole("button", { name: "清理自检" }).click();
    await clear.getByTestId("confirm-action").click();
    await expect(result).toHaveCount(0);
    expect(actions).toEqual([
      { action: "self-test", scenario: "full" }, { action: "pause" }, { action: "resume" },
      { action: "stop", runId: "self-run" }, { action: "resume" },
      { action: "self-test", scenario: "visual", previousId: id }, { action: "clean-self-test", id: nextId },
    ]);
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
  } finally { await studio.close(); }
});
