// The root restart-amo.bat restarts only this checkout and its .data, even when another Studio is installed.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { constants, getPriority, setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";
import { activate, commitStage, createStage, discardStage, rotateRestartBackups, verifyStage } from "./restart-files.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(studioRoot, ".data");
const electron = join(studioRoot, "node_modules", "electron", "dist", "electron.exe");
const lockFile = join(dataDir, "restart.lock");
const note = (message) => console.log(`[AMO Studio] ${message}`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function health(info) {
  const url = new URL(info.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("后台地址应为本机地址，请检查 .data/host.json。");
  const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error(`后台健康检查失败（HTTP ${response.status}）。`);
  const result = await response.json();
  if (result.ok !== true || result.pid !== info.pid || !Number.isSafeInteger(result.running) || result.running < 0) throw new Error("后台进程信息不匹配，请检查 .data/host.json。");
  return result;
}

async function availablePort(preferred) {
  const ports = [...new Set([preferred, ...Array.from({ length: 100 }, (_, index) => 47900 + index)])];
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 47900 || port > 47999) continue;
    const free = await new Promise((resolvePort) => {
      const server = createServer();
      server.once("error", () => resolvePort(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolvePort(true)));
    });
    if (free) return port;
  }
  throw new Error("47900–47999 端口均不可用，请关闭占用端口的程序后重试。");
}

const currentHost = () => readJson(join(dataDir, "host.json"));
const currentShell = () => readJson(join(dataDir, "shell.json"));
function checkOwner(host) {
  const owner = readJson(join(dataDir, "host.lock"));
  if (alive(owner) && owner !== (host?.runtimePid ?? host?.pid)) throw new Error("另一个执行服务正在启动，请稍后再试。");
}
const sameHost = (a, b) => !!a && a.pid === b?.pid && a.url === b.url && a.startedAt === b.startedAt && a.runtimePid === b.runtimePid;
const desktopOf = (shell, host) => shell?.desktopRestart === true && shell.hostPid === host.pid && alive(shell.pid) && resolve(shell.exe).toLowerCase() === electron.toLowerCase();
function leftInBackground(host) {
  const exit = readJson(join(dataDir, "desktop-exit.json"));
  return !!exit && exit.runtimePid === host.runtimePid && alive(host.runtimePid) &&
    Number.isSafeInteger(exit.desktopPid) && exit.desktopPid > 0 && !alive(exit.desktopPid);
}

async function waitForExit(...pids) {
  const deadline = Date.now() + 20000;
  while (pids.some(alive)) {
    if (Date.now() > deadline) throw new Error("Studio 尚未完全退出，已保留现有文件。");
    await delay(200);
  }
}

async function requestShutdown(host, successor) {
  if (!sameHost(host, currentHost())) throw new Error("构建期间后台已切换，请重新运行。");
  if (successor) {
    const accepted = await successor.transfer(host);
    if (successor.keptPid) note("Codex 已由独立进程托管，正在切换执行服务。");
    return accepted;
  }
  const token = readFileSync(join(dataDir, "host-token"), "utf8").trim();
  const response = await fetch(new URL("/api/shutdown", host.url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ expectedPid: host.pid }), signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (response.status === 409) return false;
  if (!response.ok) throw new Error(`关闭后台失败（HTTP ${response.status}）。`);
  return true;
}

// Only an explicit source restart requests a handover. Address the resident process by its
// own loopback endpoint: the public Host disappears during this very request.
async function replaceHost(host, businessSignature) {
  if (!sameHost(host, currentHost()) || !alive(host.runtimePid) || !Number.isInteger(host.runtimePort) ||
      host.runtimePort < 47900 || host.runtimePort > 47999 || host.bridge !== 1) throw new Error("不能确认执行服务的身份，未切换 Host。");
  const url = "http://127.0.0.1:" + host.runtimePort + "/api/runtime";
  const check = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  const owner = await check.json();
  if (!check.ok || owner.runtimePid !== host.runtimePid || owner.hostPid !== host.pid || owner.bridge !== host.bridge) throw new Error("执行服务已更换。");
  const token = readFileSync(join(dataDir, "host-token"), "utf8").trim();
  const result = await fetch(url + "/restart-host", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ expectedPid: host.pid, expectedRuntimePid: host.runtimePid, bridge: host.bridge, fromBusiness: host.businessSignature, businessSignature }),
    signal: AbortSignal.timeout(35000), redirect: "error",
  });
  const receipt = await result.json();
  if (!result.ok) throw new Error(receipt.error?.message ?? "工作台 Host 切换失败。");
  const next = currentHost();
  if (!next || next.pid === host.pid || next.pid !== receipt.hostPid || next.url !== host.url ||
      next.runtimePid !== host.runtimePid || next.runtimePort !== host.runtimePort || next.restartSignature !== host.restartSignature ||
      (businessSignature && (receipt.businessSignature !== businessSignature || next.businessSignature !== businessSignature))) {
    throw new Error("未确认新 Host 接回原执行服务。");
  }
  await health(next);
  return next;
}

async function spawnShell(args, env) {
  const child = spawn(electron, ["packages/app", ...args], { cwd: studioRoot, env, detached: true, stdio: "ignore", windowsHide: args.length > 0 });
  await new Promise((done, reject) => {
    child.once("spawn", done);
    child.once("error", reject);
  });
  child.unref();
  return child.pid;
}

async function detach(shell, host) {
  if (!desktopOf(shell, host) || currentShell()?.pid !== shell.pid) throw new Error("当前窗口不支持单独重启，已保留后台。请等会话结束后再重启一次。");
  const signal = await spawnShell(["--amo-detach-desktop=" + shell.pid], launchEnvironment());
  await waitForExit(shell.pid, signal);
}

function launchEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|ANTHROPIC_|AMO_STUDIO_|NO_COLOR$|FORCE_COLOR$|COLOR$|TERM$|ELECTRON_RUN_AS_NODE$)/i.test(key)) delete env[key];
  }
  env.AMO_STUDIO_DATA_DIR = dataDir;
  env.AMO_STUDIO_RESTART = "1";
  return env;
}

async function buildCandidate(stage) {
  note("正在单独构建当前文件夹中的源码……");
  const priority = getPriority();
  try {
    setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
    const code = await new Promise((done, reject) => {
      const child = spawn(process.execPath, [join(studioRoot, "scripts/restart-build.mjs"), stage], { cwd: studioRoot, stdio: "inherit", windowsHide: true });
      child.once("error", reject);
      child.once("exit", done);
    });
    if (code !== 0) throw new Error("编译或打包失败。");
    verifyStage(studioRoot, stage);
    const { restartSignature, businessBuild } = await import(pathToFileURL(join(stage, "packages/host/dist/restart-signature.js")).href);
    const business = businessBuild?.(join(stage, "packages/host/dist"));
    return { signature: restartSignature(stage), restartSignature, business, businessBuild };
  } catch (error) {
    throw new Error("构建失败，当前程序未切换。" + error.message);
  } finally {
    setPriority(0, priority);
  }
}

function backupDatabase() {
  if (!existsSync(join(dataDir, "studio.db"))) return;
  const backupDir = join(dataDir, `backup-before-restart-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  for (const name of ["studio.db", "studio.db-wal", "studio.db-shm", "studio.db-journal"]) {
    if (!existsSync(join(dataDir, name))) continue;
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(join(dataDir, name), join(backupDir, name));
  }
  return backupDir;
}

async function launch(kept, preferredPort, attempt, signature) {
  const env = launchEnvironment();
  env.AMO_STUDIO_PORT = String(kept ? new URL(kept.url).port : await availablePort(preferredPort));
  if (kept) env.AMO_STUDIO_EXPECT_HOST = String(kept.pid);
  attempt.pid = await spawnShell([], env);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (!alive(attempt.pid)) throw new Error("Studio 启动失败，请检查 .data/host.log。");
    const shell = currentShell();
    const host = currentHost();
    if (shell?.pid === attempt.pid && host && shell.hostPid === host.pid && shell.ready === true) {
      if (kept && !sameHost(kept, host)) throw new Error("工作台未连回原后台。");
      if (signature && host.restartSignature !== signature) throw new Error("工作台与后台的构建版本不匹配。");
      await health(host);
      if (!alive(attempt.pid) || currentShell()?.pid !== attempt.pid || !sameHost(host, currentHost())) throw new Error("工作台或后台已退出。");
      return;
    }
    await delay(250);
  }
  throw new Error("未能确认工作台加载并连接实时消息。");
}

async function restart() {
  const waitIdle = process.argv.includes("--wait-idle");
  if (!existsSync(electron)) throw new Error("缺少 Electron，请先运行 studio/start-studio.cmd 安装依赖。");
  const host = currentHost();
  const shell = currentShell();
  checkOwner(host);
  const hostRunning = alive(host?.pid);
  if (!hostRunning && alive(host?.runtimePid)) throw new Error("执行服务还在运行，Host 暂未接通。请稍后再试。");
  const busy = hostRunning && (await health(host)).running > 0;
  const hasDesktop = alive(shell?.pid);
  // Only an explicit exit receipt permits a windowless live update. Legacy
  // desktops and a new shell still connecting must not be mistaken for one.
  const canReopen = () => hasDesktop ? desktopOf(shell, host) : leftInBackground(host);
  if (busy && !canReopen()) throw new Error("有会话正在运行，当前窗口不支持单独重启。请等会话结束后再重启一次。");
  if (alive(shell?.pid) && resolve(shell.exe).toLowerCase() !== electron.toLowerCase()) throw new Error("当前数据目录由其他版本的 Studio 使用，请先关闭那个版本。");
  if (!hostRunning && hasDesktop) throw new Error("Studio 窗口仍在运行，但后台未响应。请先在托盘中退出 Studio 后重试。");

  const stage = createStage(studioRoot);
  let successor;
  let committed = false;
  try {
    const { signature, restartSignature, business, businessBuild } = await buildCandidate(stage);
    checkOwner(host);
    if (shell?.pid !== currentShell()?.pid || (busy && !canReopen()) || (hostRunning ? !sameHost(host, currentHost()) : alive(currentHost()?.pid))) throw new Error("构建期间窗口或后台已切换，请重新运行。");
    // An incompatible change has a different owner. Prepare it while the old version
    // serves all sessions, then hand over the data directory once the last job settles.
    const transfer = hostRunning && host.handover === 1 && host.restartSignature && signature !== host.restartSignature;
    // A supervised restart can wait for all work, including transferable sessions. The server
    // closes admission atomically and returns 409 if a new turn arrived after the health check.
    const waitForShutdown = transfer || (waitIdle && hostRunning);
    if (waitForShutdown) {
      const { prepareRuntime, retireWhenIdle } = await import("./runtime-handover.mjs");
      note(transfer ? "正在预检新版执行服务和数据库副本。原会话继续运行，按 Ctrl+C 可取消等待。" : "仅在后台空闲后重启，按 Ctrl+C 可取消等待。");
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error("已取消等待，原执行服务仍在运行。"));
      process.on("SIGINT", cancel);
      try {
        if (transfer) successor = await prepareRuntime({ root: studioRoot, stage, electron, env: launchEnvironment(), port: host.port, signature, business: business.signature });
        const canTransfer = !waitIdle && successor && host.relay && host.relay === successor.relay && alive(host.relayPid) &&
          successor.originalRelay?.pid === host.relayPid && successor.originalRelay.version === host.relay;
        await retireWhenIdle({
          signal: controller.signal,
          probe: () => health(host),
          shutdown: () => requestShutdown(host),
          transfer: canTransfer ? () => requestShutdown(host, successor) : undefined,
          check() {
            successor?.check();
            checkOwner(host);
            if (shell?.pid !== currentShell()?.pid || (busy && !canReopen()) || !sameHost(host, currentHost())) throw new Error("等待期间窗口或后台已切换，未关闭后台。");
          },
          progress: (count) => note(count ? canTransfer ? "正在等尚不能交接的请求或其他模型任务结束，已托管的 Codex 会话可以继续。" : `还有 ${count} 个会话或后台任务，空闲后继续更新。` : "正在等待已受理的请求处理完。"),
        });
      } finally { process.off("SIGINT", cancel); }
    }
    let kept = !waitForShutdown && hostRunning && (busy || !await requestShutdown(host)) ? host : null;
    const install = !kept || (!!signature && signature === kept.restartSignature);
    const swapHost = install && kept?.bridge === 1 && !!kept.runtimePid;
    let changed = [];
    if (kept) {
      if (!canReopen()) throw new Error("构建期间有会话开始运行，当前窗口不支持单独重启。");
      if (!kept.restartSignature || restartSignature(studioRoot) !== kept.restartSignature) throw new Error("磁盘上的共用组件与当前后台不一致。已保留当前窗口，请等会话结束后再重启。");
      if (swapHost && business) {
        const installed = businessBuild(join(studioRoot, "packages/host/dist"));
        if (installed.signature !== kept.businessSignature) throw new Error("当前后台和磁盘的业务模块不一致，未切换。");
        changed = Object.keys(business.modules).filter((file) => installed.modules[file] !== business.modules[file]);
      }
      await health(kept);
      note(swapHost ? "保留执行服务，更新工作台 Host 和界面。" : install ? "仅更新界面，会话继续。" : "执行服务或共用组件有变动，仅重开原界面。请等会话结束后再双击更新。");
      if (hasDesktop) await detach(shell, host);
    } else if (hostRunning) {
      await waitForExit(host.pid, host.runtimePid, shell?.pid);
    }

    if (!hasDesktop && alive(currentShell()?.pid)) throw new Error("工作台已重新打开，未切换版本。");
    let rollback, snapshot;
    const attempt = {};
    try {
      if (kept) {
        if (!sameHost(kept, currentHost())) throw new Error("原后台已经变更。");
      } else {
        checkOwner(null);
        if (alive(currentHost()?.pid) || alive(currentHost()?.runtimePid)) throw new Error("另一个后台已启动，未切换版本。");
        snapshot = backupDatabase();
        await successor?.verifyFinal();
      }
      if (install) rollback = activate(studioRoot, stage, !!kept, swapHost, changed);
      if (swapHost) kept = await replaceHost(kept, business?.signature);
      let attached = kept;
      if (successor) {
        note("旧执行服务已退出，正在移交数据库和原端口。");
        await successor.activate();
        attached = currentHost();
        if (attached?.runtimePid !== successor.pid || attached.url !== host.url || attached.restartSignature !== signature ||
            (successor.keptPid && attached.relayPid !== successor.keptPid) ||
            attached.schema !== successor.schema || attached.businessSignature !== business.signature) throw new Error("执行服务交接回执与候选版本不一致。");
      }
      await launch(attached, host?.port, attempt, install ? signature : kept.restartSignature);
    } catch (error) {
      // Do not stop a replacement belonging to someone else or a Host which took on new work.
      const next = currentHost();
      const failed = currentShell();
      // A lost control response does not mean the handover failed. Reconcile the on-disk
      // receipt against this Runtime before deciding whether the old Host must be restored.
      if (swapHost && next?.runtimePid === host.runtimePid && next.runtimePort === host.runtimePort &&
          next.url === host.url && next.restartSignature === host.restartSignature && alive(next.pid)) kept = next;
      const shellAlive = alive(attempt.pid);
      if (shellAlive && (!next || failed?.pid !== attempt.pid)) throw error;
      if (!kept && alive(next?.pid)) {
        // Ask the candidate Host first: if it has taken work, leave both it and its UI in place.
        await health(next);
        const ours = successor ? next.runtimePid === successor.pid : attempt.pid && next.launchPid === attempt.pid;
        if (!ours || (successor && successor.schema > successor.previousSchema) || !await requestShutdown(next)) {
          throw new Error(error.message + " 数据已升级、后台已接手工作或无法确认归属，未强制回退。");
        }
        await waitForExit(next.pid, next.runtimePid, attempt.pid);
      } else if (shellAlive) {
        if (!kept || !sameHost(kept, next)) throw error;
        await detach(failed, kept);
      }
      if (successor) {
        successor.dispose();
        if (successor.activating && alive(successor.pid)) throw new Error(error.message + " 新执行服务仍在启动，未覆盖文件。");
        if (rollback && successor.schema > successor.previousSchema) {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(join(dataDir, "studio.db"), { readOnly: true });
          try {
            if (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v > successor.previousSchema) {
              throw new Error(error.message + " 数据库已升级，保留新版程序和升级前备份。");
            }
          } finally { db.close(); }
        }
      }
      rollback?.();
      if (successor?.keptPid && !next) {
        const { restoreRelayEndpoint } = await import("./runtime-handover.mjs");
        restoreRelayEndpoint(dataDir, successor.originalRelay);
      }
      if (swapHost && kept.pid !== host.pid) kept = await replaceHost(kept, host.businessSignature);
      if (kept && !sameHost(kept, currentHost())) throw error;
      if (!existsSync(join(studioRoot, "packages/app/dist/main.js"))) throw error;
      note("正在重新打开上一版，保留会话数据。");
      await launch(kept, host?.port, {});
      throw new Error(error.message + " 已重新打开上一版。");
    }
    if (install) {
      committed = true;
      try { await commitStage(studioRoot, stage); } catch (error) { note("旧构建暂未清理：" + error.message); }
    }
    if (snapshot) {
      try { await rotateRestartBackups(dataDir, snapshot); } catch (error) { note("旧备份暂未清理：" + error.message); }
    }
    note(swapHost ? "Host 和界面已重启，原执行服务仍在运行。" : kept ? "界面已重启，原后台仍在运行。" : `重启完成。源码目录 ${studioRoot}`);
  } finally {
    successor?.dispose();
    if (!committed) await discardStage(studioRoot, stage);
  }
}

let locked = false;
try {
  if (process.platform !== "win32") throw new Error("此重启脚本用于 Windows。");
  mkdirSync(dataDir, { recursive: true });
  // A second double-click must not stop a Studio that the first invocation has just launched.
  const previousLock = readJson(lockFile);
  if (previousLock && !alive(previousLock.pid)) unlinkSync(lockFile);
  try {
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), { flag: "wx" });
    locked = true;
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("已有一个重启脚本在运行，请等待它完成。");
    throw error;
  }
  await restart();
} catch (error) {
  console.error(`[AMO Studio] ${error.message}`);
  process.exitCode = 1;
} finally {
  if (locked) unlinkSync(lockFile);
}
