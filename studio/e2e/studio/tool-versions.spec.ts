import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { checkoutRepository, GITHUB_REPO } from "@amo-studio/updates";
import type { VersionStatus } from "../../packages/app/src/version-view.js";
import { packedApp } from "../support/packed.js";
import { launchStudio, screenshot, studioRoot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
type VersionWindow = { amo: { versions: { update(action: { action: "check" }): Promise<void>; status(): Promise<VersionStatus> } } };
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("工具版本：切换页签不中断发布，失败自动展开完整日志，重开设置后仍能查阅", async () => {
  test.skip(!!packedApp, "打包仅在源码版提供");
  studio = await launchStudio();
  const { page, app, dataDir } = studio;
  await app.evaluate(() => {
    const g = globalThis as { __amoReleaseRun?: (root: string, args: string[], output: (text: string, type?: string) => void) => Promise<void>; __endTestRelease?: () => void };
    g.__amoReleaseRun = async (_root, _args, output) => {
      output("GitHub 权限、分支和提交已核对");
      output("install", "stage");
      output("已完成依赖安装");
      output("types", "stage");
      output("类型检查通过");
      output("tests", "stage");
      output("正在运行自动化测试 · Vitest");
      await new Promise<void>((resolve) => { g.__endTestRelease = resolve; });
      output("测试输出中间段落\n".repeat(13000), "stdout");
      output(" FAIL  packages/app/src/tool-versions.test.ts > 更新提示", "stderr");
      output("第一个断言错误：期望 5，实际为 4", "stderr");
      output("    at mock-test.ts:12:4", "stderr");
      output("    at test-runner.ts:27:15", "stderr");
      output(" FAIL  packages/updates/src/installer.test.ts > 同步更新状态", "stderr");
      output("最后一个断言错误：更新状态未写回", "stderr");
      output("    at installer.test.ts:62:5\n".repeat(30), "stderr");
      output("Caused by: Error: Worker exited unexpectedly", "stderr");
      output("    at child_process:52:9\n".repeat(10), "stderr");
      output("全部失败用例（2）", "stderr");
      output("tool-versions.test.ts › 更新提示\n第一个断言错误：期望 5，实际为 4", "stderr");
      output("installer.test.ts › 同步更新状态\n最后一个断言错误：更新状态未写回", "stderr");
      output("Authorization: Bearer should-be-masked", "stderr");
      output("发布停下了：自动化测试有 2 项失败，涉及 2 个文件。首个出错文件为 tool-versions.test.ts。", "stderr");
      throw new Error("命令退出码 1");
    };
  });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "环境与维护" }).click();
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  await tab("版本发布").click();
  const build = page.getByRole("region", { name: "打包与分发" });
  await build.getByRole("textbox", { name: "公开说明" }).fill("测试保留发布说明");
  await build.getByRole("button", { name: "确认仓库与版本" }).click();
  await build.getByRole("checkbox").check();
  await build.getByRole("button", { name: "确认公开发布" }).click();
  const result = page.getByRole("region", { name: "打包结果" });
  await expect(result.getByRole("listitem", { name: "自动化测试，进行中" })).toBeVisible();
  await expect(result.locator('[data-state="done"]')).toHaveCount(3);
  await expect(result.getByLabel("完整发布日志")).toContainText("正在运行自动化测试");
  await expect(result.locator(".release-timing time")).not.toHaveText("00:00");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "maintenance-release-running", page);
  await result.getByRole("button", { name: "发布日志" }).click();
  await tab("工具检查").click();
  await expect(tab("版本发布")).toContainText("3/6");
  await app.evaluate(() => (globalThis as { __endTestRelease?: () => void }).__endTestRelease?.());
  await expect(tab("版本发布")).toContainText("失败");
  await tab("版本发布").click();
  const log = result.getByLabel("完整发布日志");
  await expect(log).toContainText("最后一个断言错误");
  await expect(log).toContainText("GitHub 权限、分支和提交已核对");
  await expect(log).not.toContainText("should-be-masked");
  await expect(result.getByRole("listitem", { name: "上传发布，未执行" })).toBeVisible();
  await expect(result.getByRole("alert")).toContainText("自动化测试有 2 项失败");
  await expect(result.getByRole("alert")).toContainText("测试进程意外退出");
  const mark = log.locator("mark");
  await expect(mark).toContainText("tool-versions.test.ts");
  const markerOffset = () => mark.evaluate((el) => Math.abs(el.getBoundingClientRect().top - el.parentElement!.getBoundingClientRect().top));
  await expect.poll(markerOffset).toBeLessThan(20);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "maintenance-release-failure", page);
  await result.getByRole("button", { name: "失败用例（2）" }).click();
  await expect(mark).toContainText("全部失败用例（2）");
  await result.getByRole("button", { name: "进程异常" }).click();
  await expect(mark).toContainText("Worker exited unexpectedly");
  await expect.poll(markerOffset).toBeLessThan(20);
  await result.getByRole("button", { name: "到开头" }).click();
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
  await result.getByRole("button", { name: "定位错误" }).click();
  await expect(mark).toContainText("tool-versions.test.ts");
  await expect.poll(markerOffset).toBeLessThan(20);
  await result.getByRole("button", { name: "到末尾" }).click();
  await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  await result.getByRole("button", { name: "复制完整日志" }).click();
  await result.getByRole("button", { name: "复制日志路径" }).click();
  const copied = await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied);
  expect(copied?.[1]).toContain(join(dataDir, "logs", "releases"));
  expect(copied?.[0] === readFileSync(copied![1]!, "utf8")).toBe(true);
  expect(copied![0]!.length).toBeGreaterThan(90000);
  await page.getByRole("button", { name: "返回修改" }).click();
  await expect(build.getByRole("textbox", { name: "公开说明" })).toHaveValue("测试保留发布说明");
  await page.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await tab("版本发布").click();
  await expect(result.getByLabel("完整发布日志")).toContainText("第一个断言错误");
  const history = page.locator(".release-history");
  await history.locator("summary").click();
  await history.getByRole("button", { name: /测试版/ }).click();
  await expect(history.getByLabel("完整发布日志")).toContainText("最后一个断言错误");
});

test("工具版本：测试版完成后六步全通过，转正只走三步，保留两次记录", async () => {
  test.skip(!!packedApp, "打包仅在源码版提供");
  studio = await launchStudio();
  const { app, page } = studio;
  await app.evaluate(() => {
    const g = globalThis as { __amoReleaseRun?: (root: string, args: string[], output: (text: string, type?: string) => void) => Promise<void> };
    g.__amoReleaseRun = async (_root, args, output) => {
      for (const step of args.includes("github-promote") ? ["verify", "assets", "promote"] : ["verify", "install", "types", "tests", "package", "upload"]) {
        output(step, "stage");
        output("已完成 " + step);
      }
    };
  });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "环境与维护" }).click();
  await page.getByRole("tab", { name: "版本发布" }).click();
  const build = page.getByRole("region", { name: "打包与分发" });
  const result = page.getByRole("region", { name: "打包结果" });
  const confirm = async (label: string) => {
    await build.getByRole("button", { name: "确认仓库与版本" }).click();
    await build.getByRole("checkbox").check();
    await build.getByRole("button", { name: label }).click();
  };
  await confirm("确认公开发布");
  await expect(result.locator("li[data-state=done]")).toHaveCount(6);
  await result.getByRole("button", { name: "逐项清单" }).click();
  await expect(result.locator("ol.release-steps")).toHaveAttribute("data-vertical", "true");
  await screenshot(app, "studio", "maintenance-release-done", page);
  await result.getByRole("button", { name: "准备转为正式版" }).click();
  await confirm("确认转为正式版");
  await expect(result.locator("li[data-state=done]")).toHaveCount(3);
  await expect(page.locator(".release-history summary")).toHaveText("发布记录 · 2");
});

test("工具版本：Android 可单独选择、随 Studio 发布、分享签名包并独立转正", async () => {
  test.skip(!!packedApp, "打包仅在源码版提供");
  studio = await launchStudio();
  const { app, page } = studio;
  await app.evaluate(() => {
    const g = globalThis as { __amoReleaseRun?: (root: string, args: string[], output: (text: string, type?: string) => void) => Promise<void> };
    g.__amoReleaseRun = async (_root, args, output) => {
      for (const step of args.includes("github-promote") ? ["verify", "assets", "promote"] : ["verify", "install", "types", "tests", "package", "upload"]) output(step, "stage");
    };
  });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "环境与维护" }).click();
  await page.getByRole("tab", { name: "版本发布" }).click();
  const build = page.getByRole("region", { name: "打包与分发" });
  const result = page.getByRole("region", { name: "打包结果" });
  const tool = build.getByRole("combobox", { name: "选择工具" });
  await tool.selectOption("android");
  await expect(build.getByRole("button", { name: "本地 ZIP" })).toBeDisabled();
  await expect(build).toContainText("签名 APK");
  await tool.selectOption("studio");
  await build.getByLabel("同时发布 Android").check();
  const version = await build.getByLabel("Android 版本号").inputValue();
  await screenshot(app, "studio", "maintenance-android-form", page);
  const confirm = async (label: string) => {
    await build.getByRole("button", { name: "确认仓库与版本" }).click();
    await expect(build.locator(".version-preview")).toContainText("Android");
    await build.getByRole("checkbox").check();
    await build.getByRole("button", { name: label }).click();
  };
  await confirm("确认公开发布");
  await result.getByRole("button", { name: "复制 APK 下载链接" }).click();
  const copied = await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied);
  expect(copied?.[0]).toContain(`/releases/download/amo-android-v${version}/Studio-Remote-${version}.apk`);
  await result.getByRole("button", { name: "安装二维码" }).click();
  await expect(result.getByRole("img", { name: "Android 安装二维码" })).toHaveAttribute("src", /^data:image\/png/);
  await expect(result.getByRole("img", { name: "Android 安装二维码" })).toBeInViewport({ ratio: 0.99 });
  await screenshot(app, "studio", "maintenance-android-share", page);
  await expect(page.locator(".release-history summary")).toHaveText("发布记录 · 2");
  await result.getByRole("button", { name: "准备转为正式版" }).click();
  await expect(tool).toHaveValue("android");
  await confirm("确认转为正式版");
  await expect(page.locator(".release-history summary")).toHaveText("发布记录 · 3");
  await expect(result.getByRole("button", { name: "安装二维码" })).toBeVisible();
});

test("工具版本：便携版直接检查 GitHub，隐藏打包操作", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-versions-"));
  writeFileSync(join(root, "amo-studio.json"), JSON.stringify({ dataDir: "data" }));
  mkdirSync(join(root, "amo-home"));
  studio = await launchStudio({ root, portable: { dir: root, dataDir: join(root, "data") } });
  const { page, app } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "环境与维护" }).click();
  await expect(page.getByRole("tab", { name: "版本发布" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "工具版本" })).toHaveCount(0);
  const attempts = await page.evaluate(async () => {
    const versions = (window as unknown as { amo: { versions: Record<string, (arg?: unknown) => Promise<unknown>> } }).amo.versions;
    const results = await Promise.allSettled([versions.catalog!(), versions.prepare!({ action: "test", tool: "studio", version: "0.9.99" }), versions.start!("invalid")]);
    return results.map((r) => r.status);
  });
  expect(attempts).toEqual(["rejected", "rejected", "rejected"]);
  await expect(page.getByLabel("更新通道")).toBeVisible();
  await screenshot(app, "studio", "versions-portable", page);
});

test("工具版本：右下角提醒和关闭、更新进度、异常及重试", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const publish = async (v: string) => {
    await app.evaluate((_electron, value) => {
      const test = globalThis as { __amoUpdateFetch?: typeof fetch; __resume?: () => void };
      test.__amoUpdateFetch = async input => {
        const url = String(input), tag = "amo-studio-v" + value;
        const asset = (name: string, size: number, digest: string) => ({ name, state: "uploaded", size, digest: "sha256:" + digest });
        if (url.startsWith("https://api.github.com/")) return Response.json([{
          tag_name: tag, draft: false, prerelease: false, body: "进度可查看，下载完成后可手动重启。",
          assets: [asset(tag + "-standalone-win.zip", 167418506, "a".repeat(64)), asset(tag + "-standalone.json", 1, "b".repeat(64))],
        }]);
        return new Response("x");
      };
    }, v);
    const error = await page.evaluate(() => (window as unknown as VersionWindow).amo.versions.update({ action: "check" }).then(() => "", err => String(err)));
    if (packedApp) expect(error).toContain("SHA-256");
    else expect(error).toBe("");
    await expect(page.locator(".tb-update")).toHaveCount(0);
  };
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  await publish("0.9.97");
  const notice = page.getByTestId("version-notice");
  await expect(notice).toContainText("0.9.97");
  await screenshot(app, "studio", "versions-notice", page);
  await notice.getByRole("button", { name: "关闭更新提示" }).click();
  await page.reload();
  await expect(page.locator(".nav-settings .version-dot")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await publish("0.9.98");
  await notice.getByRole("button", { name: "查看更新" }).click();
  const area = page.getByRole("region", { name: "当前版本" });
  const item = area.getByTestId("version-studio");
  await item.locator("summary").click();
  await expect(item).toContainText("进度可查看");
  await item.getByRole("button", { name: /^(安装独立版|更新)$/ }).click();
  await item.getByRole("button", { name: /^(安装|更新至) 0.9.98$/ }).click();
  // Standalone copies also verify and retain the original full program before their first switch.
  await expect(area.getByRole("alert")).toContainText("SHA-256", { timeout: 60000 });
  await expect(area.getByRole("button", { name: /^(安装独立版|更新)$/ })).toBeEnabled();
});

test("工具版本：分支尚未同步时停在第一步并保留发布说明", async () => {
  test.skip(!!packedApp, "打包仅在源码版提供");
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_RELEASE_ERROR: "分支 Lin/BaseBranch · 本地 85f5f6d7 · GitHub 97fae94e。还有 1 个本地提交未推送。请将要发布的改动提交并推送到 origin 后重新核对。" } });
  const { page, app } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "环境与维护" }).click();
  await page.getByRole("tab", { name: "版本发布" }).click();
  const build = page.getByRole("region", { name: "打包与分发" });
  const notes = build.getByRole("textbox", { name: "公开说明" });
  await notes.fill("发布工具版本与更新提醒");
  await build.getByRole("button", { name: "确认仓库与版本" }).click();
  await expect(build.getByRole("alert")).toContainText("还有 1 个本地提交未推送");
  await expect(build.getByRole("button", { name: "确认公开发布" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "打包结果" })).toHaveCount(0);
  await screenshot(app, "studio", "versions-preflight", page);
  await expect(build.getByLabel("完整发布日志")).toContainText("还有 1 个本地提交未推送");
  await page.getByRole("button", { name: "刷新分支状态" }).click();
  await expect(notes).toHaveValue("发布工具版本与更新提醒");
  await expect(build.getByRole("alert")).toHaveCount(0);
});

test("工具版本：源码打包与分发、版本校验、窄窗口和独立更新", async () => {
  test.skip(!!packedApp, "打包仅在源码版提供");
  studio = await launchStudio();
  const { page, app } = studio;
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByLabel("搜索设置").fill("分发");
  await dialog.getByLabel("搜索设置").press("Enter");
  await expect(dialog.getByRole("heading", { name: "环境与维护" })).toBeVisible();
  const version = JSON.parse(readFileSync(join(studioRoot, "packages", "app", "package.json"), "utf8")).version;
  await expect(dialog.getByRole("region", { name: "当前版本" })).toContainText(version);
  await expect(dialog).toContainText("暂无发布");
  await expect(dialog.getByTestId("maintenance-mode")).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "工具版本" })).toHaveCount(0);
  await dialog.getByRole("tab", { name: "版本发布" }).click();
  await expect(dialog.getByLabel("选择工具")).toHaveValue("studio");
  await expect(dialog.getByRole("button", { name: "发布测试版" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog).toContainText("GitHub origin");
  const notes = dialog.getByRole("textbox", { name: "公开说明", exact: true });
  await notes.fill("新增右下角更新提醒，支持在设置中查看工具版本。");
  await dialog.getByLabel("版本号", { exact: true }).fill("0.9.47");
  await expect(notes).toHaveValue("新增右下角更新提醒，支持在设置中查看工具版本。");
  const build = dialog.getByRole("region", { name: "打包与分发" });
  await screenshot(app, "studio", "versions-release-light", page);
  const windowCount = app.windows().length;
  await build.getByRole("button", { name: "确认仓库与版本" }).click();
  await expect(build).toContainText("新增右下角更新提醒，支持在设置中查看工具版本。");
  const confirm = build.getByRole("button", { name: "确认公开发布" });
  await expect(confirm).toBeDisabled();
  await build.getByRole("button", { name: "返回修改" }).click();
  await expect(notes).toHaveValue("新增右下角更新提醒，支持在设置中查看工具版本。");
  await build.getByRole("button", { name: "确认仓库与版本" }).click();
  await build.getByRole("checkbox").check();
  await expect(confirm).toBeEnabled();
  await screenshot(app, "studio", "versions-confirm", page);
  await confirm.click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoReleaseConfirmed?: boolean }).__amoReleaseConfirmed)).toBe(true);
  expect(app.windows().length).toBe(windowCount);
  await expect(dialog.getByRole("region", { name: "打包结果" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "本地 ZIP" }).click();
  await dialog.getByLabel("版本号", { exact: true }).fill("../1.0.0");
  await dialog.getByRole("button", { name: "核对便携包" }).click();
  await expect(build.getByRole("alert")).toContainText("版本号请填写");
  await dialog.getByRole("button", { name: "转为正式版" }).click();
  await expect(build.getByRole("button", { name: "确认仓库与版本" })).toBeDisabled();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.evaluate(() => localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })));
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await dialog.getByRole("button", { name: "环境与维护" }).click();
  await expect(dialog).toContainText("暂无发布");
  await screenshot(app, "studio", "versions-maintenance", page);
  await dialog.getByRole("tab", { name: "版本发布" }).click();
  await dialog.getByRole("button", { name: "确认仓库与版本" }).scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "versions-small", page);
  expect(await dialog.locator(".settings-page-content").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("工具版本：分块下载显示真实进度，重开设置后继续，正式版下载完成才显示顶栏更新", async () => {
  test.setTimeout(100_000);
  test.skip(process.platform !== "win32", "Windows ZIP");
  studio = await launchStudio();
  const { page, app, root } = studio;
  const tag = "amo-studio-v0.9.98", version = "0.9.98";
  const repo = checkoutRepository(studioRoot) ?? GITHUB_REPO;
  const pack = join(root, "fixture", "AMO Studio");
  const files = [
    { path: "AMO Studio.exe", data: randomBytes(256 * 1024) },
    { path: "resources/app/package.json", data: Buffer.from(JSON.stringify({ version, amoBuild: { mode: "standalone", tool: "studio", githubRepo: repo } })) },
  ];
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  for (const f of files) {
    const file = join(pack, f.path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, f.data);
  }
  const zipFile = join(root, "fixture.zip");
  execFileSync(join(process.env.SystemRoot!, "System32", "tar.exe"), ["-a", "-cf", zipFile, "-C", dirname(pack), "AMO Studio"], { windowsHide: true });
  const zip = readFileSync(zipFile);
  const manifest = Buffer.from(JSON.stringify({ tool: "studio", version, exe: files[0]!.path, files: files.map(f => ({ path: f.path, size: f.data.length, sha256: digest(f.data) })) }));
  const assets = [[tag + "-standalone-win.zip", zip], [tag + "-standalone.json", manifest]] as const;
  await app.evaluate((_electron, input) => {
    const g = globalThis as { __amoUpdateFetch?: typeof fetch; __qaContinue?: () => void; __zipRequests?: number };
    g.__amoUpdateFetch = async (url) => {
      if (String(url).startsWith("https://api.github.com/")) return Response.json([input.row]);
      if (String(url).endsWith(".json")) return new Response(Buffer.from(input.manifest, "base64"));
      g.__zipRequests = (g.__zipRequests ?? 0) + 1;
      const bytes = Buffer.from(input.zip, "base64");
      return new Response(new ReadableStream({
        start(controller) {
          const at = Math.ceil(bytes.length * 0.4);
          controller.enqueue(bytes.subarray(0, at));
          g.__qaContinue = () => { controller.enqueue(bytes.subarray(at)); controller.close(); };
        },
      }));
    };
  }, { zip: zip.toString("base64"), manifest: manifest.toString("base64"), row: { tag_name: tag, draft: false, prerelease: false,
    body: "独立更新与进度演示", assets: assets.map(([name, bytes]) => ({ name, size: bytes.length, digest: "sha256:" + digest(bytes), state: "uploaded" })) } });
  const open = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "环境与维护", exact: true }).click();
  };
  await open();
  const update = page.locator(".topbar .tb-update");
  await expect(update).toHaveCount(0);
  const check = page.evaluate(() => (window as unknown as VersionWindow).amo.versions.update({ action: "check" }));
  const item = page.getByTestId("version-studio");
  if (!packedApp) {
    await check;
    await item.getByRole("button", { name: /^(更新|安装独立版)$/ }).click();
    await item.getByRole("button", { name: /^(安装|更新至) 0.9.98$/ }).click();
  }
  const bar = item.getByRole("progressbar", { name: "下载更新包" });
  await expect(bar).toHaveAttribute("max", String(zip.length), { timeout: 60000 });
  await expect(bar).toHaveAttribute("value", String(Math.ceil(zip.length * 0.4)));
  await expect(item).toContainText("40%");
  await page.getByRole("button", { name: "关闭设置" }).click();
  await expect(update).toHaveCount(0);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  if (packedApp) await screenshot(app, "studio", "topbar-update-downloading", page);
  await open();
  await expect(bar).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "standalone-download", page);
  await app.evaluate(() => (globalThis as { __qaContinue?: () => void }).__qaContinue!());
  await check;
  await expect(bar).toHaveCount(0);
  if (packedApp) {
    const status = await page.evaluate(() => (window as unknown as VersionWindow).amo.versions.status());
    expect(status.updates).toMatchObject({ downloaded: version, installed: status.version, restart: false });
    expect(await app.evaluate(() => (globalThis as { __amoUpdateLaunch?: string }).__amoUpdateLaunch)).toBeUndefined();
    await page.getByRole("button", { name: "关闭设置" }).click();
    await page.reload();
    await expect(update).toHaveText("更新");
    await expect(update).toHaveAttribute("title", "更新并重启至 Studio " + version);
    await expect(update.locator("svg.lucide-circle-arrow-up")).toBeVisible();
    await expect(page.locator(".tb-activity + .tb-update + .wb-search-tools .search-box")).toBeVisible();
    await expect(page.getByTestId("version-notice")).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "topbar-update-ready", page);
    await update.click();
    await expect(update).toBeDisabled();
    await expect(update).toHaveText("更新中");
    await screenshot(app, "studio", "topbar-update-installing", page);
    await expect.poll(() => app.evaluate(() => (globalThis as { __amoUpdateLaunch?: string }).__amoUpdateLaunch), { timeout: 60000 }).toContain(join(version, "AMO Studio.exe"));
    expect(await app.evaluate(() => (globalThis as { __zipRequests?: number }).__zipRequests)).toBe(1);
    await expect(update).toHaveAttribute("title", "重启并使用 Studio " + version);
    await open();
    await expect(item.locator(".maint-current")).toHaveText(version);
    await expect(item.getByRole("button", { name: /重启并使用/ })).toBeVisible();
    await screenshot(app, "studio", "topbar-update-installed", page);
    return;
  }
  await expect(update).toHaveCount(0);
  await expect(item.locator(".maint-current")).toHaveText(version, { timeout: 20000 });
  await expect(item.getByRole("button", { name: packedApp ? /重启并使用/ : "打开独立版" })).toBeVisible();
  expect(await app.evaluate(() => (globalThis as { __amoUpdateLaunch?: string }).__amoUpdateLaunch)).toBeUndefined();
  await screenshot(app, "studio", "standalone-ready", page);
});
