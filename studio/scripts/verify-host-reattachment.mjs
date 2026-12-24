// After packaging all four selections under one test output folder, open the same disposable database in each.
// This script accepts program folders only. It never accepts an existing data path.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hostSelection } from "./host-module-files.mjs";

if (!process.argv[2]) throw new Error("请提供含 full、none、teamPlatform、unity 四个程序目录的验收输出路径。");
const output = resolve(process.argv[2]);
const temp = mkdtempSync(join(tmpdir(), "amo-host-reattach-"));
const dataDir = join(temp, "data");
const workspacePath = join(temp, "workspace");
const snapshot = store => ({
  plugins: store.db.prepare("SELECT * FROM kv WHERE key LIKE 'internal.plugin:%' ORDER BY key").all(),
  migrations: store.db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
  links: store.db.prepare("SELECT * FROM local_gorilla_board_links").all(),
  orders: store.db.prepare("SELECT * FROM plane_bot_jobs").all(),
  approvals: store.db.prepare("SELECT * FROM plane_bot_approvals").all(),
  verification: store.db.prepare("SELECT * FROM kv WHERE key LIKE 'plane-bot.shared-unity:%'").all(),
  settings: store.db.prepare("SELECT * FROM kv WHERE key IN ('settings:team-tasks-enabled','settings:plane-worktree-retention-days','settings:unity-frame-retention-days') ORDER BY key").all(),
});
let expected, id;
try {
  mkdirSync(workspacePath);
  for (const name of ["full", "none", "unity", "teamPlatform", "full"]) {
    const dir = join(output, name, "AMO Studio/resources/app/packages/host/dist");
    const { startHost, hostPaths, StaticCredentialReader } = await import(pathToFileURL(join(dir, "index.js")).href);
    const host = await startHost({
      dataDir, port: 0, profiles: [], credentials: new StaticCredentialReader({}),
      servers: Object.assign(new EventEmitter(), { ensure: () => assert.fail("不应启动模型") }),
      localClaudeHome: join(temp, "claude"), claudeConfigFile: join(temp, "claude.json"), claudeAccountsDir: join(temp, "accounts"),
      codexEnv: { CODEX_HOME: join(temp, "codex") },
    });
    const { service } = host;
    const { store } = service;
    try {
      const modules = hostSelection(name === "full" ? undefined : name);
      assert.deepEqual(service.modules, modules);
      if (!expected) {
        const workspace = store.addWorkspace({ name: "test", path: workspacePath });
        id = store.createTask({ title: "test", workspaceId: workspace.id, lead: true }).id;
        const now = new Date().toISOString();
        store.updateTask(id, { archivedAt: now });
        store.db.prepare("INSERT INTO local_gorilla_board_links VALUES (?, 'project', 'item', 'group', 'key', 'source')").run(id);
        store.db.prepare("INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree) VALUES ('job', 'req', 'previous', 'viewer', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 1)").run(workspace.id, id, now);
        store.db.prepare("INSERT INTO plane_bot_approvals (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at) VALUES ('job', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)").run(workspace.id, workspacePath, now);
        store.setKv("plane-bot.shared-unity:" + id, "2");
        service.config.updateSettings({ teamTasksEnabled: false, planeWorktreeRetentionDays: 14, unityFrameRetentionDays: 90 });
        await service.internalPlugins.change("chat", { action: "uninstall" });
        await service.internalPlugins.change("usage", { action: "disable" });
        expected = snapshot(store);
        assert.equal(expected.plugins.length, 2);
        assert.equal(expected.orders.length, 1);
        assert.equal(expected.approvals.length, 1);
        assert.equal(expected.verification.length, 1);
        assert.equal(expected.links.length, 1);
        assert.equal(expected.settings.length, 3);
      }
      const settings = service.config.settings();
      assert.equal(settings.internalPlugins.find(entry => entry.id === "usage")?.state, "disabled");
      assert.equal(settings.internalPlugins.find(entry => entry.id === "chat")?.state, modules.teamPlatform ? "uninstalled" : undefined);
      assert.equal(settings.planeWorktreeRetentionDays, modules.teamPlatform ? 14 : undefined);
      assert.equal(settings.unityFrameRetentionDays, modules.unity ? 90 : undefined);
      if (!modules.teamPlatform || !modules.unity) {
        assert.throws(() => service.assertPlatformAvailable(id), modules.teamPlatform ? /装配 Unity/ : /团队工单/);
        assert.deepEqual(service.data.cleanupExpiredTasks(Date.now() + 100 * 86_400_000), []);
        assert.throws(() => service.data.preview("task", id), /装配团队工单/);
        assert.throws(() => service.data.purge("task", id), /装配团队工单/);
      }
      await service.retention.run(Date.now() + 100 * 86_400_000);
      assert.deepEqual(snapshot(store), expected);
      assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.ok(store.getTask(id)?.archivedAt);
      console.log(JSON.stringify({ name, migrations: expected.migrations.length, links: 1, orders: 1, settings: 3, foreignKeyErrors: 0 }));
    } finally {
      await host.shutdown();
    }
    assert.equal(existsSync(hostPaths(dataDir).lock), false);
    assert.equal(existsSync(hostPaths(dataDir).info), false);
    assert.equal(store.db.isOpen, false);
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
