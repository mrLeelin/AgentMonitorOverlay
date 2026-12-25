import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, studioRoot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("video notes keep adjacent frames with the chosen bot and never send on cancel", async () => {
  studio = await launchStudio();
  const { app, page, api } = studio;
  const dir = studio.workspace("video-notes");
  const name = "界面录屏.mp4";
  copyFileSync(join(studioRoot, "e2e", "fixtures", "viewer-video.mp4"), join(dir, name));
  const workspace = await api<Workspace>("POST", "/api/workspaces", { path: dir });
  const ids: string[] = [];
  for (const title of ["画面核对", "动效验收"]) ids.push((await api<{id:string}>("POST", "/api/bots", {
    name: title, purpose: "录屏核对", memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true })).id);
  const win = app.waitForEvent("window");
  await page.evaluate(target => (window as unknown as { amo: { openViewer(t: unknown): Promise<void> } }).amo.openViewer(target), { path: name, workspaceId: workspace.id });
  const viewer = await win;
  const video = viewer.getByTestId("file-preview-video");
  await expect(video).toHaveJSProperty("videoWidth", 160);
  const recording = process.env.AMO_RECORD_VIDEO_NOTES && join(studioRoot,"screenshots","studio","video-note-" + Date.now());
  if (recording) mkdirSync(recording,{recursive:true});
  let done = false;
  const record = async () => {
    if (!recording) return;
    for (let i = 0; !done && i < 200; i++) {
      const data = await app.evaluate(async ({BrowserWindow}) => {
        const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes("#viewer"))!;
        return (await win.webContents.capturePage()).toJPEG(90).toString("base64");
      });
      writeFileSync(join(recording, i + ".jpg"),Buffer.from(data,"base64"));
      await new Promise(resolve => setTimeout(resolve,100));
    }
  };
  const capturing = record();
  try {
  for (const [index, title, note, seconds] of [[1, "画面核对", "按钮位置偏右", 1.05], [2, "动效验收", "按钮开始淡出", 1.15]] as const) {
    await video.evaluate((v: HTMLVideoElement, time) => new Promise<void>(done => {
      v.addEventListener("seeked", () => done(), {once:true});
      v.currentTime = time;
    }), seconds);
    await viewer.getByLabel("视频帧批注").fill(note);
    await screenshot(app, "studio", "frame-" + index + "-1", viewer, "viewer");
    await viewer.getByText("截帧加入草稿").click();
    await expect(viewer.getByText(title, {exact:true})).toBeVisible();
    await screenshot(app, "studio", "frame-" + index + "-2", viewer, "viewer");
    await viewer.getByText(title, {exact:true}).click();
    const draft = viewer.getByTestId("bot-desktop-draft");
    await expect(viewer.getByRole("heading", {name:title})).toBeVisible();
    await expect(draft.locator("textarea")).toHaveValue(name + " · 第 " + seconds.toFixed(3) + " 秒\n" + note);
    await expect(draft.getByText(/图片已就绪/)).toBeVisible();
    const img = draft.getByAltText("视频帧-" + seconds.toFixed(3) + "s.png");
    await expect(img).toBeVisible();
    expect(await img.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const video = document.querySelector("video")!;
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(video,0,0);
      const expected = canvas.toDataURL();
      ctx.drawImage(image,0,0);
      return canvas.toDataURL() === expected;
    })).toBe(true);
    await screenshot(app, "studio", "frame-" + index + "-3", viewer, "viewer");
    await viewer.getByText("关闭草稿").click();
    await expect(draft).toHaveCount(0);
  }
  expect(await api("GET","/api/bot-requests")).toEqual([]);
  for (const id of ids) expect(await api("GET","/api/bots/" + id + "/chats")).toEqual([]);
  } finally {
    done = true;
    await capturing;
  }
});

test("the viewer plays local video, seeks, and pauses when showing changes", async () => {
  studio = await launchStudio({ mockModel: false });
  const { app, page } = studio;
  const dir = studio.workspace("clips");
  const name = "演示 #1.MP4";
  copyFileSync(join(studioRoot, "e2e", "fixtures", "viewer-video.mp4"), join(dir, name));
  copyFileSync(join(studioRoot, "e2e", "fixtures", "viewer-video.webm"), join(dir, "clip.webm"));
  writeFileSync(join(dir, "broken.mp4"), "invalid video");
  execFileSync("git", ["-C", dir, "init", "-q"], { windowsHide: true });
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const open = (path: string) =>
    page.evaluate((target) => (window as unknown as { amo: { openViewer(t: unknown): Promise<void> } }).amo.openViewer(target), { path, workspaceId: workspace.id });

  const newWindow = app.waitForEvent("window");
  await open(name);
  const viewer = await newWindow;
  const video = viewer.getByTestId("file-preview-video");
  await expect(video).toBeVisible();
  await expect(video).toHaveJSProperty("controls", true);
  await expect(video).toHaveJSProperty("videoWidth", 160);
  await expect(video).toHaveJSProperty("paused", true);
  await video.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0.1);
  await video.press("Space");
  await expect(video).toHaveJSProperty("paused", true);
  // Chromium paints the native timeline near the bottom of the video, outside the page's DOM.
  const player = (await video.boundingBox())!;
  const timelineY = player.y + player.height - 22;
  await viewer.mouse.move(player.x + 45, timelineY);
  await viewer.mouse.down();
  await viewer.mouse.move(player.x + player.width * 0.65, timelineY, { steps: 5 });
  await viewer.mouse.up();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.seeking && el.readyState >= 2 && el.currentTime >= 3 && el.currentTime < 4)).toBe(true);
  await screenshot(app, "studio", "viewer-video", viewer, "viewer");

  await video.press("Space");
  await expect(video).toHaveJSProperty("paused", false);
  await viewer.getByTestId("viewer-mode-changes").click();
  await expect(video).toHaveJSProperty("paused", true);
  await viewer.getByTestId("viewer-mode-file").click();
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThanOrEqual(3);
  await viewer.getByTestId("viewer-reload").click();
  await expect(video).toHaveJSProperty("videoWidth", 160);
  await expect(video).toHaveJSProperty("currentTime", 0);

  await open("clip.webm");
  await expect(viewer.getByTestId("viewer-name")).toHaveText("clip.webm");
  await expect(video).toHaveJSProperty("videoWidth", 160);
  await video.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0.1);

  await open("broken.mp4");
  await expect(viewer.getByRole("alert")).toContainText("无法播放这个视频");
  await expect(video).toBeHidden();
  await viewer.getByTestId("viewer-back").click();
  await expect(video).toBeVisible();
  await expect(video).toHaveJSProperty("paused", true);
});
