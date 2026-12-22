import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Session, Task, TaskResult } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { HostService } from "../../service.js";
import { enableLeadTree } from "../../store/lead-tree.js";
import { Store } from "../../store/store.js";
import { DIRECT_WORKTREE_PREFIX, rememberDirectWorktree } from "../worktrees/registry.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amo-outcome-library-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { commonDir: join(root, "common") });
  cleanup.push(async () => { host.duty.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  const project = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return host.projects.addWorkspace({ path, name });
  };
  const first = project("project-a");
  const second = project("project-b");
  const topic = store.createTopic({ title: "跨项目专题" });
  const task = (workspaceId: string, title: string) => store.createTask({ workspaceId, title, topicId: topic.id, column: "doing" });
  const source = task(first.id, "界面设计");
  const target = task(first.id, "实现");
  const other = task(second.id, "另一个项目");
  const attach = (task: Task, extra: Partial<Session> = {}) => store.createSession({
    taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: task.workspaceId,
    title: task.title, status: "idle", writer: "workbench", runtimeRef: null, ...extra,
  });
  const sourceSession = attach(source);
  const targetSession = attach(target);
  const otherSession = attach(other);
  const query = { workspaceId: first.id, taskId: source.id };
  return { host, api: host.outcomeLibrary, store, first, second, source, target, other, sourceSession, targetSession, otherSession, query };
}

it("reads actual project output, historical delivery and recorded edits while excluding outside files and attachments", () => {
  const { host, api, store, first, second, source, other, sourceSession, otherSession, query } = fixture();
  const at = source.createdAt;
  writeFileSync(join(first.path, "mock.html"), "<h1>定稿</h1>");
  writeFileSync(join(first.path, "usage.md"), "使用说明");
  writeFileSync(join(first.path, "unreported.md"), "没有链接的文件");
  writeFileSync(join(second.path, "private.md"), "不要跨项目");
  const nested = join(first.path, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "guide.md"), "另一个嵌套项目的说明");
  host.projects.addWorkspace({ path: nested, name: "嵌套项目" });
  store.appendItem({ id: "source-reply", type: "agent", sessionId: sourceSession.id, createdAt: at, streaming: false,
    markdown: "[使用说明](usage.md) [外部私密文件](<" + join(second.path, "private.md") + ">) ![外部附件](https://files.example/private.png) " +
      "[私密下载](https://files.example/download?token=secret) [参考链接](https://example.com/guide) [嵌套项目文件](nested/guide.md)" });
  store.appendItem({ id: "other-reply", type: "agent", sessionId: otherSession.id, createdAt: at, streaming: false,
    markdown: "[另一个项目的记录](private.md)" });
  store.appendItem({ id: "edit", type: "tool", sessionId: sourceSession.id, createdAt: at, name: "edit", kind: "edit",
    status: "completed", summary: "记录页面改动", files: [{ path: "src/page.ts", change: "update", added: 1, removed: 0, diff: "+const page = true;" }] });
  const result: TaskResult = { id: "delivery-first", taskId: source.id, sessionId: sourceSession.id, managerTaskId: null,
    summary: "[定稿](mock.html)", verification: "本地验证", state: "returned", createdAt: at, updatedAt: at };
  store.setKv("task-results:" + source.id, JSON.stringify([result]));
  host.outcomes.captureDelivery(source, result);
  writeFileSync(join(first.path, "mock.html"), "<h1>新版</h1>");
  const page = api.list(query);
  expect(page.entries.map(e => e.kind).sort()).toEqual(["交付", "代码记录", "原型", "文档", "链接"]);
  expect(api.list({ workspaceId: first.id, text: "另一个项目" }).total).toBe(0);
  expect(api.list({ ...query, text: "界面设计", kind: "文档" }).entries.map(e => e.path)).toEqual(["usage.md"]);
  expect(api.list({ workspaceId: first.id, taskId: other.id }).total).toBe(0);
  const html = page.entries.find(e => e.kind === "原型")!;
  expect(api.preview({ ...query, entryId: html.id }).html).toContain("定稿");
  expect(api.preview({ ...query, entryId: html.id }).html).not.toContain("新版");
  expect(api.preview({ ...query, entryId: page.entries.find(e => e.kind === "代码记录")!.id }).text).toContain("+const page");
  store.updateTask(source.id, { workspaceId: second.id });
  expect(() => api.preview({ ...query, entryId: html.id })).toThrow("已变化");
  expect(api.list({ workspaceId: second.id, taskId: source.id }).total).toBe(0);
});

it("keeps each text edit distinct from the current file and never invents a patch", () => {
  const { api, store, first, sourceSession, query } = fixture();
  const path = "说明.md";
  const diff = "@@ -8 +8 @@\n-原文\n+第一版";
  for (const [id, patch] of [["record", diff], ["missing", undefined]] as const) {
    store.appendItem({ id, type: "tool", sessionId: sourceSession.id, createdAt: sourceSession.createdAt, name: "edit",
      status: "completed", summary: "修改", files: [{ path, change: "update", added: 1, removed: 1, diff: patch }] });
  }
  writeFileSync(join(first.path, path), "之后的改动");
  const rows = api.list({ ...query, kind: "文档" }).entries;
  expect(rows).toHaveLength(2);
  const previews = rows.map(row => api.preview({ ...query, entryId: row.id }));
  expect(previews.map(p => p.text)).toEqual(expect.arrayContaining([diff, undefined]));
  for (const p of previews) expect(p).toMatchObject({ edit: { path, change: "update", added: 1, removed: 1 }, currentFile: join(first.path, path) });
});

it("confirms a specific same-project draft target without writing tasks, dependencies or messages", () => {
  const { api, store, first, second, source, sourceSession, targetSession, otherSession, query } = fixture();
  const entry = api.saveConclusion({ ...query, title: "实现结论", text: "统一使用现有头像组件" });
  const selection = { ...query, entryId: entry.id };
  const preview = api.preview(selection);
  expect(preview.text).toBe("统一使用现有头像组件");
  expect(api.targets(selection).map(t => t.sessionId)).toEqual([targetSession.id]);
  const target = { ...selection, targetTaskId: targetSession.taskId, targetSessionId: targetSession.id, revision: preview.revision };
  const count = store.listTasks().length;
  expect(api.reference(target)).toMatchObject({ sessionId: targetSession.id, text: expect.stringContaining("实现结论") });
  expect(store.listTasks().length).toBe(count);
  expect(store.findItems(targetSession.id, "user")).toEqual([]);
  expect(() => api.reference({ ...target, targetTaskId: otherSession.taskId, targetSessionId: otherSession.id })).toThrow("已变化");
  expect(() => api.reference({ ...target, targetTaskId: sourceSession.taskId, targetSessionId: sourceSession.id })).toThrow("已变化");
  expect(() => api.reference({ ...target, revision: "old" })).toThrow("重新预览");
  expect(() => api.reference({ ...target, workspaceId: second.id })).toThrow("已变化");
  expect(() => api.saveConclusion({ ...query, workspaceId: second.id, title: "隔离", text: "隔离" })).toThrow("已变化");
  expect(api.list({ workspaceId: first.id, taskId: source.id, kind: "结论" }).total).toBe(1);
  const todo = store.createTask({ workspaceId: first.id, column: "todo", title: "未开始的任务" });
  expect(api.targets(selection)).toContainEqual({ taskId: todo.id, taskTitle: todo.title });
  expect(api.reference({ ...selection, targetTaskId: todo.id, revision: preview.revision })).toMatchObject({ taskId: todo.id, workspaceId: first.id });
  expect(store.listSessions({ taskId: todo.id })).toEqual([]);
});

it("uses a recorded same-project checkout and revalidates current-file revisions", () => {
  const { api, store, first, second, source, sourceSession, target, targetSession, query } = fixture();
  const cwd = second.path + "-checkout";
  mkdirSync(cwd);
  writeFileSync(join(cwd, "design.md"), "工作树设计稿");
  store.updateSession(sourceSession.id, { cwd });
  store.appendItem({ id: "checkout-reply", type: "agent", sessionId: sourceSession.id, createdAt: source.createdAt, streaming: false,
    markdown: "[设计稿](design.md)" });
  expect(api.list(query).entries).toEqual([]);
  const checkout = { cwd, directory: cwd, checkout: cwd, kind: "task", taskId: source.id, projectPath: first.path, projectName: first.name };
  store.setKv(DIRECT_WORKTREE_PREFIX + "checkout-test", JSON.stringify({ ...checkout, workspaceId: second.id }));
  expect(api.list(query).entries).toEqual([]);
  store.setKv(DIRECT_WORKTREE_PREFIX + "checkout-test", JSON.stringify({ ...checkout, workspaceId: first.id }));
  const selection = { ...query, entryId: api.list(query).entries[0]!.id };
  const preview = api.preview(selection);
  expect(preview.file).toBe(join(cwd, "design.md"));
  writeFileSync(preview.file!, "变过的工作树设计稿");
  expect(() => api.reference({ ...selection, targetTaskId: target.id, targetSessionId: targetSession.id, revision: preview.revision })).toThrow("重新预览");
});

function delivery(task: Task, sessionId: string, id: string, summary: string): TaskResult {
  return { id, taskId: task.id, sessionId, summary, verification: "测试", state: "submitted", managerTaskId: null,
    createdAt: task.createdAt, updatedAt: task.updatedAt };
}

it("captures the actual authorized checkout and rejects unregistered, foreign and redirected paths", () => {
  const { host, api, store, first, second, source, sourceSession, target, targetSession, query } = fixture();
  const tree = join(realpathSync(join(first.path, "..")), "authorized-checkout");
  const fake = second.path + "-redirect";
  mkdirSync(tree);
  mkdirSync(join(second.path, "exported"));
  writeFileSync(join(second.path, "exported", "private.md"), "另一个项目");
  writeFileSync(join(tree, "design.md"), "工作树定稿");
  writeFileSync(join(tree, "absolute.md"), "绝对路径定稿");
  writeFileSync(join(first.path, "design.md"), "原项目同名稿");
  symlinkSync(join(second.path, "exported"), join(tree, "linked"), "junction");
  symlinkSync(join(second.path, "exported"), fake, "junction");

  const captured = (resultId: string) => host.outcomes.searchable(source.id, first.id, () => true).filter(row => row.version.resultId === resultId);
  const attempt = (id: string, markdown = "[设计](design.md)", sessionId = sourceSession.id) =>
    host.outcomes.captureDelivery(source, delivery(source, sessionId, id, markdown));
  store.updateSession(sourceSession.id, { cwd: tree });
  attempt("unregistered");
  expect(captured("unregistered")).toEqual([]);
  rememberDirectWorktree(store, { cwd: tree, checkout: tree, directory: tree }, first, target.id, "task");
  attempt("wrong-owner");
  expect(captured("wrong-owner")).toEqual([]);
  rememberDirectWorktree(store, { cwd: tree, checkout: tree, directory: tree }, second, source.id, "task");
  attempt("wrong-project");
  expect(captured("wrong-project")).toEqual([]);
  rememberDirectWorktree(store, { cwd: tree, checkout: tree, directory: tree }, first, source.id, "task");
  attempt("wrong-session", "[设计稿](design.md)", targetSession.id);
  expect(captured("wrong-session")).toEqual([]);
  store.updateSession(sourceSession.id, { cwd: fake });
  rememberDirectWorktree(store, { cwd: fake, checkout: fake, directory: fake }, first, source.id, "task");
  attempt("redirected-root", "[外部](private.md)");
  expect(captured("redirected-root")).toEqual([]);

  store.updateSession(sourceSession.id, { cwd: tree });
  const result = delivery(source, sourceSession.id, "worktree-delivery", "[定稿](design.md) [绝对](<" + join(tree, "absolute.md") + ">) " +
    "[跳转](linked/private.md) [外部](<" + join(second.path, "exported", "private.md") + ">)");
  store.setKv("task-results:" + source.id, JSON.stringify([result]));
  host.outcomes.captureDelivery(source, result);
  host.outcomes.captureDelivery(source, result);
  expect(captured(result.id).map(row => row.path).sort()).toEqual(["absolute.md", "design.md"]);
  const snapshot = captured(result.id).find(row => row.path === "design.md")!;
  expect(api.list(query).entries.filter(row => row.path === "design.md").map(row => row.id)).toEqual(["snapshot/" + snapshot.version.id]);
  writeFileSync(join(tree, "design.md"), "工作树新稿");
  store.updateSession(sourceSession.id, { cwd: first.path });
  expect(host.outcomes.preview({ taskId: source.id, versionId: snapshot.version.id }).text).toBe("工作树定稿");
});

it("captures a shared lead checkout only while the delivery task belongs to the registered checkout", () => {
  const { host, store, first, source, target, sourceSession } = fixture();
  const cwd = join(realpathSync(join(first.path, "..")), "shared-checkout");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "shared.md"), "主控共享树交付");
  const lead = store.updateTask(target.id, { lead: true });
  enableLeadTree(store, lead.id);
  const member = store.updateTask(source.id, { managerTaskId: lead.id });
  store.updateSession(sourceSession.id, { cwd });
  const key = "lead:" + lead.id + ":" + first.id;
  store.setKv("taskplans.worktree:" + key, JSON.stringify({
    id: "checkout-a", workspaceId: first.id, baseCommit: "fixture", ready: true, prerequisites: [], receipts: [], target: { cwd },
  }));
  const captured = (resultId: string) => host.outcomes.searchable(source.id, first.id, () => true).filter(row => row.version.resultId === resultId);
  host.outcomes.captureDelivery(member, delivery(member, sourceSession.id, "shared", "[共享稿](shared.md)"));
  expect(captured("shared").map(row => row.path)).toEqual(["shared.md"]);
  const departed = store.updateTask(source.id, { managerTaskId: null });
  host.outcomes.captureDelivery(departed, delivery(departed, sourceSession.id, "departed", "[共享稿](shared.md)"));
  expect(captured("departed")).toEqual([]);
});

it("pins a snapshot only after confirming its draft reference and rejects stale cleanup confirmations", async () => {
  const { host, api, store, first, source, sourceSession, target, targetSession, query } = fixture();
  writeFileSync(join(first.path, "review.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=", "base64"));
  const result = delivery(source, sourceSession.id, "image-delivery", "[效果图](review.png)");
  host.outcomes.captureDelivery(source, result);
  const { version } = host.outcomes.searchable(source.id, first.id, () => true)[0]!;
  const selection = { ...query, entryId: "snapshot/" + version.id };
  const action = { taskId: source.id, versionId: version.id, action: "clean" };
  const before = await host.outcomes.change(action);
  const preview = api.preview(selection);
  expect(preview.entry.thumbnail).toBe(preview.image);
  expect(before.blocked).toBe(false);
  const reference = { ...selection, targetTaskId: target.id, targetSessionId: targetSession.id, revision: preview.revision };
  expect(() => api.reference({ ...reference, revision: "old" })).toThrow("重新预览");
  expect((await host.outcomes.change(action)).blocked).toBe(false);
  const firstDraft = api.reference(reference);
  const secondDraft = api.reference(reference);
  expect(firstDraft.image).toBe(preview.image);
  expect(secondDraft.image).toBe(preview.image);
  expect(firstDraft.pin?.id).not.toBe(secondDraft.pin?.id);
  await expect(host.outcomes.change({ ...action, revision: before.revision })).rejects.toThrow("引用状态已变化");
  expect((await host.outcomes.change(action)).blocked).toBe(true);
  expect(api.preview(selection).entry.id).toBe(selection.entryId);
  expect(host.outcomes.preview({ taskId: source.id, versionId: version.id }).version.references).toEqual([target.id]);
  expect(store.findItems(targetSession.id, "user")).toEqual([]);
  const settle = (pin: typeof firstDraft.pin) => host.outcomes.finishDraftVersion({ ...pin, sent: false });
  settle(firstDraft.pin);
  settle(firstDraft.pin); // Retrying an old clear cannot drop a later insertion.
  settle({ ...secondDraft.pin!, targetTaskId: source.id });
  expect((await host.outcomes.change({ ...action, noLocalDraft: true })).blocked).toBe(true);
  settle(secondDraft.pin);
  const clean = await host.outcomes.change(action);
  expect(clean.blocked).toBe(false);
  expect(host.outcomes.preview({ taskId: source.id, versionId: version.id }).version.references).toEqual([]);
  await host.outcomes.change({ ...action, revision: clean.revision });
  expect(() => api.preview(selection)).toThrow();
});

it("releases only the discarded draft and keeps the version sent to another target", async () => {
  const { host, api, store, first, source, sourceSession, target, targetSession, query } = fixture();
  writeFileSync(join(first.path, "report.md"), "审阅记录");
  host.outcomes.captureDelivery(source, delivery(source, sourceSession.id, "report", "[报告](report.md)"));
  const { version } = host.outcomes.searchable(source.id, first.id, () => true)[0]!;
  const selection = { ...query, entryId: "snapshot/" + version.id };
  const revision = api.preview(selection).revision;
  const pending = store.createTask({ title: "后续", workspaceId: first.id, column: "todo" });
  const a = api.reference({ ...selection, revision, targetTaskId: pending.id });
  const b = api.reference({ ...selection, revision, targetTaskId: target.id, targetSessionId: targetSession.id });
  const action = { taskId: source.id, versionId: version.id, action: "clean" };
  host.outcomes.finishDraftVersion({ ...a.pin, sent: false });
  host.outcomes.finishDraftVersion({ ...b.pin, sent: true });
  host.outcomes.finishDraftVersion({ ...b.pin, sent: false });
  expect(host.outcomes.preview(action).version.references).toEqual([target.id]);
  expect((await host.outcomes.change({ ...action, noLocalDraft: true })).blocked).toBe(true);
});

it("checks old task-only pins against both the local draft and persisted user messages", async () => {
  const { host, store, first, source, sourceSession, target, targetSession } = fixture();
  writeFileSync(join(first.path, "legacy.md"), "旧版说明");
  host.outcomes.captureDelivery(source, delivery(source, sourceSession.id, "old", "[说明](legacy.md)"));
  const key = "outcomes:" + source.id;
  const rows = JSON.parse(store.getKv(key)!.value);
  rows[0].draftTaskIds = [target.id];
  store.setKv(key, JSON.stringify(rows));
  const action = { taskId: source.id, versionId: rows[0].id, action: "clean" };
  expect((await host.outcomes.change(action)).blocked).toBe(true);
  const before = await host.outcomes.change({ ...action, noLocalDraft: true });
  expect(before.blocked).toBe(false);
  store.appendItem({ type: "user", id: "cited", sessionId: targetSession.id, text: "来源任务 " + source.id + " / snapshot/" + rows[0].id, createdAt: targetSession.createdAt });
  await expect(host.outcomes.change({ ...action, noLocalDraft: true, revision: before.revision })).rejects.toThrow("引用状态已变化");
});

it("returns search-scoped category counts and filters by kind group, excluded kinds and selected status", () => {
  const { host, api, store, first, source, sourceSession, query } = fixture();
  const at = source.createdAt;
  writeFileSync(join(first.path, "spec.md"), "方案说明");
  writeFileSync(join(first.path, "demo.html"), "<h1>原型</h1>");
  store.appendItem({ id: "reply-spec", type: "agent", sessionId: sourceSession.id, createdAt: at, streaming: false,
    markdown: "[方案说明](spec.md) [交互原型](demo.html)" });
  store.appendItem({ id: "edit-code", type: "tool", sessionId: sourceSession.id, createdAt: at, name: "edit", kind: "edit",
    status: "completed", summary: "修改脚本", files: [{ path: "src/app.ts", change: "update", added: 2, removed: 1, diff: "+const ok = true;" }] });
  api.saveConclusion({ ...query, title: "关键结论", text: "统一使用三栏分组导航" });
  const preview = host.outcomes.preview({ taskId: source.id, sessionId: sourceSession.id, path: "spec.md" });
  host.outcomes.choose({ source: preview.source, revision: preview.revision, decision: "use", reason: "定稿", keep: "" });

  const all = api.list(query);
  expect(all.counts).toMatchObject({
    all: 5,
    selected: 1,
    byKind: { 文档: 2, 原型: 1, 代码记录: 1, 结论: 1, 交付: 0, 图片: 0, 链接: 0 },
  });
  const visual = api.list({ ...query, kinds: ["文档", "原型", "图片"] });
  expect(visual.entries.every(e => ["文档", "原型", "图片"].includes(e.kind))).toBe(true);
  expect(visual.total).toBe(3);
  expect(visual.counts?.byKind["代码记录"]).toBe(1);

  const noCode = api.list({ ...query, excludeKinds: ["代码记录"] });
  expect(noCode.total).toBe(4);
  expect(noCode.entries.some(e => e.kind === "代码记录")).toBe(false);

  const selected = api.list({ ...query, selectedOnly: true });
  expect(selected.total).toBe(1);
  expect(selected.entries[0]?.version.startsWith("已选用")).toBe(true);

  const searched = api.list({ ...query, text: "三栏分组" });
  expect(searched.total).toBe(1);
  expect(searched.counts).toMatchObject({ all: 1, byKind: { 结论: 1, 代码记录: 0 } });

  expect(() => api.list({ ...query, kinds: ["未知" as never] })).toThrow("成果类型无效");
  expect(() => api.list({ ...query, excludeKinds: ["未知" as never] })).toThrow("成果类型无效");
});
