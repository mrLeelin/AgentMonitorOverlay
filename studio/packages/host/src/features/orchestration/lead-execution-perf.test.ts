import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { readSessionHistory } from "../repository/git.js";
import { parseAcceptanceChecks, assertReviewChecks } from "./acceptance-checks.js";
import { textPage } from "../../core/shared.js";
import { reviewRoot } from "../repository/review-repository.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";

const PROFILES: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
const dirs: string[] = [];
function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-leadperf-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", windowsHide: true });
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "Scripts", "Sub"), { recursive: true });
  writeFileSync(join(dir, "Scripts", "RewardItem.cs"), "public class RewardItem {\n  void TrackReward() {}\n}\n");
  writeFileSync(join(dir, "Scripts", "Sub", "AnalyticsBridge.cs"), Array.from({ length: 250 }, (_, i) => `// line ${i + 1}`).join("\n") + "\nvoid SendAnalytics() {}\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return dir;
}

function makeHost() {
  const dataDir = mkdtempSync(join(tmpdir(), "amo-studio-test-leadperf-host-"));
  dirs.push(dataDir);
  const store = new Store(join(dataDir, "studio.db"));
  const servers = new FakeServers(PROFILES);
  const service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES);
  return {
    store, servers, service,
    close: async () => { await servers.close(); store.close(); },
  };
}

afterEach(() => {
  while (dirs.length) removeTempDir(dirs.pop()!);
});

describe("lead execution speed & error-reduction improvements", () => {
  it("supports git_history grep (literal, empty match non-error), nameContains find, tree show and 400-line show limit", async () => {
    const repo = tempRepo();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    // grep finds literal matches across files
    const hit = await readSessionHistory(repo, { operation: "grep", ref: head, findText: "SendAnalytics" });
    expect(hit).toMatchObject({ commit: head, truncated: false, matches: [{ path: "Scripts/Sub/AnalyticsBridge.cs", line: 251 }] });

    // grep returns empty array (not error) when no match exists
    const miss = await readSessionHistory(repo, { operation: "grep", ref: head, findText: "DoesNotExistAtAll" });
    expect(miss).toEqual({ commit: head, matches: [], truncated: false });

    // grep supports ignoreCase
    const ci = await readSessionHistory(repo, { operation: "grep", ref: head, findText: "trackreward", ignoreCase: true });
    expect(ci).toMatchObject({ matches: [{ path: "Scripts/RewardItem.cs", line: 2 }] });

    // find supports nameContains
    const found = await readSessionHistory(repo, { operation: "find", ref: head, nameContains: "bridge" });
    expect(found).toEqual({ commit: head, matches: ["Scripts/Sub/AnalyticsBridge.cs"], truncated: false });

    // show on a directory lists tree entries instead of failing
    const tree = await readSessionHistory(repo, { operation: "show", ref: head, path: "Scripts" });
    expect(tree).toMatchObject({ commit: head, path: "Scripts", kind: "tree", truncated: false });
    expect((tree as { entries: string[] }).entries).toEqual(expect.arrayContaining(["RewardItem.cs", "Sub"]));

    // show allows limit up to 400 lines
    const excerpt = await readSessionHistory(repo, { operation: "show", ref: head, path: "Scripts/Sub/AnalyticsBridge.cs", startLine: 1, limit: 251 });
    expect(excerpt).toMatchObject({ startLine: 1, endLine: 251, nextLine: null });
  });

  it("rechecks the repository when an existing project folder becomes its own checkout", () => {
    const parent = tempRepo(), project = join(parent, "Scripts");
    expect(reviewRoot(project)).toBe(reviewRoot(parent));
    execFileSync("git", ["init", "-q", "-b", "nested"], { cwd: project, windowsHide: true });
    expect(reviewRoot(project)).toBe(join(reviewRoot(parent), "Scripts"));
  });

  it("caches reviewRoot lookups in review-repository", () => {
    const repo = tempRepo();
    const r1 = reviewRoot(repo);
    const r2 = reviewRoot(repo);
    expect(r1).toBe(r2);
  });

  it("aggregates multiple acceptance check validation errors in a single throw", () => {
    expect(() => parseAcceptanceChecks([
      { criterion: "c1", status: "verified", detail: "ok", testEvidence: { isolation: "iso", diffReview: "diff", binding: { entry: "E", samples: [{ input: "a", display: "1" }] } } },
      { criterion: "c2", status: "verified", deferTo: "shared", detail: "ok" },
    ], "dynamic-ui")).toThrow(/第 1 项[\s\S]*只有未验证的运行项可留待共享验收/);

    expect(() => assertReviewChecks([
      { criterion: "a", status: "failed", detail: "bad" },
      { criterion: "b", status: "unverified", detail: "pending", testEvidence: { isolation: "i", diffReview: "d" } },
    ], "isolated", false)).toThrow(/failed[\s\S]*测试项尚未通过[\s\S]*b/);
  });

  it("supports custom page limit, resultId=latest, section=overview and section=full on task_read_result", async () => {
    const repo = tempRepo();
    const { store, service, close } = makeHost();
    try {
      const ws = store.addWorkspace({ name: "Repo", path: repo });
      const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true, leadMode: "local" });
      const worker = store.createTask({ title: "执行", workspaceId: ws.id, managerTaskId: lead.id });
      const wsess = store.createSession({ taskId: worker.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, options: {} });
      const longVer = "验".repeat(10_000);
      const res = service.orchestration.submit(wsess.id, "摘要内容", longVer, {
        acceptanceChecks: [{ criterion: "条件一", status: "verified", detail: "通过" }],
      });

      // default textPage stays 6000; custom limit fits in 1 page
      expect(textPage(longVer, 0).nextOffset).toBe(6000);
      expect(textPage(longVer, 0, 12_000)).toEqual({ text: longVer, length: 10_000, nextOffset: null });

      // resultId="latest" + section="overview" + section="full" + custom limit
      const ov = service.orchestration.readResult(worker.id, "latest", 0, "overview");
      expect(ov.nextOffset).toBeNull();
      expect(JSON.parse(ov.text)).toMatchObject({ id: res.id, summary: "摘要内容", acceptanceChecks: [{ criterion: "条件一", status: "verified" }] });

      const full = service.orchestration.readResult(worker.id, res.id, 0, "full", 20_000);
      expect(full.nextOffset).toBeNull();
      expect(JSON.parse(full.text)).toMatchObject({ id: res.id, summary: "摘要内容" });

      // task_read_result MCP exposes limit & overview cleanly
      const readTool = amoToolsFor(service, { sessionId: wsess.id }).find(t => t.name === "task_read_result")!;
      const mcpRes = await readTool.run({ resultId: "latest", section: "overview", limit: 15_000 });
      expect(mcpRes.isError).toBeFalsy();
      expect(JSON.parse(JSON.parse(mcpRes.content[0]!.text).text)).toMatchObject({ id: res.id });
    } finally {
      await close();
    }
  });

  it("keeps partial tracked staging intact without error in task_git on sharedCheckout work orders", async () => {
    const repo = tempRepo();
    const wt = mkdtempSync(join(tmpdir(), "amo-studio-test-leadperf-wt-"));
    dirs.push(wt);
    rmSync(wt, { recursive: true, force: true });
    execFileSync("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: repo, encoding: "utf8", windowsHide: true });
    const { store, service, close } = makeHost();
    try {
      const ws = store.addWorkspace({ name: "Repo", path: repo });
      const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true, leadMode: "local" });
      const worker = store.createTask({ title: "执行", workspaceId: ws.id, managerTaskId: lead.id });
      setTaskExecutionPermission(store, worker.id, "workspace-write");
      const sess = store.createSession({ taskId: worker.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, cwd: wt, title: "", status: "running", writer: "workbench", runtimeRef: null, options: { permission: "workspace-write" } });
      store.appendItem({ id: "u-work", sessionId: sess.id, type: "user", text: "go", messagePurpose: "work", createdAt: new Date().toISOString() });
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      store.db.prepare("INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, base_commit, root_task_id, plan_hash, approved_at, approved_plan_hash, planned_project_path, use_worktree) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "job-1", "req-1", "gorilla", "v-1", "item-1", "bot-1", ws.id, "p", "{}", head, lead.id, "ph-1", new Date().toISOString(), "ph-1", repo, 1,
      );
      store.db.prepare("INSERT INTO plane_bot_approvals (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "job-1", "ph-1", "op-1", "plan", head, ws.id, repo, "worktree", new Date().toISOString(),
      );
      store.db.prepare("INSERT INTO plane_bot_managed_members (task_id, job_id, plan_hash) VALUES (?, ?, ?)").run(worker.id, "job-1", "ph-1");
      store.setKv(`plane-bot.shared-unity:${lead.id}`, "2");
      store.setKv(`taskplans.worktree:${lead.id}:ph-1`, JSON.stringify({
        id: "wt-1", workspaceId: ws.id, baseCommit: head, prerequisites: [], ready: true, receipts: [],
        target: { id: "wt-1", cwd: wt, baseCommit: head },
      }));

      // Create partially-staged tracked file + new untracked file in the shared worktree
      writeFileSync(join(wt, "Scripts", "RewardItem.cs"), "public class RewardItem { /* v1 */ }\n");
      execFileSync("git", ["add", "Scripts/RewardItem.cs"], { cwd: wt });
      writeFileSync(join(wt, "Scripts", "RewardItem.cs"), "public class RewardItem { /* v2 */ }\n");
      writeFileSync(join(wt, "Scripts", "NewFixture.cs"), "public class NewFixture {}\n");

      const tool = amoToolsFor(service, { sessionId: sess.id }).find(t => t.name === "task_git")!;
      const res = await tool.run({ action: "stage", paths: ["Scripts/RewardItem.cs", "Scripts/NewFixture.cs"] });
      expect(res.isError, res.content[0]?.text).toBeFalsy();
      const body = JSON.parse(res.content[0]!.text);
      expect(body.keptPartialStaging).toEqual(["Scripts/RewardItem.cs"]);
      expect(body.staged).toContain("Scripts/NewFixture.cs");
      expect(execFileSync("git", ["show", ":Scripts/RewardItem.cs"], { cwd: wt, encoding: "utf8" })).toContain("v1");
    } finally {
      await close();
    }
  });

  it("allows task_workflow(decisionId) to read own, descendant and answered decisions while rejecting unrelated tasks", async () => {
    const repo = tempRepo();
    const { store, service, close } = makeHost();
    try {
      const ws = store.addWorkspace({ name: "Repo", path: repo });
      const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true, leadMode: "local" });
      const worker = store.createTask({ title: "执行", workspaceId: ws.id, managerTaskId: lead.id });
      const other = store.createTask({ title: "无关任务", workspaceId: ws.id });
      const wsess = store.createSession({ taskId: worker.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, options: {} });
      const q = service.collab.requestDecisionFromSession(wsess.id, "选方案 A 还是 B？", ["A", "B"]);

      // Worker can read its own decision; lead can read routed decision; unrelated task still rejected
      expect(service.orchestration.pendingDecision(worker.id, q.id)).toMatchObject({ id: q.id, state: "open" });
      expect(service.orchestration.pendingDecision(lead.id, q.id)).toMatchObject({ id: q.id, state: "open" });
      expect(() => service.orchestration.pendingDecision(other.id, q.id)).toThrow(/待决问题/);

      // After answering, worker and lead can still inspect the decision & answer instead of getting not_found
      const lsess = store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: "local", options: { permission: "read-only" } });
      store.setKv(`codex-lead-readonly:${lsess.id}`, "local");
      service.orchestration.answerDecision(lsess.id, q.id, "A");
      expect(service.orchestration.pendingDecision(worker.id, q.id)).toMatchObject({ id: q.id, state: "answered", answer: "A" });
      expect(service.orchestration.pendingDecision(lead.id, q.id)).toMatchObject({ id: q.id, state: "answered", answer: "A" });
    } finally {
      await close();
    }
  });

  it("caches OutcomeLibrary scans across repeat list() calls and invalidates immediately on new items or file deletion", async () => {
    const repo = tempRepo();
    const { store, service, close } = makeHost();
    try {
      const ws = store.addWorkspace({ name: "Repo", path: repo });
      const task = store.createTask({ title: "文档任务", workspaceId: ws.id });
      const sess = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, options: {} });
      const docPath = join(repo, "report.md");
      writeFileSync(docPath, "# Report\n");
      store.appendItem({ id: "a-1", sessionId: sess.id, type: "agent", streaming: false, markdown: "已生成 `report.md`", createdAt: new Date().toISOString() });

      const first = service.outcomeLibrary.list({ workspaceId: ws.id });
      expect(first.entries.some(e => e.path === "report.md")).toBe(true);

      // Repeat call hits per-task cache and returns same entry
      const second = service.outcomeLibrary.list({ workspaceId: ws.id });
      expect(second.entries.some(e => e.path === "report.md")).toBe(true);

      // Deleting the live file on disk immediately invalidates the live-file entry
      rmSync(docPath);
      const afterDelete = service.outcomeLibrary.list({ workspaceId: ws.id });
      expect(afterDelete.entries.some(e => e.path === "report.md")).toBe(false);

      // Appending a new agent message immediately invalidates the DB fingerprint
      const doc2 = join(repo, "report2.md");
      writeFileSync(doc2, "# Report 2\n");
      store.appendItem({ id: "a-2", sessionId: sess.id, type: "agent", streaming: false, markdown: "已生成 `report2.md`", createdAt: new Date().toISOString() });
      const afterAppend = service.outcomeLibrary.list({ workspaceId: ws.id });
      expect(afterAppend.entries.some(e => e.path === "report2.md")).toBe(true);
    } finally {
      await close();
    }
  });
});
