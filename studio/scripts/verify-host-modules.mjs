// Exercise the real Node loader in a new process per selection. Never open an existing Host or user database.
// After npm run build: node scripts/verify-host-modules.mjs [path to a packed Studio folder]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { studio } from "./amo-tools.mjs";
import { checkHostModules, hostSelection } from "./host-module-files.mjs";
import { studioCatalog } from "../packages/protocol/src/studio-modules.ts";

const { entries: builtinEntries, ids: moduleIds } = studioCatalog;

const packed = process.argv[2] && process.argv[2] !== "--source";
const base = packed ? resolve(process.argv[2], "resources/app") : studio;
const root = join(base, "packages/host");
const dist = join(root, "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (packed) checkHostModules(root, pkg);
const shipped = pkg.amoHostModules ?? hostSelection();
const script = fileURLToPath(import.meta.url);

// Exercise the real tool list in the isolated Host. No tool runs and no model or editor is started.
function checkTools(service, temp, selected, amoToolsFor) {
  const path = join(temp, "workspace");
  for (const folder of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(path, folder), { recursive: true });
  writeFileSync(join(path, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.0f1");
  writeFileSync(join(path, "Packages", "manifest.json"), "{}");
  const workspace = service.store.addWorkspace({ name: "test", path });
  const task = service.store.createTask({ workspaceId: workspace.id, title: "test" });
  const session = service.store.createSession({
    taskId: task.id, topicId: null, parentId: null, kind: "main", workspaceId: workspace.id, profileId: "test",
    runtime: "codex", runtimeRef: null, writer: "workbench", title: "test", status: "idle", options: { permission: "workspace-write" },
  });
  const caller = { sessionId: session.id };
  const names = (who, bot = false) => amoToolsFor(service, who, bot).map(tool => tool.name);
  const optional = tools => tools.filter(name => /^(team_|gorilla_|unity_)/.test(name)).sort();
  const chat = selected.teamPlatform ? ["gorilla_people_find", "gorilla_dm_send", "gorilla_group_members",
    "gorilla_group_watch", "gorilla_group_inbox", "gorilla_group_send"] : [];
  const editor = selected.unity ? ["unity_editor_slot"] : [];
  if (selected.unity && process.platform === "win32") editor.push("team_unity_verification");
  for (const enabled of selected.teamPlatform ? [true, false] : [false]) {
    if (selected.teamPlatform && !enabled) service.config.updateSettings({ teamTasksEnabled: false });
    const platform = enabled ? [...chat, "team_task_get", "team_task_comment", "team_task_upload"] : chat;
    if (enabled) {
      for (const name of ["team_task_comment", "team_task_upload"]) {
        const tool = amoToolsFor(service, caller).find(entry => entry.name === name);
        assert.equal(tool?.readOnly, false);
        assert.equal(tool?.autoApprove, false);
      }
    }
    const ordinary = names(caller);
    const anonymous = names(null);
    assert.ok(ordinary.includes("session_start"));
    assert.ok(anonymous.length > 0);
    assert.deepEqual(optional(ordinary), [...platform, ...editor].sort());
    assert.deepEqual(optional(anonymous), [...platform].sort());
    assert.deepEqual(optional(names(null, true)), enabled ? ["team_bot_feedback", "team_bot_orders"] : []);
  }
}

if (!process.argv[3]) {
  const requests = [{}];
  const choices = moduleIds.reduce((rows, id) => rows.flatMap(row =>
    (shipped[id] ? [false, true] : [false]).map(value => ({ ...row, [id]: value }))), [{}]);
  requests.push(...choices);
  for (const id of moduleIds) if (!shipped[id]) requests.push({ [id]: true });
  for (const request of requests) {
    execFileSync(process.execPath, [script, process.argv[2] || "--source", JSON.stringify(request)], {
      windowsHide: true, stdio: "inherit", timeout: 45_000,
    });
  }
} else {
  const request = JSON.parse(process.argv[3]);
  assert.ok(request && Object.keys(request).every(id => moduleIds.includes(id) && typeof request[id] === "boolean"));
  const requested = studioCatalog.select(request);
  const selected = Object.fromEntries(moduleIds.map(id => [id, shipped[id] && requested[id]]));
  const seen = new Set();
  const hook = registerHooks({
    load(url, context, next) {
      if (url.startsWith("file:")) {
        const file = fileURLToPath(url);
        if (file.startsWith(dist + sep)) {
          const path = relative(dist, file).split(sep).join("/");
          if (!packed && /\.[cm]?js$/.test(path)) {
            const source = join(root, "src", path.replace(/\.([cm]?)js$/, ".$1ts"));
            assert.ok(existsSync(source) || existsSync(source + "x"), "加载了已无源码的旧编译文件 " + path);
          }
          seen.add(path);
        }
        if (packed && file.includes(sep + "node_modules" + sep)) assert.ok(file.startsWith(base + sep), "包外依赖 " + file);
      }
      return next(url, context);
    },
  });
  const load = path => import(pathToFileURL(join(dist, path)).href);
  const roots = moduleIds.flatMap(id => builtinEntries[id].features.map(name => "features/" + name + "/"));
  const optional = () => [...seen].filter(file => file.startsWith("modules/") || roots.some(prefix => file.startsWith(prefix)));
  const { startHost, StaticCredentialReader, hostPaths } = await load("index.js");
  const { amoToolsFor } = await load("mcp/tools.js");
  const { installedFeatures } = await load("features/index.js");
  assert.deepEqual(optional(), [], "导入 Host 就加载了可选实现");
  const temp = mkdtempSync(join(tmpdir(), "amo-module-smoke-"));
  const dataDir = join(temp, "data");
  const servers = Object.assign(new EventEmitter(), { ensure: () => assert.fail("不能启动真实模型") });
  const start = () => startHost({
    ...request, dataDir, port: 0, profiles: [], credentials: new StaticCredentialReader({}), servers,
    localClaudeHome: join(temp, "claude"), claudeConfigFile: join(temp, "claude.json"), claudeAccountsDir: join(temp, "accounts"),
    codexEnv: { CODEX_HOME: join(temp, "codex") },
  });
  let host;
  try {
    if (moduleIds.some(id => request[id] && !shipped[id])) {
      await assert.rejects(start, /未包含 Host 模块/);
      assert.equal(existsSync(dataDir), false);
      assert.deepEqual(optional(), []);
      console.log(JSON.stringify({ rejected: request }));
    } else {
      host = await start();
      const { service } = host;
      const get = async (path, status = 200) => {
        const response = await fetch(host.info.url + path, { headers: { authorization: "Bearer " + host.token, connection: "close" } });
        const body = await response.json();
        assert.equal(response.status, status, path + " HTTP " + response.status + " " + (body.error?.message ?? ""));
        return body;
      };
      const settings = await get("/api/settings");
      const plugins = ["usage", "automation", "memory", "remote", "desktop", "robot-office", "refs-drive", ...(selected.unity ? ["unity"] : []), ...(selected.teamPlatform ? ["gorilla", "orders", "chat"] : [])];
      assert.deepEqual(settings.internalPlugins.map(entry => entry.id), plugins);
      assert.ok(settings.internalPlugins.every(entry => entry.installed && entry.enabled === !["robot-office", "refs-drive"].includes(entry.id)));
      for (const action of ["install", "uninstall"]) await assert.rejects(service.internalPlugins.change("robot-office", { action }), /不支持安装或卸载/);
      await service.internalPlugins.change("robot-office", { action: "enable" });
      assert.equal(settings.internalPlugins.find(plugin => plugin.id === "usage")?.state, "ready");
      assert.deepEqual((await get("/api/stats/tokens")).days, []);
      assert.equal((await get("/api/settings")).internalPlugins.find(plugin => plugin.id === "usage")?.state, "running");
      assert.deepEqual(settings.modules, selected);
      assert.equal("planeWorktreeRetentionDays" in settings, selected.teamPlatform);
      assert.equal("unityFrameRetentionDays" in settings, selected.unity);
      const panel = await get("/api/unity/console", selected.unity ? 200 : 404);
      if (selected.unity) {
        assert.equal(settings.internalPlugins.find(p => p.id === "unity").settingsPage, "unity-verification");
        assert.equal(panel.state, "off");
        assert.deepEqual(panel.settings, { team: "background", personal: "background", revision: 0 });
      }
      await get("/api/state");
      if (selected.teamPlatform) service.config.updateSettings({ teamTasksEnabled: true });
      await get("/api/team-board/reply-settings", selected.teamPlatform ? 200 : 404);
      await get("/api/gorilla/chat/attention", selected.teamPlatform ? 200 : 404);
      const names = installedFeatures(service).map(feature => feature.name);
      checkTools(service, temp, selected, amoToolsFor);
      assert.equal(!!service.unity, selected.unity);
      assert.equal(seen.has("platform-host.js"), selected.teamPlatform, "平台服务基类加载");
      assert.equal(!!service.unity?.orders, selected.teamPlatform && selected.unity);
      assert.deepEqual(service.tasks.resourceQueues.map(q => q.provider), selected.unity ? ["unity-editor"] : []);
      for (const id of [...plugins].reverse()) await service.internalPlugins.change(id, { action: "disable" });
      assert.deepEqual(service.tasks.resourceQueues.map(q => q.provider), []);
      await get("/api/team-board/gorilla/status", 404);
      await get("/api/unity/console", 404);
      await get("/api/unity/summary", 404);
      await get("/api/unity/storage", 404);
      await get("/api/gorilla/chat/attention", 404);
      await get("/api/team-board/reply-settings", 404);
      for (const id of plugins) await service.internalPlugins.change(id, { action: "enable" });
      assert.ok(service.internalPlugins.list().every(entry => entry.state === "running"));
      await get("/api/unity/summary", selected.unity ? 200 : 404);
      assert.deepEqual(service.tasks.resourceQueues.map(q => q.provider), selected.unity ? ["unity-editor"] : []);
      // checkTools left the separate team board preference off. Restoring the plugin must preserve that choice.
      if (selected.teamPlatform) {
        await get("/api/team-board/reply-settings", 409);
        service.config.updateSettings({ teamTasksEnabled: true });
      }
      await get("/api/team-board/reply-settings", selected.teamPlatform ? 200 : 404);
      await get("/api/gorilla/chat/attention", selected.teamPlatform ? 200 : 404);
      await host.shutdown();
      assert.equal(existsSync(hostPaths(dataDir).lock), false);
      assert.equal(existsSync(hostPaths(dataDir).info), false);
      const counts = {};
      for (const id of moduleIds) {
        const { entry, features } = builtinEntries[id];
        assert.equal(seen.has(entry.slice(2)), selected[id], entry);
        for (const name of features) {
          counts[name] = optional().filter(file => file.startsWith("features/" + name + "/")).length;
          assert.equal(counts[name] > 0, selected[id], name + " 加载");
          assert.equal(names.includes(name), selected[id], name + " 登记");
        }
      }
      console.log(JSON.stringify({ request, selected, loadedFiles: counts, entries: names.length, plugins }));
    }
  } finally {
    await host?.shutdown();
    hook.deregister();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
