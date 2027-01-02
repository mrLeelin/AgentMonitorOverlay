import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile, Task } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { bindings, currentPractices, experienceMatches, parsePracticeUses, plannedPractices, practiceRef } from "../botdata/experience.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { Experiences } from "./experiences.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-experience-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "模拟", runtime: "codex", provider: "amo-mock", model: "mock" }];
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => {
    await host.stopWorkflows();
    await servers.close();
    store.close();
    removeTempDir(root);
  });
  function project(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    return store.addWorkspace({ path, name });
  }
  const a = project("alpha"), b = project("beta");
  const api = new Experiences(host, input => host.outcomeLibrary.preview(input), input => host.outcomes.preview(input));
  const old = store.createTask({ title: "攻击表现第一版", workspaceId: a.id, column: "done" });
  const pick = (task: Task, entryId: string) => {
    const selection = { workspaceId: task.workspaceId, taskId: task.id, entryId };
    return { ...selection, revision: host.outcomeLibrary.preview(selection).revision };
  };
  const note = host.outcomeLibrary.saveConclusion({ workspaceId: a.id, taskId: old.id, title: "连射表现", text: "持续射击时扩散，停火后逐渐收束。" });
  const input = { ...api.draft(pick(old, note.id)), topics: ["近防炮"], check: "对照连射与停火的散布截图", boundary: "实机未测",
    enabled: true, learners: [] as string[], authorIds: [] as string[], operationId: "save" };
  const bot = (name: string) => host.bots.save({ name, profileId: "mock", purpose: "游戏表现", memory: "", workspaceId: null, enabled: true });
  const scope = (task: Task) => ({ workspaceId: task.workspaceId, taskId: task.id });
  const lastInput = () => (servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").at(-1)!.params as { input: { text?: string }[] })
    .input.flatMap(row => row.text ?? []).join("\n");
  async function dispatch(extra: Record<string, unknown> = {}) {
    const topic = host.topics.createTopic({ title: "游戏" });
    const rootTask = store.createTask({ title: "制作游戏", workspaceId: a.id, topicId: topic.id, lead: true });
    const lead = bindLeadFixture(host, store.createSession({ taskId: rootTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "mock", workspaceId: a.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-" + rootTask.id }));
    const now = new Date().toISOString();
    store.appendItem({ id: "lead-turn", sessionId: lead.id, createdAt: now, type: "turn", turnId: "lead-turn", state: "running", startedAt: now });
    const plan = await host.taskPlans.propose(lead.id, { summary: "派工", tasks: [
      { key: "worker", title: "调整近防炮", firstMessage: "调优射击", permission: "workspace-write", ...extra },
    ] });
    const task = host.requireTask(plan.created![0]!.taskId);
    await vi.waitFor(() => expect(store.listSessions({ taskId: task.id })).toHaveLength(1), { timeout: 8000 });
    const worker = store.listSessions({ taskId: task.id })[0]!;
    return { task, lead, worker };
  }
  return { store, host, a, b, api, old, input, bot, pick, scope, dispatch, lastInput };
}

it("presents search candidates without deciding whether a negative clause excludes their use", () => {
  const { host, input, api, a, store } = fixture();
  api.save(input);
  const map = host.tasks.createTaskRecord({ workspaceId: a.id, title: "远征地图", firstMessage: "只改地图，不改近防炮。" });
  expect(bindings(store, map.id)).toHaveLength(1);
  expect(currentPractices(store,map)?.message).toContain("候选资料");
  expect(experienceMatches(store, a.id, "只改地图，不改近防炮。")).toHaveLength(1);
  expect(experienceMatches(store, a.id, "不要只看近防炮，还要复盘近防炮的散布变化")).toHaveLength(1);
  expect(experienceMatches(store, a.id, "调整地图和水面。")).toHaveLength(0);
  expect(experienceMatches(store, a.id, "调整近防炮，不改地图。")).toHaveLength(1);
});

it("matches the actual first message even with an explicit unrelated title, and checks delivery against the mock runtime", async () => {
  const { host, api, input, a, scope, lastInput } = fixture();
  api.save(input);
  const { task } = await host.tasks.createTask({ workspaceId: a.id, title: "战斗调优", firstSession: { profileId: "mock", text: "请调整近防炮表现" } });
  expect(lastInput()).toContain(input.method);
  expect(lastInput()).toContain(input.boundary);
  expect(api.list(scope(task)).uses).toMatchObject([{
    state: "provided", method: input.method, check: input.check, boundary: input.boundary, evidence: input.evidence,
  }]);
}, 20000);

it("drops obsolete automatic suggestions when the person edits a pending card before the first session", async () => {
  const { host, api, input, a, scope, lastInput } = fixture();
  api.save(input);
  const task = host.tasks.createTaskRecord({ workspaceId: a.id, title: "近防炮", firstMessage: "制作近防炮" });
  expect(api.list(scope(task)).uses[0]?.state).toBe("pending");
  host.tasks.patchTask(task.id, { title: "地图渲染", firstMessage: "只修改地形与水面" });
  await host.tasks.addSession(task.id, { profileId: "mock", text: "只修改地形与水面" });
  expect(lastInput()).not.toContain(input.method);
  expect(api.list(scope(task)).uses).toEqual([]);
}, 20000);

it("rechecks the source for a lost save receipt after revocation, including already-bound cards", () => {
  const { host, store, a, api, old, input, bot } = fixture();
  const sourceMember = bot("来源协作"), other = bot("仍可用");
  host.tasks.changeCapability(old.id, { add: sourceMember.id });
  const saved = api.save(input);
  const child = host.tasks.createTaskRecord({ workspaceId: a.id, title: "近防炮" });
  expect(currentPractices(store, child)?.live).toHaveLength(1);
  host.projects.updateWorkspace(a.id, { allowedBotIds: [other.id] });
  expect(() => host.outcomeLibrary.preview({ ...input.source })).toThrow();
  expect(api.list({ workspaceId: a.id }).records).toEqual([]);
  expect(currentPractices(store, child)?.live ?? []).toEqual([]);
  expect(() => api.save({ ...input, expected: practiceRef(saved), operationId: "update" })).toThrow();
  expect(() => api.save(input)).toThrow();
});

it("stops returning project examples to a still-appointed Bot lead after its project scope is revoked", async () => {
  const { host, a, api, input, bot, dispatch } = fixture();
  const remaining = bot("保留授权的成员");
  api.save({ ...input, learners: [remaining.id] });
  const { lead } = await dispatch({ title: "地图", practiceRefs: [] });
  const choices = () => host.botLeads.holderChoices(lead.id, { query: "调整近防炮" });
  expect((await choices()).experiences).toHaveLength(1);
  host.projects.updateWorkspace(a.id, { allowedBotIds: [remaining.id] });
  const revoked = await choices();
  expect(revoked.experiences).toEqual([]);
  expect(revoked.bots.flatMap(b => b.examples)).toEqual([]);
}, 20000);

it("only credits the actual recipient session and does not supply disabled experience in a subsequent turn", async () => {
  const { host, store, api, input, a, scope, lastInput } = fixture();
  const ref = practiceRef(api.save(input));
  const { task, session } = await host.tasks.createTask({ workspaceId: a.id, title: "调整近防炮", firstSession: { profileId: "mock", text: "检查射击" } });
  expect(lastInput()).toContain(input.method);
  const claim = [{ ...ref, applied: "用于连射收束" }];
  const other = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "mock",
    workspaceId: a.id, title: "未接收的第二会话", status: "idle", writer: "workbench", runtimeRef: null });
  expect((await host.bots.botTurnContext(other.id))?.join("\n")).toContain(input.method);
  expect(bindings(store, task.id)[0]?.supplied).toEqual([session!.id]);
  expect(() => parsePracticeUses(store, task, other.id, claim, [])).toThrow();
  expect(parsePracticeUses(store, task, session!.id, claim, [])).toEqual(claim);
  await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"), { timeout: 8000 });
  api.save({ ...input, expected: ref, operationId: "disable", enabled: false });
  await host.sessions.sendMessage(session!.id, "继续");
  expect(lastInput()).not.toContain(input.method);
  expect(() => parsePracticeUses(store, task, session!.id, claim, [])).toThrow();
  expect(api.list(scope(task)).uses[0]?.state).toBe("disabled");
}, 20000);

it("does not certify a method from an unrelated successful check on an accepted delivery", async () => {
  const { host, api, input, dispatch, scope, lastInput } = fixture();
  const ref = practiceRef(api.save(input));
  const { task, lead, worker } = await dispatch();
  await vi.waitFor(() => expect(api.list(scope(task)).uses[0]?.state).toBe("provided"), { timeout: 8000 });
  expect(lastInput()).toContain(input.method);
  const result = host.orchestration.submit(worker.id, "完成地图与武器调优", "已核对地图加载日志", {
    acceptanceChecks: [{ criterion: "地图正常加载", status: "verified", detail: "地图加载完成，日志无报错" }],
    practiceUses: [{ ...ref, applied: "调节了散布", checkIndex: 0 }],
  });
  host.orchestration.review(lead.id, result.id, true, "核对地图日志通过");
  const usage = api.list(scope(task)).uses[0]!;
  expect(usage.state).toBe("adopted");
  expect(usage.proof).toBeUndefined();
}, 20000);

it("does not display a previous project's adoption text after moving the consuming card to a second project", async () => {
  const { host, api, store, input, dispatch, scope, b } = fixture();
  const ref = practiceRef(api.save(input));
  const { task, lead, worker } = await dispatch();
  await vi.waitFor(() => expect(api.list(scope(task)).uses[0]?.state).toBe("provided"), { timeout: 8000 });
  const applied = "甲项目专用的火炮散布参数";
  const result = host.orchestration.submit(worker.id, "完成调优", "已对比两张截图", {
    acceptanceChecks: [{ criterion: input.check, status: "verified", detail: "连射扩散，停火后两秒收束" }],
    practiceUses: [{ ...ref, applied, checkIndex: 0 }],
  });
  host.orchestration.review(lead.id, result.id, true, "核对通过");
  expect(api.list(scope(task)).uses[0]).toMatchObject({ state: "verified", applied });
  const history = JSON.stringify(host.orchestration.results(task.id));
  const moved = await host.tasks.patchTask(task.id, { workspaceId: b.id });
  expect(JSON.stringify(host.orchestration.results(task.id))).toBe(history);
  expect(currentPractices(store, moved)?.live ?? []).toEqual([]);
  expect(api.list(scope(moved)).uses).toEqual([]);
}, 20000);

it("separates a real contributor from a learner without changing the historical delivery or statistics", async () => {
  const { host, api, input, bot, dispatch, pick, a } = fixture();
  const author = bot("原作者"), student = bot("学习者");
  const { task, lead, worker } = await dispatch({ holderBotId: author.id, holderReason: "负责这版" });
  const result = host.orchestration.submit(worker.id, "完成武器表现", "截图见记录", {
    acceptanceChecks: [{ criterion: input.check, status: "verified", detail: "前后两张截图已核对" },
      { criterion: "实机帧率", status: "unverified", detail: "缺少实机" }],
  });
  host.orchestration.review(lead.id, result.id, true, "散布通过，帧率另测");
  const original = () => JSON.stringify([host.orchestration.results(task.id), host.bots.deliveryRecord(author.id, a.id), host.bots.deliveryRecord(student.id, a.id)]);
  const before = original();
  const draft = api.draft(pick(host.requireTask(task.id), "delivery/" + result.id));
  expect(draft.contributors.map(c => c.id)).toEqual([author.id]);
  expect(draft.evidence).toContain("实机帧率");
  const request = { ...input, ...draft, topics: input.topics, learners: [student.id], authorIds: [author.id] };
  expect(() => api.save({ ...request, authorIds: [student.id] })).toThrow("未参与");
  const uncredited = api.save({ ...request, authorIds: [] });
  const stored = api.list({ workspaceId: a.id }).records.find(row => row.id === uncredited.id);
  expect(stored).toMatchObject({ authorIds: [], contributors: [{ id: author.id, name: author.name }] });
  const edit = { ...request, expected: practiceRef(uncredited), operationId: "attribute" };
  expect(() => api.save({ ...edit, authorIds: [student.id] })).toThrow("未参与");
  const active = api.save(edit);
  expect(api.list({ workspaceId: a.id, botId: student.id }).records).toMatchObject([{ learners: [student.id], authorIds: [author.id] }]);
  const matched = await host.botLeads.holderChoices(lead.id, { query: "继续近防炮" });
  expect(matched.bots.find(b => b.botId === student.id)?.examples).toMatchObject([{ relation: "已学习" }]);
  expect(matched.bots.find(b => b.botId === author.id)?.examples).toMatchObject([{ relation: "参与已验收作品" }]);
  expect(matched.experiences[0]?.evidence).toContain("实机帧率");
  const corrected = api.save({ ...request, expected: practiceRef(active), authorIds: [], operationId: "correct" });
  const inactive = api.save({ ...request, expected: practiceRef(corrected), enabled: false, operationId: "disable" });
  expect(inactive.authorIds).toEqual([author.id]);
  expect(inactive.evidence).toContain("实机帧率");
  expect((await host.botLeads.holderChoices(lead.id, { query: "继续近防炮" })).experiences).toEqual([]);
  expect(original()).toEqual(before);
}, 20000);

it("retires a cleaned snapshot from matching and already queued cards, or protects that snapshot against cleanup", async () => {
  const { host, old, api, input, a, pick, store } = fixture();
  writeFileSync(join(a.path, "attack.md"), "攻击版本记录");
  const preview = host.outcomes.preview({ taskId: old.id, path: "attack.md" });
  const saved = host.outcomes.choose({ source: preview.source, revision: preview.revision, decision: "use", keep: input.method });
  const source = pick(old, "snapshot/" + saved.id);
  api.save({ ...input, source });
  const task = host.tasks.createTaskRecord({ workspaceId: a.id, title: "近防炮" });
  expect(currentPractices(store, task)?.live).toHaveLength(1);
  const change = { taskId: old.id, versionId: saved.id, action: "unselect" };
  const unselect = await host.outcomes.change(change);
  if (unselect.blocked) return;
  await host.outcomes.change({ ...change, revision: unselect.revision });
  const clean = { ...change, action: "clean" };
  const reviewed = await host.outcomes.change(clean);
  if (reviewed.blocked) return;
  await host.outcomes.change({ ...clean, revision: reviewed.revision });
  expect(() => host.outcomeLibrary.preview(source)).toThrow();
  expect(experienceMatches(store, a.id, "近防炮")).toEqual([]);
  expect(currentPractices(store, task)?.live ?? []).toEqual([]);
});

it("rejects foreign refs, revoked learners and stale saves without creating a Bot or credit", () => {
  const { host, store, old, api, a, b, input, bot } = fixture();
  const student = bot("学习者"), other = bot("另一个人");
  const before = host.bots.list().map(row => row.id);
  const active = api.save({ ...input, learners: [student.id] });
  const ref = practiceRef(active);
  expect(experienceMatches(store, b.id, "近防炮")).toEqual([]);
  expect(api.list({ workspaceId: b.id }).records).toEqual([]);
  expect(() => plannedPractices(store, b.id, [ref])).toThrow();
  const child = host.tasks.createTaskRecord({ workspaceId: a.id, title: "近防炮" });
  host.projects.updateWorkspace(a.id, { allowedBotIds: [other.id] });
  expect(() => api.list({ workspaceId: a.id, botId: student.id })).toThrow();
  expect(() => api.save({ ...input, learners: [student.id], expected: ref, operationId: "teach" })).toThrow();
  api.save({ ...input, expected: ref, method: "新版调优方法", operationId: "revise" });
  expect(() => api.save({ ...input, expected: ref, operationId: "stale" })).toThrow();
  expect(currentPractices(store, child)?.live ?? []).toEqual([]);
  expect(() => plannedPractices(store, a.id, [ref])).toThrow();
  expect(host.orchestration.results(old.id)).toEqual([]);
  expect(host.bots.list().map(row => row.id)).toEqual(before);
});
