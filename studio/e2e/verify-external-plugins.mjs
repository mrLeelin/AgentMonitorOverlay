// Run from studio/ after a build. Optionally pass a packaged AMO Studio directory.
// The programs under test never receive the SDK directory or a path to executable code.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { removeTempDir } from "@amo-studio/testkit";
import { studio } from "../scripts/amo-tools.mjs";

const app = process.argv[2] ? resolve(process.argv[2], "resources/app") : studio;
const dist = join(app, "packages/host/dist");
const { startHost, StaticCredentialReader, hostPaths } = await import(pathToFileURL(join(dist, "index.js")).href);
const root = mkdtempSync(join(tmpdir(), "amo-test-external-"));
const dataDir = join(root, "data");
function boot() {
  return startHost({
    dataDir, port: 0, profiles: [], credentials: new StaticCredentialReader({}),
    servers: Object.assign(new EventEmitter(), { ensure: () => assert.fail("No model permitted") }),
    localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"),
    claudeAccountsDir: join(root, "accounts"), codexEnv: { CODEX_HOME: join(root, "codex") },
  });
}
let host;
async function request(method, path, body) {
  const response = await fetch(host.info.url + "/api/" + path, {
    method, headers: { authorization: "Bearer " + host.token, "content-type": "application/json", connection: "close" },
    body: body && JSON.stringify(body),
  });
  const value = await response.json();
  assert.equal(response.status, 200, path + " " + response.status + " " + (value.error?.message ?? ""));
  return value;
}
const find = (settings, id) => settings.externalPlugins.find(p => p.manifest.id === id);
const invoke = (p, command, input) => request("POST", "external-plugins/" + p.manifest.id + "/invoke",
  { revision: p.revision, kind: command ? "command" : "panel", id: command, input });
async function install(name, workspaceId) {
  const sdk = join(studio, "plugin-sdk");
  const file = join(root, name + ".amoplugin");
  execFileSync(process.execPath, [join(sdk, "pack.mjs"), join(sdk, "examples", name), file], { windowsHide: true });
  const source = readFileSync(file, "utf8");
  const { manifest, digest } = await request("POST", "external-plugins/preview", { source });
  const path = "external-plugins/" + manifest.id;
  const added = find(await request("PUT", path, { action: "install", source, digest }), manifest.id);
  assert.equal(added.state, "disabled");
  const p = find(await request("PUT", path, { action: "enable", revision: added.revision, grants: manifest.permissions, workspaceId }), manifest.id);
  assert.equal(p.enabled, true);
  return p;
}
try {
  host = await boot();
  const path = join(root, "workspace");
  mkdirSync(path);
  const workspace = host.service.store.addWorkspace({ name: "隔离项目", path });
  const notebook = await install("notebook");
  const tasks = await install("tasks", workspace.id);
  const title = "隔离待办";
  await invoke(notebook, "save", "另一条笔记");
  const proposal = await invoke(tasks, "propose", title);
  assert.equal(host.service.store.listTasks().length, 0);
  assert.equal(proposal.task.title, title);
  await request("POST", "external-plugins/" + tasks.manifest.id + "/confirm", { revision: tasks.revision, proposalId: proposal.proposalId });
  assert.equal(host.service.store.listTasks().length, 1);
  assert.equal(host.service.store.listSessions().length, 0);
  await host.shutdown();
  assert(!existsSync(hostPaths(dataDir).lock));
  host = await boot();
  const settings = await request("GET", "settings");
  const restored = find(settings, notebook.manifest.id);
  assert.notEqual(restored.revision, notebook.revision);
  assert.equal((await invoke(restored)).view.rows[0].value, "另一条笔记");
  assert.deepEqual((await invoke(find(settings, tasks.manifest.id))).view.rows, [{ label: "待办", value: title }]);
  for (const p of settings.externalPlugins) await request("PUT", "external-plugins/" + p.manifest.id, { action: "uninstall", revision: p.revision });
  assert.equal((await request("GET", "settings")).externalPlugins.length, 0);
  assert.equal(host.service.store.listTasks().length, 1);
  assert.equal(host.service.store.listSessions().length, 0);
  console.log("SDK examples packaged, installed, authorized, confirmed, reopened and removed successfully", app);
} finally {
  await host?.shutdown();
  removeTempDir(root);
}
