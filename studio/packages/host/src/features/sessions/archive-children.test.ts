import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

let root: string, store: Store, servers: FakeServers, service: HostService, parent: Session, taskId: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-archive-children-"));
  store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "p", label: "P", runtime: "codex", provider: null, model: null }];
  servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  const workspaceId = store.addWorkspace({ path: root, name: "A" }).id;
  taskId = store.createTask({ title: "A", workspaceId, column: "doing" }).id;
  parent = store.createSession({ taskId, topicId: null, runtime: "codex", profileId: "p", workspaceId, title: "", status: "idle", writer: "workbench", runtimeRef: null, parentId: null, kind: "main" });
});
afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

function child(status: Session["status"] = "completed", kind: Session["kind"] = "sub", parentId = parent.id) {
  return store.createSession({ ...parent, id: undefined, parentId: kind === "main" ? null : parentId, status, kind });
}

it("archives selected native and delegated children and undoes only this batch", async () => {
  const first = child();
  const delegated = child("running", "main");
  store.setSessionStartedBy(delegated.id, parent.id);
  const second = store.updateSession(delegated.id, { status: "idle" });
  const prior = child();
  store.archiveSubtree(prior.id);
  child("awaiting-approval");
  child("idle");
  child("completed", "fork");
  child("running", "sub", child().id);
  store.appendItem({ id: "pending", sessionId: child().id, createdAt: first.createdAt, type: "user", text: "later", delivery: "held" });
  store.setSessionReportTo(child().id, parent.id);
  expect(service.sessions.finishedChildren(taskId, 1)).toHaveLength(0);
  expect(service.sessions.finishedChildren(taskId).map((s) => s.id).sort()).toEqual([first.id, second.id].sort());
  const selected = await service.sessions.archiveChildren(taskId, { days: 0, selected: [first, second] });
  expect(selected).toHaveLength(2);
  expect(selected.every((s) => s.archivedAt)).toBe(true);
  expect(await service.sessions.restoreChildren(taskId, { selected })).toHaveLength(2);
  expect(store.getSession(prior.id)?.archivedAt).toBeTruthy();
  expect(store.getSession(first.id)?.archivedAt).toBeNull();
});

it("rejects stale previews, review tasks, other tasks and mixed invalid selections without partial archive", async () => {
  const first = child(), second = child();
  const submit = () => service.sessions.archiveChildren(taskId, { days: 0, selected: [first, second] });
  store.updateTask(taskId, { column: "review" });
  await expect(submit()).rejects.toThrow(/状态已变化/);
  store.updateTask(taskId, { column: "doing" });
  const other = store.createTask({ title: "B", workspaceId: first.workspaceId }).id;
  await expect(service.sessions.archiveChildren(other, { days: 0, selected: [first] })).rejects.toThrow(/状态已变化/);
  store.updateSession(second.id, { status: "running" });
  await expect(submit()).rejects.toThrow(/状态已变化/);
  expect(store.getSession(first.id)?.archivedAt).toBeNull();
});

it("keeps goals, wakeups and reports that have not reached the caller", () => {
  const at = parent.updatedAt;
  store.updateSession(child().id, { wake: { loop: { at, prompt: "wait", reason: "later" } } });
  store.updateSession(child().id, { goal: { threadId: "thread", status: "active", objective: "later", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0 } });
  const s = child("completed", "main");
  store.setSessionStartedBy(s.id, parent.id);
  store.setSessionReportTo(s.id, parent.id);
  store.appendItem({ id: "turn", sessionId: s.id, createdAt: at, type: "turn", state: "completed", turnId: "final", startedAt: at });
  store.setKv(`report-turn:${s.id}`, "turn");
  const report = store.appendItem({ id: `i-delegation-report-${s.id}-final`, sessionId: parent.id, createdAt: at, type: "user", delivery: "held", text: "done" });
  expect(service.sessions.finishedChildren(taskId)).toHaveLength(0);
  if (report.type !== "user") throw new Error("missing report");
  const { delivery: _, ...delivered } = report;
  store.replaceItem(delivered);
  expect(service.sessions.finishedChildren(taskId).map((row) => row.id)).toEqual([s.id]);
});
