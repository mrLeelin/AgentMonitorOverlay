import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { EditorLease } from "./background.js";
import { EditorOwner, type EditorLaunch } from "./editor-owner.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDir(root); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-editor-owner-")));
  roots.push(root);
  const launch: EditorLaunch = { editor: process.execPath, project: join(root, "隔离 工程"), logPath: join(root, "专属 日志.log"), startedAt: Date.now() };
  const file = join(root, "unity-editor-owner.v1.json");
  const birth = "134427516587561257";
  const observe = vi.fn(async () => ({ birth, matches: true }));
  const alive = vi.fn(() => true);
  return { root, file, launch, alive, birth, observe, create: () => new EditorOwner(root, alive, observe) };
}

it("keeps a surviving Editor protected across Host exit and clears only after confirmed exit", async () => {
  const { file, launch, alive, observe, create } = fixture();
  const original = create(), next = create();
  await original.noteEditor(100, launch);
  await original.noteEditor(100, launch);
  expect(observe).toHaveBeenCalledOnce();
  await expect(original.noteEditor(200, launch)).rejects.toThrow("尚未确认退出");
  original.release();
  expect(await next.blocker()).toContain("PID 100");
  expect(existsSync(file)).toBe(true);
  alive.mockReturnValue(false);
  expect(await next.blocker()).toBeUndefined();
  expect(existsSync(file)).toBe(false);
});

it("distinguishes PID reuse by full creation time and does not reclaim by path mismatch alone", async () => {
  const { root, file, launch, birth, create } = fixture();
  await create().noteEditor(100, launch);
  const reader = (actual: string) => new EditorOwner(root, () => true, async () => ({ birth: actual, matches: false }));
  expect(await reader(birth).blocker()).toContain("无法确认");
  expect(existsSync(file)).toBe(true);
  expect(await reader("134427516587561258").blocker()).toBeUndefined();
  expect(existsSync(file)).toBe(false);
});

it("persists the provisional identity before probing and cannot let a late reply overwrite the next generation", async () => {
  const { file, root, launch, alive, birth, create } = fixture();
  let reply!: () => void;
  const first = new EditorOwner(root, alive, () => new Promise(resolve => { reply = () => resolve({ birth, matches: true }); }));
  const pending = first.noteEditor(100, launch);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: 100, hostPid: process.pid, ...launch });
  const uncertain = new EditorOwner(root, () => undefined, async () => undefined);
  expect(await uncertain.blocker()).toContain("无法确认");
  alive.mockReturnValue(false);
  first.release();
  await create().noteEditor(200, launch);
  reply();
  await pending;
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: 200, birth });
});

it("retains incomplete or damaged ownership files without trusting their PID", async () => {
  const { file, alive, observe, create } = fixture();
  writeFileSync(file, '{"pid":123');
  const next = create();
  expect(await next.blocker()).toContain("无法核对");
  next.release();
  expect(readFileSync(file, "utf8")).toBe('{"pid":123');
  expect(alive).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
});

it.runIf(process.platform === "win32")("serializes recovery on a private test pipe, not the installed Studio lease", async () => {
  const { alive, launch, create } = fixture();
  const pipe = "\\\\.\\pipe\\amo-unity-test-owner-" + randomUUID();
  const one = new EditorLease(pipe, create()), two = new EditorLease(pipe, create());
  try {
    await expect(one.noteEditor(100, launch)).rejects.toThrow("独占");
    expect(await one.acquire()).toBe(true);
    await one.noteEditor(100, launch);
    one.release();
    expect(await two.acquire()).toBe(false);
    expect(two.reason).toContain("PID 100");
    alive.mockReturnValue(false);
    expect(await two.acquire()).toBe(true);
    expect(two.reason).toBeUndefined();
  } finally {
    one.release();
    two.release();
  }
});

it.runIf(process.platform === "win32" && process.env.AMO_TEST_UNITY_METRICS === "1")("checks a disposable batch child's real start time and log without touching any user Editor", async () => {
  const { file, root, launch } = fixture();
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()", "--", "-batchmode", "-projectPath", launch.project, "-logFile", launch.logPath],
    { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const first = new EditorOwner(root), next = new EditorOwner(root);
  try {
    await first.noteEditor(child.pid!, launch);
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    expect(receipt.birth).toMatch(/^\d{17,20}$/);
    first.release();
    expect(await next.blocker()).toContain("仍在运行");
    writeFileSync(file, JSON.stringify({ ...receipt, logPath: launch.logPath + "-other" }));
    expect(await next.blocker()).toContain("无法确认");
    writeFileSync(file, JSON.stringify({ ...receipt, project: launch.project + "-other" }));
    expect(await next.blocker()).toContain("无法确认");
    expect(child.exitCode).toBeNull();
  } finally {
    const exit = once(child, "exit");
    child.stdin.end();
    await exit;
  }
  expect(await next.blocker()).toBeUndefined();
  expect(existsSync(file)).toBe(false);
}, 30_000);
