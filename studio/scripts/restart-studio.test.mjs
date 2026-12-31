import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { activate, createStage, rotateRestartBackups, verifyStage } from "./restart-files.mjs";
import { retireWhenIdle } from "./runtime-handover.mjs";

describe("用户发起的执行服务换版", () => {
  it("只轮换五份可读的重启备份，保留专项及混有其他文件的目录", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const base = mkdtempSync(join(tmpdir(), "amo-restart-rotation-"));
    try {
      const backups = Array.from({ length: 8 }, (_, i) => join(base, `backup-before-restart-2026-12-0${i + 1}T01-02-03-004Z`));
      const special = join(base, "backup-before-lead-permissions-20261201");
      for (const dir of [...backups, special]) {
        mkdirSync(dir);
        const db = new DatabaseSync(join(dir, "studio.db"));
        db.exec("CREATE TABLE sessions(id TEXT)");
        db.close();
      }
      writeFileSync(join(backups[0], "keep.txt"), "keep");
      const latest = backups.at(-1);
      writeFileSync(join(latest, "studio.db"), "bad snapshot");
      await expect(rotateRestartBackups(base, latest)).rejects.toThrow();
      expect(backups.every(path => existsSync(path))).toBe(true);
      copyFileSync(join(backups[1], "studio.db"), join(latest, "studio.db"));
      await rotateRestartBackups(base, latest);
      expect(backups.map(path => existsSync(path))).toEqual([true, false, false, true, true, true, true, true]);
      expect(existsSync(join(special, "studio.db"))).toBe(true);
    } finally { await rm(base, { recursive: true, force: true }); }
  });

  it("托管会话允许交接时不等空闲，遇到暂时不能交接的调用后复查", async () => {
    let attempts = 0;
    await retireWhenIdle({
      probe: async () => ({ running: 3 }), check() {}, delayMs: 1,
      shutdown: async () => { throw new Error("不能关闭运行中的会话"); },
      transfer: async () => ++attempts === 2,
      progress: (count) => expect(count).toBe(3),
    });
    expect(attempts).toBe(2);
  });

  it("在空闲检查与关闭之间有新工作时保留原服务，等下次空闲再交接", async () => {
    const counts = [2, 0, 1, 0];
    const seen = [];
    let attempts = 0;
    await retireWhenIdle({
      probe: async () => ({ running: counts.shift() }), check() {}, delayMs: 1,
      shutdown: async () => ++attempts === 2, progress: (running) => seen.push(running),
    });
    expect(attempts).toBe(2);
    expect(seen).toEqual([2, 0, 1]);
    expect(counts).toHaveLength(0);
  });

  it("轮询期间窗口变更或用户取消，均不调用关闭接口", async () => {
    for (const reason of ["changed", "cancelled"]) {
      let changed = false;
      const controller = new AbortController();
      let attempts = 0;
      await expect(retireWhenIdle({
        signal: controller.signal, check: () => { if (changed) throw new Error(reason); },
        probe: async () => {
          if (reason === "changed") changed = true;
          else controller.abort(new Error(reason));
          return { running: 0 };
        },
        shutdown: async () => { attempts++; return true; }, progress() {},
      })).rejects.toThrow(reason);
      expect(attempts).toBe(0);
    }
  });
});

const roots = [];
const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  for (const root of roots.splice(0)) {
    writeFileSync(join(root, "含空格 Studio/.data/finish"), "");
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
});

async function fixture({ running = 0, buildExit = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-restart-"));
  roots.push(root);
  const studio = join(root, "含空格 Studio");
  for (const path of ["scripts", ".data", "bin", "node_modules/electron/dist"]) mkdirSync(join(studio, path), { recursive: true });
  copyFileSync(new URL("./restart-studio.mjs", import.meta.url), join(studio, "scripts/restart-studio.mjs"));
  copyFileSync(new URL("./runtime-handover.mjs", import.meta.url), join(studio, "scripts/runtime-handover.mjs"));
  writeFileSync(join(studio, "node_modules/electron/dist/electron.exe"), "");
  copyFileSync(new URL("./restart-files.mjs", import.meta.url), join(studio, "scripts/restart-files.mjs"));
  writeFileSync(join(studio, "scripts/restart-build.mjs"), `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    writeFileSync("build-ran.txt", "");
    for (const file of ["host/bin.js", "host/restart-signature.js", "app/main.js", "app/preload.cjs", "ui/index.html", "ui/notes.html", "ui/reviewer.html", "notes/main.js", "updates/index.js", "locate/index.js", "protocol/index.js", "traymenu/index.js", "reviewer/index.js"]) {
      const [pkg, name] = file.split("/");
      const target = join(process.argv[2], "packages", pkg, "dist", name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, name === "restart-signature.js" ? 'exports.restartSignature = root => require("fs").existsSync(root+"/.data") ? JSON.parse(require("fs").readFileSync(root+"/.data/host.json")).restartSignature : "same";' : "new");
    }
    process.exit(${buildExit});
  `);
  mkdirSync(join(studio, "packages/app/dist"), { recursive: true });
  writeFileSync(join(studio, "packages/app/dist/main.js"), "old");
  writeFileSync(join(studio, ".data/host-token"), "fixture-token");
  const shutdowns = [];
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/health") return response.end(JSON.stringify({ ok: true, pid: process.pid, running }));
    shutdowns.push({ method: request.method, authorization: request.headers.authorization });
    response.statusCode = 409;
    response.end(JSON.stringify({ ok: false, running: 1 }));
  });
  servers.push(server);
  // Tests stay in the repository's reserved range; EADDRINUSE just tries the next port.
  for (let port = 47999; port >= 47900; port--) {
    const listening = await new Promise((done) => {
      const failed = () => done(false);
      server.once("error", failed);
      server.listen(port, "127.0.0.1", () => { server.removeListener("error", failed); done(true); });
    });
    if (listening) break;
  }
  if (!server.listening) throw new Error("No test port available");
  writeFileSync(join(studio, ".data/host.json"), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, restartSignature: "same" }));
  return {
    studio, shutdowns,
    run: (args = [], observe) => new Promise((done, reject) => {
      const child = spawn(process.execPath, [join(studio, "scripts/restart-studio.mjs"), ...args], {
        cwd: root, env: { ...process.env, PATH: `${join(studio, "bin")};${process.env.PATH}` }, windowsHide: true,
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; observe?.(output); });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => done({ code, output }));
    }),
  };
}

describe.skipIf(process.platform !== "win32")("源码版双击重启", () => {
  it("明确等待空闲时不切换忙碌的窗口，后台身份变化立即取消等待", async () => {
    const { studio, shutdowns, run } = await fixture({ running: 1 });
    const data = join(studio, ".data");
    const exe = join(studio, "node_modules/electron/dist/electron.exe");
    writeFileSync(join(data, "shell.json"), JSON.stringify({ pid: process.pid, hostPid: process.pid, desktopRestart: true, exe }));
    const result = await run(["--wait-idle"], output => {
      if (output.includes("还有 1 个会话或后台任务")) writeFileSync(join(data, "host.json"), JSON.stringify({ pid: -1 }));
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("等待期间窗口或后台已切换");
    expect(shutdowns).toEqual([]);
    expect(readFileSync(join(studio, "packages/app/dist/main.js"), "utf8")).toBe("old");
  }, 15000);

  it("已退出桌面时直接接回忙碌的后台，不要求旧窗口，也不请求关闭", async () => {
    const { studio, shutdowns, run } = await fixture({ running: 1 });
    const data = join(studio, ".data");
    const host = JSON.parse(readFileSync(join(data, "host.json"), "utf8"));
    writeFileSync(join(data, "host.json"), JSON.stringify({ ...host, runtimePid: process.pid }));
    writeFileSync(join(data, "desktop-exit.json"), JSON.stringify({ runtimePid: process.pid, desktopPid: 2147483647 }));
    copyFileSync(process.execPath, join(studio, "node_modules/electron/dist/electron.exe"));
    writeFileSync(join(studio, "packages/app/index.js"), `
      const fs = require("fs");
      if (process.env.AMO_STUDIO_EXPECT_HOST !== "${process.pid}" || process.argv.some(arg => arg.startsWith("--amo-detach-desktop"))) process.exit(2);
      process.chdir(process.env.AMO_STUDIO_DATA_DIR);
      fs.writeFileSync("shell.json", JSON.stringify({pid:process.pid,hostPid:${process.pid},ready:true}));
      setInterval(()=>{ if(fs.existsSync("finish"))process.exit(0) },25);
      setTimeout(()=>process.exit(1),10000);
    `);
    expect(existsSync(join(data, "shell.json"))).toBe(false);
    const result = await run();
    expect(result.code, result.output).toBe(0);
    expect(shutdowns).toEqual([]);
    expect(JSON.parse(readFileSync(join(data, "shell.json"), "utf8"))).toMatchObject({ hostPid: process.pid, ready: true });
    expect(readFileSync(join(studio, "packages/app/dist/main.js"), "utf8")).toBe("new");
  }, 15000);

  it.each([
    { running: 0, expected: "new" },
    { running: 1, expected: "new" },
    { running: 1, mismatch: true, expected: "old" },
    { running: 1, broken: true, expected: "old" },
  ])("兼容时换界面，失败或不兼容时保留旧版 %o", async ({ running, mismatch, broken, expected }) => {
    const test = await fixture({ running });
    const exe = join(test.studio, "node_modules/electron/dist/electron.exe");
    copyFileSync(process.execPath, exe);
    const data = join(test.studio, ".data");
    if (mismatch) {
      const host = JSON.parse(readFileSync(join(data, "host.json"), "utf8"));
      writeFileSync(join(data, "host.json"), JSON.stringify({ ...host, restartSignature: "old" }));
    }
    const old = spawn(process.execPath, ["-e", "const fs=require('fs');setInterval(()=>{if(fs.existsSync('request'))process.exit(0)},30);setTimeout(()=>process.exit(1),10000)"], { cwd: data, windowsHide: true });
    try {
      const shell = { pid: old.pid, desktopRestart: true, hostPid: process.pid, exe, ready: true };
      writeFileSync(join(data, "shell.json"), JSON.stringify(shell));
      writeFileSync(join(test.studio, "packages/app/index.js"), `
        const fs=require("fs");
        const build=fs.readFileSync("packages/app/dist/main.js","utf8");
        process.chdir(process.env.AMO_STUDIO_DATA_DIR);
        if(process.argv.includes("--amo-detach-desktop=${old.pid}")) { fs.writeFileSync("request",""); process.exit(0); }
        if(process.env.AMO_STUDIO_EXPECT_HOST !== "${process.pid}") process.exit(2);
        const publish = ready => fs.writeFileSync("shell.json",JSON.stringify({... ${JSON.stringify(shell)}, pid:process.pid, ready}));
        publish(false);
        // A process and host.json alone must not pass: this candidate exits before mounting the page.
        if (${!!broken} && build==="new") setTimeout(()=>process.exit(3),500);
        else setTimeout(()=>publish(true),380);
        setInterval(()=>{ if(fs.existsSync("finish") || !fs.existsSync("shell.json"))process.exit(0) },25);
        setTimeout(()=>process.exit(1),12000);
      `);
      const result = await test.run();
      expect(result.output).toContain(broken ? "已重新打开上一版" : "原后台仍在运行");
      expect(result.code).toBe(broken ? 1 : 0);
      expect(JSON.parse(readFileSync(join(data, "shell.json"), "utf8")).ready).toBe(true);
      expect(readFileSync(join(test.studio, "packages/app/dist/main.js"), "utf8")).toBe(expected);
      expect(test.shutdowns).toHaveLength(running ? 0 : 1);
      expect(existsSync(join(data, "restart.lock"))).toBe(false);
    } finally {
      writeFileSync(join(data, "finish"), "");
      if (old.exitCode === null) old.kill();
    }
  }, 15000);

  it("第二个目录无法切换时复原第一个，且不触碰当前后台产物", async () => {
    const { studio } = await fixture();
    const stage = createStage(studio);
    mkdirSync(join(stage, "packages/app/dist"), { recursive: true });
    writeFileSync(join(stage, "packages/app/dist/main.js"), "new");
    expect(() => verifyStage(studio, stage)).toThrow("缺少构建产物");
    expect(() => activate(studio, stage, true)).toThrow();
    expect(readFileSync(join(studio, "packages/app/dist/main.js"), "utf8")).toBe("old");
  });

  it("有会话时只交换工作台和界面产物，失败后一起回退，执行服务始终不动", async () => {
    const { studio } = await fixture();
    const stage = createStage(studio);
    const targets = ["host/dist/desktop/host.js", "app/dist/main.js", "ui/dist/index.html"];
    for (const root of [studio, stage]) {
      for (const path of [...targets, "host/dist/bin.js", "host/dist/http/runtime-bridge.js"]) {
        const filename = join(root, "packages", path);
        mkdirSync(dirname(filename), { recursive: true });
        writeFileSync(filename, root === stage ? "new" : "old");
      }
    }
    const read = (path) => readFileSync(join(studio, "packages", path), "utf8");
    const rollback = activate(studio, stage, true, true);
    expect(targets.map(read)).toEqual(["new", "new", "new"]);
    expect(read("host/dist/bin.js")).toBe("old");
    expect(read("host/dist/http/runtime-bridge.js")).toBe("old");
    rollback();
    expect(targets.map(read)).toEqual(["old", "old", "old"]);
  });

  it("旧版窗口有会话运行时不构建、不关闭后台，并释放重启锁", async () => {
    const test = await fixture({ running: 1 });
    const result = await test.run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("有会话正在运行");
    expect(test.shutdowns).toEqual([]);
    expect(existsSync(join(test.studio, "build-ran.txt"))).toBe(false);
    expect(existsSync(join(test.studio, ".data/restart.lock"))).toBe(false);
  });

  it("构建失败保留当前后台，中文空格路径可运行", async () => {
    const test = await fixture({ buildExit: 2 });
    const result = await test.run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("构建失败");
    expect(readFileSync(join(test.studio, "packages/app/dist/main.js"), "utf8")).toBe("old");
    expect(existsSync(join(test.studio, "build-ran.txt"))).toBe(true);
    expect(test.shutdowns).toEqual([]);
  });

  it("构建期间开始的会话由关闭接口保护，不强制中断", async () => {
    const test = await fixture();
    const result = await test.run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("构建期间有会话开始运行");
    expect(test.shutdowns).toEqual([{ method: "POST", authorization: "Bearer fixture-token" }]);
    expect(existsSync(join(test.studio, ".data/restart.lock"))).toBe(false);
  });
});
