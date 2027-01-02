import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitRoleUpdate, type HostEvent, type ModelProfile, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { type CodexRpcClient } from "../../runtime/codex/rpc-client.js";
import { HostService } from "../../service.js";
import { unityChecklist } from "./service.js";
import { workerGuidance } from "../../guidance/work-order.js";
import { registerPlaneSharedUnity } from "../../store/plane-bot.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { unityFixturePlan } from "../teamtasks/unity-fixtures.js";
import { writeWorktreeSettings } from "../checkout/settings.js";
import { Store } from "../../store/store.js";
import { saveExecutionPolicy, readExecutionPolicy } from "../../store/execution-policy.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { roleCard, roleCardFor } from "../guide/role.js";

it("numbers static and shared PlayMode checks together, preferring frozen requirements", () => {
  expect(unityChecklist({}, "静态一\r\n\n静态二\n点击\n开窗\n奖励\n重开")).toMatch(/6 项.*\n1\. 静态一[\s\S]*6\. 重开/);
  expect(unityChecklist({ requiredChecks: [{ id: "a", criterion: "冻结项" }] }, "旧项")).toContain("1. 冻结项");
  expect(unityChecklist({}, " ")).toBe("");
  const only = unityChecklist({}, "[静态复核] 版本", true);
  expect(only).toContain("不添加卡外运行项");
  expect(only).not.toContain("playModeCheckCount");
  const mixed = unityChecklist({}, "[静态复核] 版本\n[共享实测] 点击", true);
  for (const part of ["2. [共享实测] 点击", "deferTo=shared", "playModeFile", "playModeMethod", "decision_request"]) expect(mixed).toContain(part);
  expect(unityChecklist({}, "检查\n".repeat(100))).toContain("100 项");
  expect(() => unityChecklist({}, "检查\n".repeat(101))).toThrow("超过交付上限");
  expect(unityChecklist({}, "字".repeat(1000))).toContain("1 项");
  expect(() => unityChecklist({}, "字".repeat(1001))).toThrow("1000 字");
  expect(() => unityChecklist({}, "[共享实测] 点击\n[共享实测] 点击")).toThrow("不能重复");
});

// Stage 16: a 主控 proposes splitting the work into tasks; the person accepts (changed) or dismisses it.

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-gpt", label: "GPT Sol", runtime: "codex", provider: "amo-ds", model: "gpt-sol" },
  { id: "p-plain", label: "Plain", runtime: "codex", provider: "amo-plain", model: null },
  { id: "p-fast", label: "Fast", runtime: "codex", provider: "openai", model: null },
];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let events: HostEvent[];
let alpha: Workspace;
let beta: Workspace;
let topic: Topic;
let leadTask: Task;
let leadSession: Session;
let worker: Session;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-taskplans-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  events = [];
  service.on("event", (e) => events.push(e));
  for (const name of ["alpha", "beta"]) mkdirSync(join(root, name));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
  beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
  topic = service.topics.createTopic({ title: "迁移" });
  leadTask = store.createTask({ title: "迁移主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
  const workerTask = store.createTask({ title: "执行", workspaceId: alpha.id, topicId: topic.id });
  const session = (taskId: string) => store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: `thr-${taskId}` });
  leadSession = bindLeadFixture(service, session(leadTask.id));
  turn(leadSession.id, "lead-initial-turn");
  worker = session(workerTask.id);
});

afterEach(async () => {
  service.taskPlans.stop();
  await service.taskPlans.startReady();
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  removeTempDir(root);
});

const proposal = {
  summary: "把装甲车迁到两个项目",
  tasks: [
    { key: "a", title: "装甲车数据", project: "alpha", description: "先迁数据", firstMessage: "迁装甲车的数据表", model: "GPT Sol" },
    { key: "b", title: "装甲车界面", project: "beta", dependsOn: ["a"] },
    { key: "c", title: "弹射闪电" },
  ],
};

function turn(sessionId: string, id: string) {
  return store.appendItem({ id, sessionId, createdAt: new Date().toISOString(), type: "turn", turnId: id, state: "running", startedAt: new Date().toISOString() });
}

/** Already-open proposals from an older Host remain editable and acceptable after upgrading. */
async function legacyProposal(input: Parameters<typeof service.taskPlans.propose>[1] = proposal) {
  const s = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
  const plan = await service.taskPlans.propose(s.id, input);
  const pending = { ...plan, fromTaskId: leadTask.id, fromSessionId: leadSession.id };
  store.putTaskPlan(pending);
  return pending;
}

function acceptPrerequisite(taskId: string, summary = "前置完成", verification = "隔离验证通过"): void {
  const owner = store.listSessions({ taskId })[0]!;
  const result = service.orchestration.submit(owner.id, summary, verification, { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  service.orchestration.review(leadSession.id, result.id, true, "验收通过");
}

describe("task plans (拆任务提案)", () => {
  function configuredLead() {
    const parent = store.createTask({ title: "按当前模型派工", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const session = bindLeadFixture(service, store.createSession({ ...leadSession, id: undefined, taskId: parent.id, runtimeRef: null, profileId: "p-fast",
      options: { model: "fake-model", effort: "high", fast: true } }));
    turn(session.id, "configured-lead-turn");
    return session;
  }

  it.each(["isolated", "dynamic-ui"])("hands the worker its exact %s evidence fields before the first submission", async testScope => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "独立核对", tasks: [{ title: "核对", firstMessage: "核对输入", testScope, permission: "read-only" }] });
    const taskId = plan.created![0]!.taskId;
    const [session] = store.listSessions({ taskId });
    const first = store.findItems(session!.id, "user", {})[0];
    expect(first).toMatchObject({ text: expect.stringContaining("testEvidence.isolation") });
    expect(first).toMatchObject({ text: expect.stringContaining("testEvidence.diffReview") });
    if (testScope === "dynamic-ui") expect(first).toMatchObject({ text: expect.stringContaining("input、expected、display") });
    expect(() => service.taskPlans.worktrees.verifyDelivery(store.getTask(taskId)!, session!, [
      { taskId, sessionId: "current", cwd: alpha.path, baseCommit: "abc1234" },
    ])).toThrow(/没有分配 AMO 工作树.*省略 worktrees/);
  });

  it("sends compact first assignments at creation and never folds a later acceptance requirement", async () => {
    const firstMessage = "检查数据\n## 参考资料\n" + "示例".repeat(2000) + "\n## 验收\n禁止改动存档。";
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "检查", tasks: [{ title: "检查", firstMessage }] });
    const [worker] = store.listSessions({ taskId: plan.created![0]!.taskId });
    await vi.waitFor(() => expect(store.getSession(worker!.id)?.status).toBe("idle"));
    const [row] = store.findItems(worker!.id, "user");
    expect(row).toMatchObject({ text: expect.stringContaining("禁止改动存档"), communication: { kind: "assignment" } });
    expect(row?.type === "user" && row.text).not.toContain(firstMessage);
    expect(service.orchestration.readReply(worker!.id, row!.id).text).toContain(firstMessage);
    expect(() => service.orchestration.readReply(leadSession.id, row!.id)).toThrow();
  });

  it("holds a worker without its delivery tools, then resends the original assignment in the same session", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: false, waiting: 1 });
    service.taskPlans.startupContext = () => "批准计划指引";
    const { client } = await servers.ensure("p-ds");
    const request = client.request.bind(client);
    let available = false;
    const rpc = vi.spyOn(client, "request").mockImplementation(((...args: Parameters<CodexRpcClient["request"]>) => {
      if (args[0] === "mcpServerStatus/list" && !available) return Promise.resolve({ data: [], nextCursor: null });
      return request(...args);
    }) as CodexRpcClient["request"]);
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "核对交付工具", tasks: [{ title: "执行卡", firstMessage: "原始派工内容" }] });
    const taskId = plan.created![0]!.taskId;
    const [session] = store.listSessions({ taskId });
    expect(session).toBeDefined();
    const [blocked] = store.listItems(session!.id);
    expect(blocked).toMatchObject({ type: "user", text: "原始派工内容\n\n批准计划指引", delivery: "unsent", deliveryReason: expect.stringContaining("task_submit_result") });
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain("turn/start");
    expect(service.sessions.inbox.put).toHaveBeenCalledWith(leadSession.id, expect.stringContaining("task_submit_result"), undefined, expect.any(String), expect.any(Object));

    available = true;
    await service.sessions.resend(session!.id, blocked!.id);
    await vi.waitFor(() => expect(store.hasWorkInput(session!.id)).toBe(true));
    await service.taskPlans.startReady();
    expect(store.getTask(taskId)?.firstMessage).toBeUndefined();
    expect(store.getKv(`task.assignment:${taskId}`)?.value).toBe("原始派工内容");
    expect(store.listSessions({ taskId }).map((entry) => entry.id)).toEqual([session!.id]);
    expect(store.listItems(session!.id).filter((item) => item.type === "user").map((item) => item.id)).toEqual([blocked!.id]);
    await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"));
    const submit = amoToolsFor(service, { sessionId: session!.id }).find((tool) => tool.name === "task_submit_result")!;
    const result = await submit.run({ summary: "沿用原会话交付", verification: "原派工消息仅送达一次", acceptanceChecks: [{ criterion: "原会话交付", status: "verified", detail: "原派工消息仅送达一次" }] });
    expect(result.isError).toBeUndefined();
    expect(service.orchestration.results(taskId)).toMatchObject([{ sessionId: session!.id, state: "submitted" }]);
    const workflow = service.orchestration.workflow(taskId, "local");
    expect(workflow.assignments?.[taskId]).toBe("原始派工内容");
    expect(workflow.dispatchHistory?.[taskId]?.rounds[workflow.results[0]!.id]?.events).toMatchObject([{ kind: "resend", sessionId: session!.id }]);
  });

  it("accepts a legacy topic lead only after the person selects a live Bot, preserving its paused task and scope", async () => {
    const source = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const bot = service.bots.save({ name: "专题负责人", purpose: "验收旧提案", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    const plan = { id: "legacy-lead", topicId: topic.id, fromTaskId: null, fromSessionId: source.id, state: "open" as const,
      createdAt: new Date().toISOString(), decidedAt: null, summary: "旧提案", tasks: [{ key: "lead", title: "旧任务", lead: true, dependsOn: [], workspaceId: alpha.id, firstMessage: "保留原话" }] };
    store.putTaskPlan(plan);
    await expect(service.taskPlans.accept(plan.id, { run: true })).rejects.toThrow(/机器人/);
    await expect(service.taskPlans.accept(plan.id, { tasks: [{ key: "lead", leadBotId: "missing" }], run: true })).rejects.toThrow();
    expect(store.getTaskPlan(plan.id)?.state).toBe("open");
    const input = { tasks: [{ key: "lead", leadBotId: bot.id }], run: false };
    const accepted = await service.taskPlans.accept(plan.id, input);
    const id = accepted.created![0]!.taskId;
    expect(await service.taskPlans.accept(plan.id, input)).toEqual(accepted);
    expect(store.getTask(id)).toMatchObject({ lead: true, managerTaskId: null, topicId: topic.id, column: "todo", firstMessage: "保留原话" });
    expect(service.botLeads.currentTerm(id)).toMatchObject({ botId: bot.id, runState: "paused" });
    expect(store.listSessions({ taskId: id })).toEqual([]);
    expect(service.canvases.canvas(topic.id).nodes.filter(n => n.kind === "task" && n.taskId === id)).toHaveLength(1);
  });

  it("keeps new standalone lead creation out of a topic session's proposal", async () => {
    const session = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    await expect(service.taskPlans.propose(session.id, { summary: "专题提案", tasks: [{ title: "新主控", lead: true }] })).rejects.toThrow(/新建任务页/);
    const plan = await service.taskPlans.propose(session.id, { summary: "专题提案", tasks: [{ key: "worker", title: "执行任务" }] });
    await expect(service.taskPlans.accept(plan.id, { tasks: [{ key: "worker", lead: true }] })).rejects.toThrow(/不能改为总主控/);
    const accepted = await service.taskPlans.accept(plan.id, { run: false });
    expect(store.getTask(accepted.created![0]!.taskId)?.lead).toBeUndefined();
  });

  it("waits for the actual accepted prerequisite commit before starting a separate checkout and rejects stale evidence on reopen", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: false, waiting: 1 });
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(alpha.path, "init");
    git(alpha.path, "commit", "--allow-empty", "-m", "approved base");
    const baseCommit = git(alpha.path, "rev-parse", "HEAD");
    const input = { summary: "先改代码，再接入验证", operationKey: "two-worktrees", tasks: [
      { key: "a", title: "前置实现", completionCriteria: "提交代码和验证证据", execution: { kind: "worktree", baseCommit } },
      { key: "b", title: "接入验证", execution: { kind: "worktree", baseCommit, integrateFrom: ["a"] }, dependsOn: ["a"] },
    ] };
    const plan = await service.taskPlans.propose(leadSession.id, input);
    const [sourceId, targetId] = plan.created!.map((item) => item.taskId) as [string, string];
    const source = store.listSessions({ taskId: sourceId })[0]!;
    const targetState = service.taskPlans.worktreeIntegrations(targetId), checkout = targetState.worktree!;
    expect(store.getTask(sourceId)?.description).toContain("提交代码和验证证据");
    expect(source.cwd).toBeTruthy();
    expect(source.cwd).not.toEqual(checkout.cwd);
    expect(git(checkout.cwd, "rev-parse", "HEAD")).toBe(baseCommit);
    expect(targetState.waiting).toEqual([{ prerequisiteTaskId: sourceId, prerequisiteResultId: null }]);
    expect(store.listSessions({ taskId: targetId })).toHaveLength(0);

    writeFileSync(join(source.cwd!, "change.txt"), "implemented\n");
    git(source.cwd!, "add", "change.txt");
    git(source.cwd!, "commit", "-m", "implementation");
    const commit = git(source.cwd!, "rev-parse", "HEAD");
    await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
    const result = service.orchestration.submit(source.id, "已实现", "Git 夹具提交及测试记录", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result.worktrees).toEqual([{ taskId: sourceId, sessionId: source.id, cwd: source.cwd, baseCommit, headCommit: commit }]);
    service.orchestration.review(leadSession.id, result.id, true, "已审核前置");
    await service.taskPlans.startReady();
    expect(service.taskPlans.waitingFor(targetId)).toEqual([]);
    await expect(service.tasks.addSession(targetId, { profileId: "p-ds", text: "不能提前启动" })).rejects.toMatchObject({ details: { reason: "worktree-integration-pending", waiting: [{ prerequisiteTaskId: sourceId, prerequisiteResultId: result.id }] } });
    expect(store.listSessions({ taskId: targetId })).toHaveLength(0);

    const receiptInput = { operationId: "integrate-1", prerequisiteTaskId: sourceId, prerequisiteResultId: result.id, worktreeId: checkout.id, evidence: { kind: "commit" as const, commit } };
    expect(() => service.taskPlans.worktrees.add(targetId, receiptInput)).toThrow(/已接入此工作树/);
    const patch = service.taskPlans.worktrees.add(targetId, { ...receiptInput, operationId: "patch-1", evidence: { kind: "patch", evidenceRef: "fixture.patch" } });
    expect(patch.verification).toBe("needs-review");
    expect(service.taskPlans.worktreeIntegrations(targetId).waiting).toHaveLength(1);
    const returned = service.taskPlans.worktrees.review(targetId, patch.operationId, { prerequisiteResultId: result.id, accept: false, review: "补丁尚未应用" });
    expect(returned.verification).toBe("returned");
    expect(() => service.taskPlans.worktrees.review(targetId, patch.operationId, { prerequisiteResultId: result.id, accept: true, review: "另一窗口重复审批" })).toThrow(/已处理/);
    git(checkout.cwd, "merge", "--ff-only", commit);
    const receipt = service.taskPlans.worktrees.add(targetId, receiptInput);
    expect(receipt.verification).toBe("git");
    expect(service.taskPlans.worktrees.add(targetId, receiptInput)).toEqual(receipt);
    expect(() => service.taskPlans.worktrees.add(targetId, { ...receiptInput, evidence: { kind: "manual", evidenceRef: "其他" } })).toThrow(/其他参数/);
    await service.taskPlans.startReady();
    const target = store.listSessions({ taskId: targetId })[0]!;
    expect(target.cwd).toBe(checkout.cwd);
    expect(store.listSessions({ taskId: targetId })).toHaveLength(1);
    expect(service.sharedContext.prerequisites(targetId)).toEqual([result.id]);
    expect((await service.taskPlans.propose(leadSession.id, input)).created).toEqual(plan.created);

    service.tasks.patchTask(sourceId, { column: "doing" });
    await vi.waitFor(() => expect(store.getSession(target.id)?.status).toBe("idle"));
    await expect(service.sessions.sendMessage(target.id, "前置已失效，需要新版本", [], [], { purpose: "reopen" })).rejects.toThrow(/等待接入前置改动/);
    expect(service.taskPlans.worktreeIntegrations(targetId)).toMatchObject({ waiting: [{ prerequisiteTaskId: sourceId, prerequisiteResultId: null }], receipts: [returned, receipt] });
  }, 20_000);

  it("retries one dispatch in its turn but creates new work in a new turn after the old work is accepted", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    turn(leadSession.id, "dispatch-first-turn");
    const input = { summary: "再次检查分支并提交风险报告", tasks: [{ title: "执行交叉检查" }] };
    const first = await service.taskPlans.propose(leadSession.id, input);
    acceptPrerequisite(first.created![0]!.taskId);
    expect(store.getTask(first.created![0]!.taskId)?.column).toBe("done");
    expect((await service.taskPlans.propose(leadSession.id, input)).id).toBe(first.id);
    turn(leadSession.id, "dispatch-second-turn");
    const second = await service.taskPlans.propose(leadSession.id, input);
    expect(second.id).not.toBe(first.id);
    expect(second.created![0]!.taskId).not.toBe(first.created![0]!.taskId);
    expect(store.getTask(second.created![0]!.taskId)?.column).toBe("doing");
  });

  it("returns failed automatic dispatch to the lead and allows a corrected retry with the same key", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    const input = { summary: "执行获批工单", operationKey: "retry-dispatch", tasks: [{ title: "执行修复", description: "a".repeat(1500), completionCriteria: "b".repeat(600) }] };
    const before = store.listTaskPlans();
    await expect(service.taskPlans.propose(leadSession.id, input)).rejects.toThrow(/任务说明和完成标准合计不得超过 2000 字符/);
    expect(store.listTaskPlans()).toEqual(before);
    expect(store.listTasks().filter((task) => task.managerTaskId === leadTask.id)).toHaveLength(0);
    const corrected = { ...input, tasks: [{ ...input.tasks[0]!, description: "修复并验证" }] };
    const plan = await service.taskPlans.propose(leadSession.id, corrected);
    expect(plan.state).toBe("accepted");
    expect(plan.created).toHaveLength(1);
    expect((await service.taskPlans.propose(leadSession.id, corrected)).id).toBe(plan.id);
  });

  it("keeps a legacy failed Plane dispatch out of the human proposal queue", async () => {
    const session = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const proposal = await service.taskPlans.propose(session.id, { summary: "待确认分工", tasks: [{ title: "确认分工" }] });
    const failed = { ...proposal, id: "legacy-failed-plane-dispatch", fromTaskId: leadTask.id, fromSessionId: leadSession.id, planePlanHash: "plane-approved-plan" };
    store.putTaskPlan(failed);
    expect(service.taskPlans.list().map((plan) => plan.id)).toEqual([proposal.id]);
    await expect(service.taskPlans.accept(failed.id, { run: true })).rejects.toThrow(/由机器人主控处理/);
    expect(store.getTaskPlan(failed.id)?.state).toBe("open");
  });

  it("uses an explicit operation key for cross-turn retries and rejects reusing it for changed work", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    const input = { summary: "明确的一次检查请求", operationKey: "review-operation-1", tasks: [{ title: "检查分支" }] };
    const first = await service.taskPlans.propose(leadSession.id, input);
    turn(leadSession.id, "later-turn-with-retry");
    service.removeAllListeners("event");
    service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    const recovered = service.taskPlans;
    expect((await recovered.propose(leadSession.id, input)).id).toBe(first.id);
    await expect(recovered.propose(leadSession.id, { ...input, topicTitle: "改成另一份专题目标" })).rejects.toThrow(/operationKey/);
    const second = await recovered.propose(leadSession.id, { ...input, operationKey: "review-operation-2" });
    expect(second.id).not.toBe(first.id);
    for (const child of first.created!) expect(store.listSessions({ taskId: child.taskId })).toHaveLength(1);
  });

  it("keeps no-turn legacy callers usable without guessing a permanent session-wide dispatch identity", async () => {
    const legacy = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const input = { summary: "没有可识别回合的旧调用", tasks: [{ title: "确认分工" }] };
    const first = await service.taskPlans.propose(legacy.id, input);
    const second = await service.taskPlans.propose(legacy.id, input);
    expect(second.id).not.toBe(first.id);
    expect(first.operationId).toBeUndefined();
    expect(second.operationId).toBeUndefined();
    await expect(service.taskPlans.propose(legacy.id, { ...input, operationKey: " " })).rejects.toThrow(/operationKey/);
  });

  it("repairs a legacy root's missing topic and card without allowing its anonymous session to split work", async () => {
    const legacy = store.createTask({ title: "投币按钮", workspaceId: alpha.id, lead: true });
    const source = store.createSession({ ...leadSession, id: undefined, taskId: legacy.id, runtimeRef: null });
    service.botLeads.repairLegacyTrees();
    const repaired = store.getTask(legacy.id)!;
    expect(store.getTopic(repaired.topicId!)?.title).toContain("投币按钮");
    expect(service.canvases.canvas(repaired.topicId!).nodes).toHaveLength(1);
    await expect(service.taskPlans.propose(source.id, { summary: "拆资源与音效", tasks: [{ title: "资源交付" }] })).rejects.toThrow(/只有现任主控/);
  });

  it("places an unplaced manager with both children without inventing dependencies", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "分支交叉检查并交付风险报告", tasks: [{ title: "代码检查" }, { title: "资源检查" }] });
    const doc = service.canvases.canvas(topic.id);
    expect(doc.nodes.filter((n) => n.kind === "task").map((n) => n.taskId).sort()).toEqual([leadTask.id, ...plan.created!.map((c) => c.taskId)].sort());
    expect(doc.edges).toEqual([]);
    expect(plan.created!.map((c) => store.getTask(c.taskId)?.managerTaskId)).toEqual([leadTask.id, leadTask.id]);
    const parent = doc.nodes.find((n) => n.kind === "task" && n.taskId === leadTask.id)!;
    const children = doc.nodes.filter((n) => n.kind === "task" && n.taskId !== leadTask.id);
    expect(children[0]!.pos.y).toBe(children[1]!.pos.y);
    expect(children[0]!.pos.x).not.toBe(children[1]!.pos.x);
    expect(children[0]!.pos.y - parent.pos.y).toBeGreaterThanOrEqual(160);
  });

  it("deduplicates concurrent and reconstructed dispatch within the appointed topic", async () => {
    const input = { summary: "检查代码与资源并交付合并风险报告", topicTitle: "DarkEvil-Story分支交叉检查：缺陷与合并风险报告", tasks: [{ title: "检查代码", model: "GPT Sol" }, { title: "检查资源" }] };
    const count = store.listTopics().length;
    const [a, b] = await Promise.all([service.taskPlans.propose(leadSession.id, input), service.taskPlans.propose(leadSession.id, input)]);
    expect(a.id).toBe(b.id);
    expect(store.listTopics()).toHaveLength(count);
    expect(store.getTopic(a.topicId!)?.title).toBe(topic.title);
    expect(store.getTask(leadTask.id)?.topicId).toBe(a.topicId);
    expect(service.canvases.canvas(a.topicId!).nodes).toHaveLength(3);
    service.removeAllListeners("event");
    service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    const recovered = service.taskPlans;
    expect((await recovered.propose(leadSession.id, input)).id).toBe(a.id);
    expect((await recovered.accept(a.id, { run: true })).created).toEqual(a.created);
    for (const child of a.created!) expect(store.listSessions({ taskId: child.taskId })).toHaveLength(1);
  });

  it("keeps already placed ancestor cards, groups and coordinates, and leaves unrelated tasks unplaced", async () => {
    const top = store.createTask({ title: "原上级", lead: true, workspaceId: alpha.id, topicId: topic.id });
    service.tasks.setManager(leadTask.id, top.id);
    const peer = store.createTask({ title: "旁支任务", workspaceId: alpha.id, topicId: topic.id });
    const group = service.canvases.canvasCreateGroup(topic.id, { title: "保留分组" });
    service.canvases.canvasPlaceTask(leadTask.id, group.groupId);
    service.canvases.canvasMove(topic.id, { target: leadTask.id, x: 125, y: 210 });
    const before = service.canvases.canvas(topic.id);
    await service.taskPlans.propose(leadSession.id, { summary: "补齐管理端点", tasks: [{ title: "工作一" }, { title: "工作二" }] });
    const after = service.canvases.canvas(topic.id);
    expect(after.nodes.find((n) => n.kind === "task" && n.taskId === leadTask.id)).toEqual(before.nodes[0]);
    expect(after.groups).toEqual(before.groups);
    expect(after.nodes.filter((n) => n.kind === "task").map((n) => n.taskId)).toContain(top.id);
    expect(after.nodes.some((n) => n.kind === "task" && n.taskId === peer.id)).toBe(false);
    expect(store.getTask(leadTask.id)?.managerTaskId).toBe(top.id);
  });

  it("rolls back groups and tasks on a filing failure, then retries the same plan", async () => {
    const before = { topics: store.listTopics().length, tasks: store.listTasks().length };
    events.length = 0;
    const input = { summary: "原子派工", topicTitle: "投币按钮：实现并验收", tasks: [{ title: "资源" }, { title: "音效", project: "beta" }] };
    const pending = await legacyProposal(input);
    const place = service.canvases.canvasPlaceTask.bind(service.canvases);
    let children = 0;
    const failing = vi.spyOn(service.canvases, "canvasPlaceTask").mockImplementation((id, group, actor) => {
      if (id !== leadTask.id && ++children === 2) throw new Error("mock filing failed");
      return place(id, group, actor);
    });
    await expect(service.taskPlans.accept(pending.id, { run: true })).rejects.toThrow("mock filing failed");
    expect(store.listTopics()).toHaveLength(before.topics);
    expect(store.listTasks()).toHaveLength(before.tasks);
    expect(store.getTask(leadTask.id)?.topicId).toBe(topic.id);
    expect(store.getKv("taskplans.pending-starts")).toBeUndefined();
    expect(events.filter((e) => ["topic.upserted", "task.upserted", "canvas.updated"].includes(e.type))).toEqual([]);
    expect(store.getTaskPlan(pending.id)?.state).toBe("open");
    failing.mockRestore();
    const accepted = await service.taskPlans.accept(pending.id, { run: true });
    expect(accepted.id).toBe(pending.id);
    expect(accepted.created).toHaveLength(2);
    expect(service.canvases.canvas(accepted.topicId!).nodes).toHaveLength(3);
    expect(store.listTopics()).toHaveLength(before.topics);
  });

  it("validates all parameters and scope before creating a topic, without migrating peer trees", async () => {
    store.updateTask(leadTask.id, { topicId: null, title: "审查" });
    const before = store.listTopics().length;
    expect(service.topics.leadTopicTitle(leadTask.id)).toBe("审查");
    expect(service.topics.leadTopicTitle(leadTask.id,"Review")).toBe("Review");
    expect(() => service.topics.leadTopicTitle(leadTask.id,"  ")).toThrow(/topicTitle/);
    await expect(service.taskPlans.propose(leadSession.id, { summary: "分工", topicTitle: "分支检查：交付风险报告", tasks: [{ title: "检查", project: "不存在" }] })).rejects.toThrow(/只有现任主控/);
    expect(store.listTopics()).toHaveLength(before);
    expect(store.listTaskPlans()).toHaveLength(0);
    const top = store.createTask({ title: "原上级", lead: true, workspaceId: alpha.id, topicId: null });
    service.tasks.setManager(leadTask.id, top.id);
    expect(() => service.topics.leadTopicTitle(leadTask.id, "分支检查：交付风险报告")).toThrow(/根主控/);
    expect(store.listTopics()).toHaveLength(before);
    expect(store.getTask(top.id)?.topicId).toBeNull();
  });

  it("never leaves archived or invalid structural descendants behind when initializing a topic", async () => {
    store.updateTask(leadTask.id, { topicId: null });
    const child = store.createTask({ title: "已归档下属", workspaceId: alpha.id, topicId: null, managerTaskId: leadTask.id });
    store.updateTask(child.id, { archivedAt: new Date().toISOString() });
    const count = store.listTopics().length;
    const repair = () => service.topics.ensureLeadTopic(leadTask.id, "投币按钮：实现与验收");
    expect(repair).toThrow(/管理树/);
    expect(store.listTopics()).toHaveLength(count);
    expect(store.getTask(leadTask.id)?.topicId).toBeNull();
    store.updateTask(child.id, { archivedAt: null, topicId: topic.id });
    expect(repair).toThrow(/管理树/);
    expect(store.listTopics()).toHaveLength(count);
    store.updateTask(child.id, { topicId: null });
    const grandchild = store.createTask({ title: "无效管理链下属", workspaceId: alpha.id, topicId: null, managerTaskId: child.id });
    expect(repair).toThrow(/管理树/);
    expect(store.listTopics()).toHaveLength(count);
    store.updateTask(child.id, { lead: true });
    const newTopic = repair();
    expect(store.getTask(child.id)).toMatchObject({ managerTaskId: leadTask.id, topicId: newTopic.id });
    expect(store.getTask(grandchild.id)).toMatchObject({ managerTaskId: child.id, topicId: newTopic.id });
    expect(store.getTask(worker.taskId!)?.topicId).toBe(topic.id);
  });

  it("replays a topic proposal's receipt even after the person accepts an edited title", async () => {
    const session = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const input = { summary: "人工确认分工", operationKey: "person-confirmed-split", tasks: [{ key: "a", title: "原建议标题" }] };
    const plan = await service.taskPlans.propose(session.id, input);
    const accepted = await service.taskPlans.accept(plan.id, { tasks: [{ key: "a", title: "人修改后的标题" }] });
    const replay = await service.taskPlans.propose(session.id, input);
    expect(replay.id).toBe(accepted.id);
    expect(replay.created).toEqual(accepted.created);
    expect(replay.tasks[0]?.title).toBe("人修改后的标题");
    expect(store.listTasks().filter((t) => t.title === "人修改后的标题")).toHaveLength(1);
  });

  it("keeps the accepted prerequisite evidence when a relay races a dependency's automatic start", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "依赖与传话竞争", tasks: [{ key: "pre", title: "前置", firstMessage: "前置要求" }, { key: "post", title: "后续", dependsOn: ["pre"], firstMessage: "后续完整要求" }] });
    const pre = plan.created!.find((t) => t.key === "pre")!.taskId, post = plan.created!.find((t) => t.key === "post")!.taskId;
    const original = service.runtime.startSession.bind(service.runtime);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(service.runtime, "startSession").mockImplementationOnce(async (input) => { entered(); await gate; return original(input); });
    acceptPrerequisite(pre);
    await ready;
    const relay = service.relays.send(leadSession.id, { taskId: post, text: "补充要求" });
    const delivered = service.relays.deliver(relay.id);
    release();
    const sent = await delivered;
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: post })).toHaveLength(1);
    const result = service.orchestration.results(pre).at(-1)!;
    const first = store.listItems(sent.sessionId!).find((i) => i.type === "user" && i.text.includes("【启动时已验收的前置交付】"));
    expect(first).toMatchObject({ text: expect.stringContaining(result.id) });
    expect(first).toMatchObject({ text: expect.stringContaining("后续完整要求") });
    expect(store.getItem(`i-relay-${relay.id}`)).toMatchObject({ sessionId: sent.sessionId });
  });

  it("does not queue a redundant confirmation when a lead receives its automatic plan result", async () => {
    store.updateSession(leadSession.id, { status: "running" });
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "分工", tasks: [{ title: "执行", firstMessage: "执行" }] });
    expect(plan.state).toBe("accepted");
    expect(plan.created).toHaveLength(1);
    expect(service.sessions.inbox.held(leadSession.id).filter((item) => item.id.startsWith("i-taskplan-"))).toEqual([]);
  });

  it("lists dispatch capabilities and starts each card with its assigned permission instead of the channel default", async () => {
    store.updateSession(leadSession.id, { options: { ...leadSession.options, model: "fake-slow" } });
    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { ownerBased: true, projects: [], defaultMode: "standard" } });
    service.config.updateSettings({ modelPrefs: { "p-plain": { permission: "full-auto" } } });
    const tools = amoToolsFor(service, { sessionId: leadSession.id });
    const catalog = tools.find((tool) => tool.name === "task_plan_models")!;
    const listed = await catalog.run({ profile: "p-plain" });
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(listed.content[0]!.text)).toMatchObject({
      profile: "p-plain",
      executionPermissions: ["read-only", "workspace-write"],
      supportsNetworkAccess: true,
      models: expect.arrayContaining([
        expect.objectContaining({ model: "p-plain/fake-slow", efforts: [] }),
        expect.objectContaining({ model: "p-plain/fake-model", efforts: ["low", "high"] }),
      ]),
    });
    const propose = tools.find((tool) => tool.name === "task_plan_propose")!;
    const result = await propose.run({ summary: "按任务难度分配模型", tasks: [
      { key: "lookup", title: "取证", firstMessage: "读取资料", model: "p-plain/fake-slow", permission: "read-only" },
      { key: "fix", title: "修复", firstMessage: "修复问题", model: "p-plain/fake-model", effort: "high", permission: "workspace-write", networkAccess: true, dependsOn: ["lookup"] },
      { key: "fallback", title: "沿用主控型号", firstMessage: "整理结果" },
    ] });
    expect(result.isError).toBeUndefined();
    const { created, assignments } = JSON.parse(result.content[0]!.text);
    expect(assignments).toEqual([
      { key: "lookup", profileId: "p-plain", model: "fake-slow", permission: "read-only" },
      { key: "fix", profileId: "p-plain", model: "fake-model", effort: "high", permission: "workspace-write", networkAccess: true },
      { key: "fallback", profileId: "p-ds", model: "fake-slow", permission: "read-only" },
    ]);
    const [lookup, fix, fallback] = created.map((row: { taskId: string }) => row.taskId);
    await service.taskPlans.startReady();
    const started = (id: string) => store.listSessions({ taskId: id })[0];
    expect(started(lookup)).toMatchObject({ profileId: "p-plain", options: { model: "fake-slow", permission: "read-only" } });
    expect(() => service.sessions.updateSessionOptions(started(lookup)!.id, { permission: "full-auto" })).toThrow(/由主控派工指定/);
    expect(started(fix)).toBeUndefined();
    expect(started(fallback)).toMatchObject({ profileId: "p-ds", options: { model: "fake-slow" } });
    const mismatched = store.createSession({ ...worker, id: undefined, taskId: fix, profileId: "p-plain", runtimeRef: null,
      options: { model: "fake-model", effort: "high", permission: "full-auto" } });
    acceptPrerequisite(lookup);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: fix }).find((session) => session.id !== mismatched.id)).toMatchObject({
      profileId: "p-plain", options: { model: "fake-model", effort: "high", permission: "workspace-write" },
    });
    expect(store.hasWorkInput(mismatched.id)).toBe(false);
    const nativeTurns = servers.fakes.get("p-plain")!.calls.filter((call) => call.method === "turn/start").map((call) => call.params);
    expect(nativeTurns).toEqual(expect.arrayContaining([
      expect.objectContaining({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } }),
      expect.objectContaining({ approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: true } }),
    ]));
    const extra = await service.tasks.addSession(lookup, { profileId: "p-plain" });
    expect(extra.options.permission).toBe("read-only");
  });

  it.each([["workspace-write", true], ["auto-review", false], ["auto-review", true]] as const)("keeps the held card's reported and effective network access together (%s, %s)", async (permission, networkAccess) => {
    const bot = service.bots.save({ name: "联网检查", purpose: "核验", memory: "", enabled: true, workspaceId: alpha.id, profileId: "p-fast",
      model: "fake-model", effort: "low", permission, assignmentPolicy: { mode: "follow", workspaceIds: [alpha.id] } });
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "检查", tasks: [{ key: "audit", title: "检查", firstMessage: "执行检查", holderBotId: bot.id, holderReason: "检查联网", permission: "workspace-write", ...(networkAccess ? { networkAccess } : {}) }] });
    const taskId = plan.created![0]!.taskId;
    const session = store.listSessions({ taskId })[0]!;
    const turns = () => servers.fakes.get("p-fast")!.calls.filter(x => x.method === "turn/start");
    await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
    expect(service.tasks.networkAccess(taskId)).toEqual({ enabled: networkAccess, eligible: true });
    expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess }, approvalPolicy: "on-request", approvalsReviewer: "user" });
    expect(service.tasks.setNetworkAccess(taskId, false)).toEqual({ enabled: false, eligible: true });
    const n = turns().length;
    await service.sessions.sendMessage(session.id, "继续检查", [], [], { fromPerson: true });
    await vi.waitFor(() => expect(turns()).toHaveLength(n + 1));
    expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false },
      approvalPolicy: "on-request", approvalsReviewer: "user" });
  });

  it.each([{}, { lead: true }])("rejects networking on a card without a Codex write grant (%j)", async (task) => {
    const before = store.listTasks();
    await expect(service.taskPlans.propose(leadSession.id, { summary: "联网", tasks: [{ ...task, title: "联网", networkAccess: true }] })).rejects.toThrow(/工作区可写执行卡可以授权联网/);
    expect(store.listTasks()).toEqual(before);
    expect(store.listTaskPlans()).toHaveLength(0);
  });

  it("rejects a whole dispatch before creating cards when the assigned channel cannot match its grant", async () => {
    const choices = service.config.choices.bind(service.config);
    vi.spyOn(service.config, "choices").mockImplementation(async (profileId, refresh) => {
      const catalog = await choices(profileId, refresh);
      return profileId === "p-plain" ? { ...catalog, permissions: catalog.permissions.filter(({ id }) => id !== "workspace-write") } : catalog;
    });
    const before = store.listTasks();
    await expect(service.taskPlans.propose(leadSession.id, { summary: "不支持的权限", tasks: [
      { title: "先取证", permission: "read-only" },
      { title: "然后修复", model: "Plain", permission: "workspace-write" },
    ] })).rejects.toThrow(/Plain.*不支持.*工作区可写/);
    expect(store.listTasks()).toEqual(before);
    expect(store.listTaskPlans()).toHaveLength(0);
  });

  it("keeps an unqualified model on the lead's channel and honors an explicit execution channel", async () => {
    const choices = service.config.choices.bind(service.config);
    vi.spyOn(service.config, "choices").mockImplementation(async (profileId, refresh) => {
      const available = await choices(profileId, refresh);
      if (profileId !== "p-plain") return available;
      return { ...available, models: [...available.models, { id: "foreign-model", label: "Foreign Model", efforts: ["low"] }] };
    });
    await expect(service.taskPlans.propose(leadSession.id, { summary: "型号必须属于当前渠道", tasks: [
      { title: "尝试别的渠道的型号", model: "foreign-model" },
    ] })).rejects.toThrow(/「DS」没有可用型号 foreign-model/);
    expect(store.listTaskPlans()).toHaveLength(0);

    const plan = await service.taskPlans.propose(leadSession.id, { summary: "分析沿用当前渠道，执行使用指定渠道", tasks: [
      { key: "analyze", title: "分析", firstMessage: "看一下", model: "fake-slow" },
      { key: "implement", title: "执行", firstMessage: "修复", model: "p-plain/foreign-model", effort: "low" },
    ] });
    expect(plan.tasks.map(({ profileId, options }) => [profileId, options])).toEqual([
      ["p-ds", { model: "fake-slow", permission: "read-only" }],
      ["p-plain", { model: "foreign-model", effort: "low", permission: "read-only" }],
    ]);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: plan.created![1]!.taskId })[0]).toMatchObject({
      profileId: "p-plain", options: { model: "foreign-model", effort: "low" },
    });
  });

  it("reports an unavailable explicitly requested channel without creating execution cards", async () => {
    const profile = service.profiles.find(({ id }) => id === "p-plain")!;
    const original = profile.unavailable;
    try {
      profile.unavailable = "夹具未登录";
      const catalog = amoToolsFor(service, { sessionId: leadSession.id }).find(({ name }) => name === "task_plan_models")!;
      expect(await catalog.run({ profile: "Plain" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("夹具未登录") }] });
      await expect(service.taskPlans.propose(leadSession.id, { summary: "指定未登录渠道", tasks: [
        { title: "执行", model: "Plain" },
      ] })).rejects.toThrow(/Plain.*当前不可用.*夹具未登录/);
      expect(store.listTaskPlans()).toHaveLength(0);
    } finally {
      profile.unavailable = original;
    }
  });

  it("binds a member to the approved project and version in the same transaction as the task", () => {
    // Legacy roots need no live appointment or canvas operation to trigger the membership transaction.
    const orderRoot = store.createTask({ title: "工单主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const input = { workspaceId: alpha.id, topicId: topic.id, managerTaskId: orderRoot.id, title: "工单下级" };
    const add = (version: string, link?: (task: Task) => void) => service.tasks.createTaskRecord(input, link, version);
    const members = () => store.db.prepare("SELECT task_id, plan_hash FROM plane_bot_managed_members WHERE job_id = 'order'").all();
    expect(() => add("v1")).toThrow("已批准");
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id)
      VALUES ('order', 'request', 'fixture', 'viewer', 'item', 'bot', ?, '', '{}', ?)`).run(alpha.id, orderRoot.id);
    expect(service.tasks.deliveryMode(orderRoot)).toBeUndefined();
    const approved = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_approvals
      (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('order', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)`).run(alpha.id, alpha.path, approved);
    store.db.prepare("UPDATE plane_bot_jobs SET approved_plan_hash='v1', approved_at=? WHERE id='order'").run(approved);
    expect(() => add("old")).toThrow("已批准");
    expect(() => service.tasks.createTaskRecord({ ...input, workspaceId: beta.id }, undefined, "v1")).toThrow("已批准");
    const before = store.listTasks().length;
    expect(() => add("v1", () => { throw new Error("link failed"); })).toThrow("link failed");
    expect(store.listTasks()).toHaveLength(before);
    expect(members()).toEqual([]);
    const child = add("v1");
    expect(members()).toEqual([{ task_id: child.id, plan_hash: "v1" }]);
    store.db.prepare("UPDATE plane_bot_jobs SET approved_at=NULL WHERE id='order'").run();
    expect(() => add("v1")).toThrow("已批准");
    expect(members()).toHaveLength(1);
  });

  function registerFixtureOrder(base: string, item = {}) {
    const at = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
      VALUES ('fixture-job', 'fixture-request', 'fixture', 'fixture', 'fixture', 'fixture', ?, '', ?, ?, 'v1', ?, 1)`).run(alpha.id, JSON.stringify(item), leadTask.id, at);
    store.db.prepare(`INSERT INTO plane_bot_approvals
      (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('fixture-job', 'v1', 'approve', '{}', ?, ?, ?, '{}', ?)`).run(base, alpha.id, alpha.path, at);
    registerPlaneSharedUnity(store, leadTask.id);
  }

  it.each(["editmode", "playmode"] as const)("keeps one shared runner per approval across batches and completed archives (%s)", async mode => {
    const git = (...args: string[]) => execFileSync("git", ["-C", alpha.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    writeFileSync(join(alpha.path, "fixture.txt"), "base");
    git("add", "fixture.txt");
    git("commit", "-qm", "fixture");
    registerFixtureOrder(git("rev-parse", "HEAD"), { leadSelectsRunner: true });
    const card = { model: "GPT Sol", requiredPaths: ["fixture.txt"] };
    const review = { ...card, title: "独立复核", key: "review", permission: "read-only", completionCriteria: "[静态复核] 确认资源" };
    const runReview = { ...review, completionCriteria: "[共享实测] 使用现有入口" };
    const run = (key: string, selected: "editmode" | "playmode") => ({ ...card, title: key, key, permission: "workspace-write", ownedPaths: [key + ".cs"],
      completionCriteria: "核对资源\n[共享实测] 加载面板\n[共享实测] 点击按钮", unityScope: { mode: selected, visualSteps: [3], reason: "按本单入口验证" } });
    const propose = (operationKey: string, ...tasks: unknown[]) => service.taskPlans.propose(leadSession.id, { summary: "共享验证", operationKey, tasks }, { deferStart: true });
    const mixed = "不能混用 EditMode 和 PlayMode", duplicate = "一张执行卡提供独立 EditMode";
    await expect(propose("mixed", run("A", "playmode"), run("B", "editmode"))).rejects.toThrow(mixed);
    await expect(propose("duplicate", run("A", "editmode"), run("B", "editmode"))).rejects.toThrow(duplicate);
    await expect(propose("review", runReview, run("B", "editmode"))).rejects.toThrow(mixed);
    await expect(propose("wrong-step", { ...run("A", mode), unityScope: { mode, visualSteps: [1], reason: "核对" } })).rejects.toThrow("行号");
    expect(store.listTaskPlans()).toHaveLength(0);
    const first = run("A", mode);
    const plan = await propose("first", first, review);
    const owner = plan.created![0]!.taskId;
    expect(taskOwnership(store, owner)?.unityScope).toEqual(first.unityScope);
    expect(store.getTask(owner)?.requiredChecks).toEqual([
      { id: owner + "/1", criterion: "核对资源" },
      { id: owner + "/2", criterion: "[共享实测] 加载面板", runtime: true },
      { id: owner + "/3", criterion: "[共享实测] 点击按钮", runtime: true },
    ]);
    expect((await propose("first", first, review)).created).toEqual(plan.created);
    store.updateTask(owner, { column: "done", archivedAt: new Date().toISOString(), completionArchived: true });
    await expect(propose("other", run("C", mode === "editmode" ? "playmode" : "editmode"))).rejects.toThrow(mixed);
    if (mode === "editmode") {
      await expect(propose("second", run("B", mode))).rejects.toThrow(duplicate);
      await expect(propose("runtime-review", runReview)).rejects.toThrow(mixed);
      expect((await propose("static-review", review)).created).toHaveLength(1);
    } else {
      expect((await propose("second", run("B", mode), run("C", mode), runReview)).created).toHaveLength(3);
    }
    expect(store.listTaskPlans()).toHaveLength(2);
  }, 20000);

  it("rejects a changed checklist before rebinding the original visual step numbers", async () => {
    const session = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const plan = await service.taskPlans.propose(session.id, { summary: "待确认分工", tasks: [{ key: "run", title: "检查" }] });
    const rows = ["[共享实测] 开窗", "[共享实测] 关闭"];
    store.putTaskPlan({ ...plan, tasks: [{ ...plan.tasks[0]!, completionCriteria: rows.join("\n"), unityScope: { mode: "editmode", reason: "使用离线入口", visualSteps: [2] } }] });
    await expect(service.taskPlans.accept(plan.id, { tasks: [{ key: "run", completionCriteria: rows.reverse().join("\n") }] })).rejects.toThrow("核对 visualSteps");
    expect(store.getTaskPlan(plan.id)?.state).toBe("open");
  });

  it.each(["manifest", "gitignore", "nested"])("assigns a shared Unity fixture meta only to the exact writable owner (%s)", async source => {
    const repo = source === "nested" ? root : alpha.path;
    const prefix = source === "nested" ? "alpha/" : "";
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", windowsHide: true }).trim();
    const dir = "Game/Assets/Feature/Tests", meta = dir + ".meta";
    git("init", "-q");
    for (const folder of ["Game/Assets/Feature", "Game/Packages", "Game/ProjectSettings", ".amo"]) mkdirSync(join(alpha.path, folder), { recursive: true });
    writeFileSync(join(alpha.path, "Game/Packages/manifest.json"), "{}");
    writeFileSync(join(alpha.path, "Game/ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
    writeFileSync(join(alpha.path, "Game/Assets/Feature/View.cs"), "class View {}");
    writeFileSync(join(repo, ".gitignore"), prefix + dir + "/\n" + prefix + meta + "\n");
    const other = source === "manifest" ? ["Game/Tools/Assets/Tests"] : [];
    if (source === "manifest") writeFileSync(join(repo, ".amo/acceptance.json"), JSON.stringify({ fixturePaths: [dir, ...other] }));
    git("add", ".gitignore", prefix + "Game", ...(source === "manifest" ? [".amo/acceptance.json"] : []));
    git("commit", "-qm", "fixture");
    const base = git("rev-parse", "HEAD");
    expect(await unityFixturePlan(alpha.path, base, base)).toMatchObject({ fixturePaths: [prefix + dir, ...other], ownedPaths: [dir, meta, ...other] });
    registerFixtureOrder(base);
    const write = { model: "GPT Sol", permission: "workspace-write", requiredPaths: ["Game/Assets/Feature"] };
    if (source === "manifest") {
      const split = ["甲", "乙"].map(ch => "[共享实测]".padEnd(900, ch) + "确认").join("\n");
      await expect(service.taskPlans.propose(leadSession.id, { summary: "检查实测分片", tasks: [
        { ...write, key: "repair", title: "修复面板", ownedPaths: [dir], completionCriteria: split },
      ] }, { deferStart: true })).rejects.toThrow("不能重复");
    }
    const extra = source === "manifest" ? [...other, ...Array.from({ length: 97 }, (_, i) => "Game/Assets/Feature/More" + i + ".cs")] : [];
    const ownedPaths = [dir, "Game/Assets/Feature/View.cs", ...extra];
    const input = { summary: "单卡与配套文件", operationKey: "fixture-ownership", tasks: [
      { ...write, key: "owner", title: "隔离验证", ownedPaths, completionCriteria: "静态检查\n点击开窗" },
      { ...write, key: "child", title: "子目录", ownedPaths: [dir + "/A"], dependsOn: ["owner"] },
      { ...write, key: "inspect", title: "只读", permission: "read-only" },
    ] };
    const plan = await service.taskPlans.propose(leadSession.id, input, { deferStart: source === "manifest" });
    const paths = plan.created!.map(card => taskOwnership(store, card.taskId)?.ownedPaths);
    expect(paths).toEqual([[dir, meta, "Game/Assets/Feature/View.cs", ...extra].sort(), [dir + "/A"], undefined]);
    if (source === "manifest") await expect(service.taskPlans.propose(leadSession.id, { summary: "超限", tasks: [
      { ...write, key: "too-many", title: "超限", ownedPaths: [...ownedPaths, "Extra.cs"] },
    ] })).rejects.toThrow("100");
    expect((await service.taskPlans.propose(leadSession.id, input, { deferStart: true })).id).toBe(plan.id);
    expect(store.listTaskPlans()).toHaveLength(1);
    if (source !== "manifest") {
      const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0]!;
      expect(session?.cwd).toBeTruthy();
      expect(store.findItems(session.id, "user")[0]).toMatchObject({ text: expect.stringContaining("1. 静态检查\n2. 点击开窗") });
      expect(store.findItems(session.id, "user")[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify({ commit: base, files: ["Game/Assets/Feature/View.cs"] })) });
      await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
      const stage = amoToolsFor(service, { sessionId: session.id }).find(t => t.name === "task_git")!;
      mkdirSync(join(session.cwd!, dir), { recursive: true });
      writeFileSync(join(session.cwd!, meta), "fileFormatVersion: 2\nguid: 2b7a31a7778345249b45988b8053f488\nfolderAsset: yes\n");
      for (const path of [meta + "/other", dir + "2.meta", "Game/Assets/Feature/View.cs.meta"]) {
        expect((await stage.run({ action: "stage", paths: [path], force: true })).content[0]!.text).toContain("文件超出本卡派工范围");
      }
      const result = await stage.run({ action: "stage", paths: [meta], force: true });
      expect(result.isError, result.content[0]!.text).not.toBe(true);
      expect(JSON.parse(result.content[0]!.text).staged).toEqual([meta]);
      expect(git("-C", session.cwd!, "diff", "--cached", "--name-only")).toBe(prefix + meta);
      expect(git("diff", "--cached", "--name-only")).toBe("");
      const repeat = await stage.run({ action: "stage", paths: [meta], force: true });
      expect(JSON.parse(repeat.content[0]!.text).staged).toEqual([meta]);
      expect((await stage.run({ action: "commit", paths: [meta], message: "forbidden" })).isError).toBe(true);
    }
  }, 20000);

  it("uses the configured runtime and effort for shared Unity and reports an actually unavailable channel", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", alpha.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    writeFileSync(join(alpha.path, "fixture.txt"), "base");
    git("add", "fixture.txt");
    git("commit", "-qm", "fixture");
    const base = git("rev-parse", "HEAD"), approvedAt = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at)
      VALUES ('route-job', 'route-request', 'fixture', 'fixture', 'fixture', 'fixture', ?, '', '{}', ?, 'route-plan', ?)`)
      .run(alpha.id, leadTask.id, approvedAt);
    store.db.prepare(`INSERT INTO plane_bot_approvals
      (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('route-job', 'route-plan', 'approve-route', '{}', ?, ?, ?, '{}', ?)`)
      .run(base, alpha.id, alpha.path, approvedAt);
    registerPlaneSharedUnity(store, leadTask.id);
    writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "full" } } });
    const nonCodex = service.profiles.find((p) => p.id === "p-plain")!;
    const runtime = nonCodex.runtime;
    const unavailable = nonCodex.unavailable;
    const choices = service.config.choices.bind(service.config);
    vi.spyOn(service.config, "choices").mockImplementation((profileId, refresh) => profileId === nonCodex.id
      ? Promise.resolve({ profileId, models: [{ id: "fake-model", label: "Flash", efforts: ["low"] }], permissions: [{ id: "read-only", label: "只读", description: "" }], defaultPermission: "read-only", source: "cli" })
      : choices(profileId, refresh));
    const setGroup = (profileId: string) => service.config.updateSettings({ routingConfig: {
      behaviors: [{ id: "code-id", key: "code", name: "常规开发", description: "处理明确的小改动" }],
      groups: [{ id: "saving", name: "省额度", lanes: [
        { id: "daily", profileId, model: "fake-model", effort: "low", behaviorIds: ["code-id"] },
        { id: "fallback", profileId: "p-ds", model: "fake-model", effort: "high", isFallback: true, behaviorIds: [] },
      ] }],
      defaultGroupId: "saving",
    } });
    const input = { summary: "处理明确的小改动", tasks: [{
      key: "daily", title: "修一次简单校验", route: "code", execution: { kind: "worktree", baseCommit: base, sparsePaths: ["fixture.txt"] },
    }] };
    nonCodex.runtime = "deepseek";
    try {
      setGroup("p-plain");
      nonCodex.unavailable = "夹具未登录";
      expect(roleCard(service, leadSession.id)).toMatch(/route: "code".*Plain.*当前不可用/);
      await expect(service.taskPlans.propose(leadSession.id, input)).rejects.toThrow(/省额度.*code.*Plain.*当前不可用/);
      expect(store.listTaskPlans()).toHaveLength(0);
      nonCodex.unavailable = undefined;
      const plan = await service.taskPlans.propose(leadSession.id, { ...input, tasks: [{ ...input.tasks[0], effort: "high" }] }, { deferStart: true });
      expect(plan.tasks).toMatchObject([{ profileId: "p-plain", options: { model: "fake-model", effort: "low" } }]);
      const workerCard = roleCardFor(service, { taskId: plan.created![0]!.taskId, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "deepseek", title: "修一次简单校验" });
      expect(workerCard).toContain('amo_guide({section:"unity-test"})');
      expect(workerCard).toContain("不另建工程或直接启动 Unity");
      expect(workerCard).not.toMatch(/AMO_UNITY_RUN_ID|独立 Windows 用户/);
      const workerId = plan.created![0]!.taskId;
      expect(service.taskPlans.worktrees.hasSparse(workerId)).toBe(true);
      expect(workerGuidance(store, { taskId: workerId }, workerCard)).toEqual({ text: "" });
      expect(workerGuidance(store, { taskId: workerId }, "自定义角色")?.text).toContain('amo_guide({section:"unity-test"})');
      const peer = { taskId: workerId, startedBy: "owner" };
      expect(workerGuidance(store, peer, "同卡只读助手")).toBeUndefined();
      expect(roleCardFor(service, { ...peer, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "codex" })).not.toContain("unity-test");
      expect(workerGuidance(store, { taskId: leadTask.id })).toBeUndefined();
      expect(workerGuidance(store, worker)).toBeUndefined();
    } finally {
      nonCodex.runtime = runtime;
      nonCodex.unavailable = unavailable;
    }
  });

  it("enforces the active routing group on auto-dispatch, applies runtime switches to new cards, and keeps created cards manually switchable", async () => {
    const choices = service.config.choices.bind(service.config);
    vi.spyOn(service.config, "choices").mockImplementation((profileId, refresh) => profileId === "p-plain"
      ? Promise.resolve({ profileId, models: [{ id: "haiku", label: "Haiku", efforts: ["low", "medium"], defaultEffort: "medium" }], permissions: [{ id: "read-only", label: "只读", description: "" }], defaultPermission: "read-only", source: "cli" })
      : profileId === "p-gpt"
        ? Promise.resolve({ profileId, models: [{ id: "gpt-sol", label: "GPT Sol", efforts: ["medium", "high"], defaultEffort: "high" }], permissions: [{ id: "read-only", label: "只读", description: "" }], defaultPermission: "read-only", source: "cli" })
        : choices(profileId, refresh));
    service.config.updateSettings({ routingConfig: {
      behaviors: [
        { id: "beh-quick", key: "quick", name: "快速取证", description: "目录与依赖核对" },
        { id: "beh-code", key: "code", name: "常规开发", description: "功能实现" },
      ],
      groups: [
        { id: "grp-a", name: "六类公共行为分工", lanes: [
          { id: "lane-quick", profileId: "p-plain", model: "haiku", effort: "medium", behaviorIds: ["beh-quick"] },
          { id: "lane-fb", profileId: "p-gpt", model: "gpt-sol", effort: "high", isFallback: true, behaviorIds: [] },
        ] },
        { id: "grp-b", name: "纯开发组", lanes: [
          { id: "lane-code", profileId: "p-gpt", model: "gpt-sol", effort: "medium", isFallback: true, behaviorIds: ["beh-code"] },
        ] },
      ],
      defaultGroupId: "grp-a",
    } });

    // Reject manual model override without route, with route, missing route, or unknown route; no card is created.
    await expect(service.taskPlans.propose(leadSession.id, {
      summary: "手填模型绕过派工组", tasks: [{ title: "Prefab 核对", model: "p-ds/fake-model" }],
    })).rejects.toThrow(/六类公共行为分工.*不要指定 model.*"quick".*"fallback"/);
    await expect(service.taskPlans.propose(leadSession.id, {
      summary: "同时填 route 与 model", tasks: [{ title: "Prefab 核对", route: "quick", model: "p-ds/fake-model" }],
    })).rejects.toThrow(/六类公共行为分工.*不要指定 model/);
    await expect(service.taskPlans.propose(leadSession.id, {
      summary: "漏填 route", tasks: [{ title: "Prefab 核对" }],
    })).rejects.toThrow(/六类公共行为分工.*须指定 route.*"quick".*"fallback"/);
    await expect(service.taskPlans.propose(leadSession.id, {
      summary: "填错 route", tasks: [{ title: "Prefab 核对", route: "code" }],
    })).rejects.toThrow(/六类公共行为分工.*不包含路线「code」.*"quick".*"fallback"/);
    expect(store.listTaskPlans()).toHaveLength(0);

    // Valid route and explicit fallback follow the active routing group.
    const planA = await service.taskPlans.propose(leadSession.id, {
      summary: "按派工组派发",
      tasks: [
        { key: "check", title: "Prefab 核对", route: "quick", firstMessage: "核对依赖" },
        { key: "other", title: "兜底任务", route: "fallback", firstMessage: "兜底处理" },
      ],
    }, { deferStart: true });
    expect(planA.tasks).toMatchObject([
      { key: "check", profileId: "p-plain", options: { model: "haiku", effort: "medium" } },
      { key: "other", profileId: "p-gpt", options: { model: "gpt-sol", effort: "high" } },
    ]);

    // Switching the lead's routing group at runtime applies to subsequent dispatches without altering existing cards.
    service.tasks.updateTask(leadTask.id, { routingGroupId: "grp-b" });
    turn(leadSession.id, "lead-after-switch-turn");
    await expect(service.taskPlans.propose(leadSession.id, {
      summary: "沿用旧组路线", tasks: [{ title: "旧路线", route: "quick" }],
    })).rejects.toThrow(/纯开发组.*不包含路线「quick」.*"code".*"fallback"/);
    const planB = await service.taskPlans.propose(leadSession.id, {
      summary: "按新组派发", tasks: [{ key: "dev", title: "实现", route: "code", firstMessage: "开始开发" }],
    }, { deferStart: true });
    expect(planB.tasks).toMatchObject([{ key: "dev", profileId: "p-gpt", options: { model: "gpt-sol", effort: "medium" } }]);
    expect(store.getTaskPlan(planA.id)?.tasks[0]).toMatchObject({ profileId: "p-plain", options: { model: "haiku", effort: "medium" } });

    // Once an execution card is created, the user can still manually switch its session to another channel/model.
    const createdCardId = planA.created![0]!.taskId;
    const cardSession = store.createSession({ taskId: createdCardId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-plain", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-check", options: { model: "haiku", effort: "medium" } });
    const switched = await service.sessions.switchProfile(cardSession.id, { profileId: "p-ds", model: "ds-model" });
    expect(switched).toMatchObject({ profileId: "p-ds", options: { model: "ds-model" } });
  });

  it("records the dispatch route on routed execution cards and their deliveries, never on a Bot lead (Bot 持卡, 2026-12-11)", async () => {
    service.config.updateSettings({ routingConfig: {
      behaviors: [{ id: "beh-code", key: "code", name: "常规开发", description: "功能实现" }],
      groups: [{ id: "grp", name: "路线记录", lanes: [
        { id: "lane-code", profileId: "p-ds", model: null, behaviorIds: ["beh-code"] },
        { id: "lane-fb", profileId: "p-gpt", model: null, isFallback: true, behaviorIds: [] },
      ] }],
      defaultGroupId: "grp",
    } });
    const bot = service.bots.save({ name: "资源机器人", purpose: "协调和验收资源", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "按路线派工", tasks: [
      { key: "dev", title: "实现", route: "code", firstMessage: "开始开发" },
      { key: "other", title: "兜底", route: "fallback", firstMessage: "兜底处理" },
      { key: "art", title: "资源负责人", leadBotId: bot.id, route: "code", firstMessage: "组织资源制作" },
    ] }, { deferStart: true });
    expect(plan.tasks.map((t) => t.routeKey)).toEqual(["beh-code", "fallback", undefined]);
    const [dev, other, art] = plan.created!.map(({ taskId }) => taskId) as [string, string, string];
    expect(store.getKv(`task.assignment:${dev}`)?.value).toBe("开始开发");
    expect(store.getKv(`task.dispatch-route:${dev}`)?.value).toBe("beh-code");
    expect(store.getKv(`task.dispatch-route:${other}`)?.value).toBe("fallback");
    expect(store.getKv(`task.dispatch-route:${art}`)).toBeUndefined();
    const owner = store.createSession({ taskId: dev, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-dev" });
    const result = service.orchestration.submit(owner.id, "实现完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result).toMatchObject({ routeKey: "beh-code", profileId: "p-ds", model: "ds-model" });
  });

  it("drops a proposal's route when the person picks another channel, and keeps it otherwise (Bot 持卡, 2026-12-11)", async () => {
    const at = new Date().toISOString();
    const plan = { id: "plan-routed", topicId: topic.id, fromSessionId: leadSession.id, fromTaskId: leadTask.id, summary: "按路线派工", state: "open" as const, createdAt: at, decidedAt: null, tasks: [
      { key: "keep", title: "沿用渠道", workspaceId: alpha.id, profileId: "p-ds", routeKey: "beh-code", dependsOn: [] },
      { key: "switch", title: "换渠道", workspaceId: alpha.id, profileId: "p-ds", routeKey: "beh-code", dependsOn: [] },
    ] };
    store.putTaskPlan(plan);
    const accepted = await service.taskPlans.accept(plan.id, { run: false, tasks: plan.tasks.map((t) => (t.key === "switch" ? { ...t, profileId: "p-gpt" } : t)) });
    expect(accepted.tasks.map((t) => [t.key, t.routeKey])).toEqual([["keep", "beh-code"], ["switch", undefined]]);
    const id = (key: string) => accepted.created!.find((c) => c.key === key)!.taskId;
    expect(store.getKv(`task.dispatch-route:${id("keep")}`)?.value).toBe("beh-code");
    expect(store.getKv(`task.dispatch-route:${id("switch")}`)).toBeUndefined();
  });

  it("projects the same safe queued model on the first card, after a reload and on later board events", async () => {
    const plan = await service.taskPlans.propose(configuredLead().id, { summary: "按依赖派工", tasks: [
      { key: "first", title: "前置检查" },
      { key: "later", title: "等待前置", effort: "low", fast: false, permission: "workspace-write", dependsOn: ["first"] },
    ] });
    const id = plan.created![1]!.taskId;
    const models = () => events.flatMap(e => e.type === "task.upserted" && e.task.id === id ? [e.task.plannedModel] : []);
    const snapshot = () => service.snapshot().tasks.find(t => t.id === id)?.plannedModel;
    const expected = { profileId: "p-fast", options: { model: "fake-model", effort: "low", fast: false } };
    expect(store.listSessions({ taskId: id })).toHaveLength(0);
    expect(models()[0]).toEqual(expected);
    expect(snapshot()).toEqual(expected);
    expect(service.taskPlans.retargetPending(id, "p-ds", { permission: "read-only" })).toBe(true);
    service.tasks.updateTask(id, { title: "改派后" });
    expect(models().at(-1)).toEqual({ profileId: "p-ds", options: {} });
    expect(snapshot()).toEqual(models().at(-1));
    expect(service.taskPlans.projectPendingModel({ ...store.getTask(id)!, managerTaskId: null }).plannedModel).toBeUndefined();
  });

  it("keeps a dependent card waiting for its prerequisites and reports if its assigned channel is gone at start", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "先分析再执行", tasks: [
      { key: "analysis", title: "分析", firstMessage: "读取资料" },
      { key: "implementation", title: "执行", firstMessage: "修改", model: "Plain", dependsOn: ["analysis"] },
    ] });
    const [analysis, implementation] = plan.created!.map(({ taskId }) => taskId) as [string, string];
    await service.taskPlans.startReady();
    const profile = service.profiles.find(({ id }) => id === "p-plain")!;
    const original = profile.unavailable;
    try {
      profile.unavailable = "等待时已退出登录";
      await service.taskPlans.startReady();
      expect(service.collab.taskNotes(implementation)).toHaveLength(0);
      acceptPrerequisite(analysis);
      await service.taskPlans.startReady();
      expect(store.listSessions({ taskId: implementation })).toHaveLength(0);
      expect(service.collab.taskNotes(implementation).some((note) => note.text.includes("等待时已退出登录"))).toBe(true);
    } finally {
      profile.unavailable = original;
    }
  });

  it("replays an existing dispatch when an omitted model would inherit a different model now", async () => {
    const args = { summary: "使用未显式选择的型号", operationKey: "stable-model-retry", tasks: [{ title: "执行" }] };
    const previous = await service.taskPlans.propose(leadSession.id, args);
    expect(previous.tasks[0]?.options).toEqual({ permission: "read-only" });
    store.updateSession(leadSession.id, { options: { ...leadSession.options, model: "fake-slow" } });
    expect(await service.taskPlans.propose(leadSession.id, args)).toEqual(previous);
    expect(store.listTaskPlans()).toHaveLength(1);
  });

  it("pins compatible settings on inherited execution cards and keeps implicit choices out of the replay key", async () => {
    const lead = configuredLead();
    const propose = amoToolsFor(service, { sessionId: lead.id }).find((tool) => tool.name === "task_plan_propose")!;
    const input = { summary: "核对配置", operationKey: "inherited-speed", tasks: [
      { key: "same", title: "同型号", permission: "workspace-write" },
      { key: "override", title: "显式覆盖", effort: "low", fast: false },
      { key: "different", title: "切换型号", model: "p-fast/fake-slow" },
      { key: "channel", title: "切换渠道", model: "p-ds" },
    ] };
    const result = await propose.run(input);
    expect(result.isError).toBeUndefined();
    const { assignments, created } = JSON.parse(result.content[0]!.text);
    expect(assignments).toEqual([
      { key: "same", profileId: "p-fast", model: "fake-model", effort: "high", fast: true, permission: "full-auto" },
      { key: "override", profileId: "p-fast", model: "fake-model", effort: "low", fast: false, permission: "read-only" },
      { key: "different", profileId: "p-fast", model: "fake-slow", permission: "read-only" },
      { key: "channel", profileId: "p-ds", permission: "read-only" },
    ]);
    await service.taskPlans.startReady();
    const started = (index: number) => store.listSessions({ taskId: created[index].taskId })[0]!;
    expect(started(0).options).toMatchObject({ model: "fake-model", effort: "high", fast: true, permission: "full-auto" });
    expect(started(1).options).toMatchObject({ model: "fake-model", effort: "low", fast: false, permission: "read-only" });
    const turns = servers.fakes.get("p-fast")!.calls.filter((call) => call.method === "turn/start").map((call) => call.params);
    expect(turns).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: started(0).runtimeRef, effort: "high", serviceTier: "priority" }),
      expect.objectContaining({ threadId: started(1).runtimeRef, effort: "low", serviceTier: "default" }),
    ]));
    store.updateSession(lead.id, { options: { ...lead.options, effort: "low", fast: false } });
    expect(await propose.run(input)).toEqual(result);
    await expect(service.taskPlans.propose(lead.id, { ...input, tasks: input.tasks.map((t) => t.key === "override" ? { ...t, fast: true } : t) })).rejects.toThrow(/operationKey/);
    expect(store.listTaskPlans()).toHaveLength(1);
  });

  it("looks up the inherited model once and keeps Fast off when its catalog is unavailable", async () => {
    const lead = configuredLead();
    store.updateSession(lead.id, { options: { ...lead.options, fast: false } });
    service.config.updateSettings({ modelPrefs: { "p-fast": { fast: true } } });
    const lookup = vi.spyOn(service.sessions, "modelOption").mockResolvedValue(undefined);
    const plan = await service.taskPlans.propose(lead.id, { summary: "继承关闭状态", tasks: [{ title: "第一步" }, { title: "第二步" }] });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(plan.tasks.map(t => t.options?.fast)).toEqual([false, false]);
  });

  it("honors explicit Fast on supported models and never carries stale settings to an unsupported one", async () => {
    const lead = configuredLead();
    store.updateSession(lead.id, { options: { ...lead.options, model: "fake-slow" } });
    await expect(service.taskPlans.propose(lead.id, { summary: "检查", tasks: [{ title: "错误类型", fast: "false" }] })).rejects.toThrow(/布尔值/);
    await expect(service.taskPlans.propose(lead.id, { summary: "检查", tasks: [{ title: "无加速", fast: true }] })).rejects.toThrow(/Fast/);
    const plan = await service.taskPlans.propose(lead.id, { summary: "按能力派工", tasks: [
      { title: "原型号" }, { title: "新型号", model: "p-fast/fake-model", fast: true },
    ] });
    expect(plan.tasks.map(t => t.options)).toEqual([
      { model: "fake-slow", permission: "read-only" },
      { model: "fake-model", fast: true, permission: "read-only" },
    ]);
  });

  it.each([false, undefined])("does not reuse an empty Fast session when the pending card requests %s", async (fast) => {
    const lead = configuredLead();
    store.updateSession(lead.id, { options: { ...lead.options, fast } });
    if (fast === false) service.config.updateSettings({ modelPrefs: { "p-fast": { fast: true } } });
    const plan = await service.taskPlans.propose(lead.id, { summary: "等候调度", tasks: [
      { key: "first", title: "先检查" }, { key: "second", title: "再检查", dependsOn: ["first"] },
    ] });
    const [first, second] = plan.created!.map(c => c.taskId);
    const stale = store.createSession({ ...worker, id: undefined, taskId: second!, profileId: "p-fast", runtimeRef: null,
      options: { model: "fake-model", effort: "high", fast: true, permission: "read-only" } });
    const owner = store.listSessions({ taskId: first! })[0]!;
    const result = service.orchestration.submit(owner.id, "检查完成", "已核对", { acceptanceChecks: [{ criterion: "检查", status: "verified", detail: "通过" }] });
    service.orchestration.review(lead.id, result.id, true, "通过");
    await service.taskPlans.startReady();
    expect(store.hasWorkInput(stale.id)).toBe(false);
    const started = store.listSessions({ taskId: second! }).find(s => store.hasWorkInput(s.id));
    expect(started).toBeDefined();
    expect(started!.options.fast).toBe(fast);
  });

  it("uses the holder's own model settings without accepting a manual Fast override", async () => {
    const lead = configuredLead();
    const bot = service.bots.save({ name: "检查员", purpose: "核对结果", memory: "", workspaceId: alpha.id, profileId: "p-fast",
      model: "fake-model", effort: "low", fast: false, enabled: true });
    const input = { title: "核对", holderBotId: bot.id, holderReason: "熟悉验收标准" };
    await expect(service.taskPlans.propose(lead.id, { summary: "检查", tasks: [{ ...input, fast: true }] })).rejects.toThrow(/省略 fast/);
    const plan = await service.taskPlans.propose(lead.id, { summary: "检查", tasks: [input] });
    expect(plan.tasks[0]?.options).toMatchObject({ model: "fake-model", effort: "low", fast: false });
    expect(store.listSessions({ taskId: plan.created![0]!.taskId })[0]?.options.fast).toBe(false);
  });

  it("keeps routing group Fast and effort authoritative, including an explicit standard tier", async () => {
    const lead = configuredLead();
    service.config.updateSettings({ routingConfig: {
      behaviors: [{ id: "beh-code", key: "code", name: "常规开发", description: "开发" }],
      groups: [{ id: "grp", name: "按组派工", lanes: [
        { id: "dev", profileId: "p-fast", model: "fake-model", effort: "low", fast: false, behaviorIds: ["beh-code"], isFallback: true },
      ] }], defaultGroupId: "grp",
    } });
    const input = { title: "开发", route: "code" };
    await expect(service.taskPlans.propose(lead.id, { summary: "开发", tasks: [{ ...input, fast: true }] })).rejects.toThrow(/省略 fast/);
    const plan = await service.taskPlans.propose(lead.id, { summary: "开发", tasks: [input] });
    expect(plan.tasks[0]?.options).toMatchObject({ model: "fake-model", effort: "low", fast: false });
    expect(store.listSessions({ taskId: plan.created![0]!.taskId })[0]?.options.fast).toBe(false);
  });

  it("replies to MCP with the durable dispatch before a slow checkout, and reuses the receipt while it starts", async () => {
    let release!: () => void, entered!: (replied: boolean) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const preparing = new Promise<boolean>((resolve) => { entered = resolve; });
    const prepare = service.taskPlans.worktrees.prepare.bind(service.taskPlans.worktrees);
    let replied = false;
    vi.spyOn(service.taskPlans.worktrees, "prepare").mockImplementationOnce(async (taskId) => {
      entered(replied);
      await gate;
      return prepare(taskId);
    });
    const logs: string[] = [];
    service.on("log", (line) => logs.push(line));
    const tool = amoToolsFor(service, { sessionId: leadSession.id }).find((tool) => tool.name === "task_plan_propose")!;
    const args = { summary: "立即返回已建立的任务", operationKey: "deferred-start", tasks: [
      { key: "first", title: "先执行" }, { key: "after", title: "等验收", dependsOn: ["first"] },
    ] };
    const reply = Promise.resolve(tool.run(args)).then((result) => { replied = true; return result; });
    let ids: string[] = [];
    try {
      expect(await preparing).toBe(true);
      const result = await reply;
      expect(result.isError).toBeUndefined();
      const { proposalId, state, created, note } = JSON.parse(result.content[0]!.text);
      expect(state).toBe("accepted");
      expect(note).toContain("满足启动条件后自动启动");
      expect(store.getTaskPlan(proposalId)).toMatchObject({ state, created });
      ids = created.map((row: { taskId: string }) => row.taskId);
      expect(ids).toHaveLength(2);
      expect(ids.map((id) => store.listSessions({ taskId: id }).length)).toEqual([0, 0]);
      expect(service.taskPlans.waitingFor(ids[1]!).map((task) => task.id)).toEqual([ids[0]]);
      expect(await tool.run(args)).toEqual(result);
      expect(logs.some((line) => line.startsWith("[task-dispatch] ") && line.includes('"stage":"proposal-reply-ready"') && line.includes(proposalId))).toBe(true);
    } finally {
      release();
      await reply;
      await service.taskPlans.startReady();
    }
    expect(ids.map((id) => store.listSessions({ taskId: id }).length)).toEqual([1, 0]);
    await vi.waitFor(() => expect(logs.some((line) => line.startsWith("[task-dispatch] ") && line.includes('"stage":"first-work-turn"') && line.includes(ids[0]!))).toBe(true));
  });

  it("dispatches a later plan while an earlier checkout is blocked, without duplicate starts", async () => {
    let release!: () => void, enter!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const prepare = service.taskPlans.worktrees.prepare.bind(service.taskPlans.worktrees);
    const starts = vi.spyOn(service.runtime, "startSession");
    const calls: string[] = [];
    vi.spyOn(service.taskPlans.worktrees, "prepare").mockImplementation(async (id, beforeAllocate) => {
      // The session factory revalidates a prepared tree with beforeAllocate, independently of the initial dispatch.
      if (!beforeAllocate) calls.push(id);
      if (store.getTask(id)?.title === "先派") { enter(); await gate; }
      return prepare(id, beforeAllocate);
    });
    const dispatch = async (title: string) => (await service.taskPlans.propose(leadSession.id, {
      summary: title, operationKey: title, tasks: [{ title, firstMessage: title, permission: "read-only" }],
    }, { deferStart: true })).created![0]!.taskId;
    const first = await dispatch("先派");
    try {
      await entered;
      const next = await dispatch("后派");
      const scans = Array.from({ length: 6 }, () => service.taskPlans.startReady());
      await vi.waitFor(() => expect(store.listSessions({ taskId: next })).toHaveLength(1));
      expect(store.listSessions({ taskId: first })).toHaveLength(0);
      release();
      await Promise.all(scans);
      expect(store.listSessions({ taskId: first })).toHaveLength(1);
      expect(calls.filter(id => id === first || id === next)).toEqual([first, next]);
      expect(starts.mock.calls.map(([input]) => input.taskId)).toEqual([next, first]);
    } finally {
      release();
      await service.taskPlans.startReady();
    }
  });

  it("starts the other ready cards while the first card is waiting for its runtime", async () => {
    let release!: () => void, enter!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const start = service.runtime.startSession.bind(service.runtime);
    vi.spyOn(service.runtime, "startSession").mockImplementation(async (input) => {
      if (input.text === "第一个任务") { enter(); await gate; }
      return start(input);
    });
    const tool = amoToolsFor(service, { sessionId: leadSession.id }).find(({ name }) => name === "task_plan_propose")!;
    const result = await tool.run({ summary: "独立派工", tasks: ["第一个任务", "第二个任务", "第三个任务", "第四个任务"]
      .map((title) => ({ title, firstMessage: title })) });
    expect(result.isError).toBeUndefined();
    const { created } = JSON.parse(result.content[0]!.text) as { created: Array<{ taskId: string }> };
    const ids = created.map(({ taskId }) => taskId);
    const counts = () => ids.map((taskId) => store.listSessions({ taskId }).length);
    try {
      await entered;
      const followupScan = service.taskPlans.startReady();
      await vi.waitFor(() => expect(counts()).toEqual([0, 1, 1, 1]));
      release();
      await followupScan;
      expect(counts()).toEqual([1, 1, 1, 1]);
    } finally {
      release();
      await service.taskPlans.startReady();
    }
  });

  it.each([true, false])("returns the committed human approval before checkout (run: %s)", async (run) => {
    const session = store.createSession({ ...leadSession, id: undefined, taskId: null, topicId: topic.id, runtimeRef: null });
    const plan = await service.taskPlans.propose(session.id, { summary: "人工确认分工", tasks: [{ title: "执行任务" }] });
    let release!: () => void, enter!: () => void, finish!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const prepare = service.taskPlans.worktrees.prepare.bind(service.taskPlans.worktrees);
    const prepared = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(service.taskPlans.worktrees, "prepare").mockImplementationOnce(async (taskId) => {
      enter();
      await gate;
      try { return await prepare(taskId); } finally { finish(); }
    });
    let reply: typeof plan | undefined;
    const accept = service.taskPlans.accept(plan.id, { run }).then((accepted) => { reply = accepted; });
    try {
      await entered;
      await vi.waitFor(() => expect(reply).toMatchObject({ id: plan.id, state: "accepted" }));
      expect(store.getTaskPlan(plan.id)?.created).toEqual(reply!.created);
      expect(store.listSessions({ taskId: reply!.created![0]!.taskId })).toHaveLength(0);
    } finally {
      release();
      await accept;
      await prepared;
      await service.taskPlans.startReady();
    }
    expect(store.listSessions({ taskId: reply!.created![0]!.taskId })).toHaveLength(run ? 1 : 0);
  });

  it("takes a proposal only from a 主控, and checks it", async () => {
    await expect(service.taskPlans.propose(worker.id, proposal)).rejects.toThrow(/只有现任主控/);
    await expect(service.taskPlans.propose(leadSession.id, { ...proposal, summary: " " })).rejects.toThrow(/summary/);
    await expect(service.taskPlans.propose(leadSession.id, { summary: "x", tasks: [{ title: "a", project: "nope" }] })).rejects.toThrow(/project nope/);
    await expect(service.taskPlans.propose(leadSession.id, { summary: "x", tasks: [{ title: "a", model: "nope" }] })).rejects.toThrow(/「DS」没有可用型号 nope.*task_plan_models/);
    await expect(service.taskPlans.propose(leadSession.id, { summary: "x", tasks: [{ key: "a", title: "a", dependsOn: ["b"] }, { key: "b", title: "b", dependsOn: ["a"] }] })).rejects.toThrow(/cycle/);
    store.createTask({ title: "用户已授权的另一个执行项目", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
    const plan = await service.taskPlans.propose(leadSession.id, proposal);
    expect(plan).toMatchObject({ topicId: topic.id, fromSessionId: leadSession.id, fromTaskId: leadTask.id, state: "accepted" });
    expect(plan.created).toHaveLength(3);
    expect(store.listSessions({ taskId: plan.created![0]!.taskId })).toHaveLength(1);
    expect(store.listSessions({ taskId: plan.created![1]!.taskId })).toHaveLength(0);
    expect(plan.tasks.map((t) => [t.key, t.workspaceId, t.profileId, t.dependsOn])).toEqual([
      ["a", alpha.id, "p-gpt", []],
      ["b", beta.id, "p-ds", ["a"]],
      ["c", alpha.id, "p-ds", []],
    ]);
    expect(service.taskPlans.list().map((p) => p.id)).toEqual([plan.id]);
    expect(events.some((e) => e.type === "taskplan.upserted")).toBe(true);
  });

  it("accepts it as changed: tasks with descriptions, on the canvas in a group per project, dependencies, and mail to the 主控", async () => {
    const plan = await legacyProposal();
    const accepted = await service.taskPlans.accept(plan.id, {
      run: false,
      tasks: [{ ...plan.tasks[0]!, title: "装甲车数据表" }, { ...plan.tasks[1]! }, { ...plan.tasks[2]!, include: false }],
    });
    expect(accepted.state).toBe("accepted");
    expect(accepted.created!.map((c) => c.key)).toEqual(["a", "b"]);
    const [data, ui] = accepted.created!.map((c) => store.getTask(c.taskId)!);
    // Left in 待办 (2026-11-05): the first message stays with the task for its first session.
    expect(data).toMatchObject({ title: "装甲车数据表", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id, column: "todo", description: "先迁数据", firstMessage: "迁装甲车的数据表" });
    expect(ui).toMatchObject({ title: "装甲车界面", workspaceId: beta.id, column: "todo" });
    expect(store.listSessions({ taskId: data!.id })).toEqual([]);
    const canvas = service.canvases.canvas(topic.id);
    expect(canvas.groups.map((g) => g.title).sort()).toEqual(["alpha", "beta"]);
    expect(canvas.nodes.filter((n) => n.kind === "task").map((n) => [n.kind === "task" && n.taskId, canvas.groups.find((g) => g.id === n.groupId)?.title])).toEqual([
      [leadTask.id, undefined],
      [data!.id, "alpha"],
      [ui!.id, "beta"],
    ]);
    expect(canvas.edges.map((e) => [e.from, e.to])).toEqual([[data!.id, ui!.id]]);
    await vi.waitFor(() => {
      const mail = service.collab.readMailFromSession(leadSession.id);
      expect(mail.at(-1)?.text).toContain("建了 2 个任务（1 个没有采用）");
      expect(mail.at(-1)?.text).toContain(data!.id);
    });
    expect(await service.taskPlans.accept(plan.id, { run: false })).toEqual(accepted);
  });

  it("takes a particular model and an effort per task, checked as session_start's; the session starts with them; another account picked drops them (2026-10-26)", async () => {
    await expect(service.taskPlans.propose(leadSession.id, { summary: "x", tasks: [{ title: "a", model: "Plain", effort: "max" }] })).rejects.toThrow(/effort 只能是：low, high/);
    await expect(service.taskPlans.propose(leadSession.id, { summary: "x", tasks: [{ title: "a", effort: "high" }] })).rejects.toThrow(/没有思考强度可选/);
    const plan = await legacyProposal({
      summary: "用便宜的型号先做",
      tasks: [
        { key: "a", title: "慢慢查", model: "Plain/Fake Slow", firstMessage: "查一下" },
        { key: "b", title: "认真改", model: "Plain", effort: "LOW", firstMessage: "改一下" },
        { key: "c", title: "换个账号", model: "Plain", effort: "high", firstMessage: "看一下" },
      ],
    });
    expect(plan.tasks.map((t) => [t.profileId, t.options])).toEqual([
      ["p-plain", { model: "fake-slow" }],
      ["p-plain", { effort: "low" }],
      ["p-plain", { effort: "high" }],
    ]);
    const done = await service.taskPlans.accept(plan.id, { run: true, tasks: plan.tasks.map((t) => (t.key === "c" ? { ...t, profileId: "p-gpt" } : t)) });
    expect(done.state).toBe("accepted");
    await service.taskPlans.startReady();
    const started = (title: string) => {
      const task = store.listTasks().find((t) => t.title === title)!;
      return store.listSessions({ taskId: task.id })[0]!;
    };
    expect(started("慢慢查")).toMatchObject({ profileId: "p-plain", options: { model: "fake-slow" } });
    expect(started("认真改")).toMatchObject({ profileId: "p-plain", options: { effort: "low" } });
    expect(started("换个账号").profileId).toBe("p-gpt");
    expect(started("换个账号").options.effort).toBeUndefined();
  });

  it("dismisses it with a note the 主控 reads", async () => {
    const plan = await legacyProposal();
    expect(service.taskPlans.dismiss(plan.id, { note: "先只做装甲车" })).toMatchObject({ state: "dismissed", note: "先只做装甲车" });
    expect(service.collab.readMailFromSession(leadSession.id).at(-1)!.text).toBe("人没有采用你的拆任务提案「把装甲车迁到两个项目」：先只做装甲车");
    expect(store.listTasks().length).toBe(2);
  });

  it("binds the proposing lead and description before the first session can read its role", async () => {
    const plan = await legacyProposal({ summary: "先验证归属", tasks: [{ key: "a", title: "执行", description: "执行范围", firstMessage: "开始" }] });
    const cards: string[] = [];
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner, workspace) => {
      expect(store.getTask(owner.taskId!)?.managerTaskId).toBe(leadTask.id);
      expect(store.getTask(owner.taskId!)?.description).toBe("执行范围");
      cards.push(roleCardFor(service, { ...owner, workspaceId: workspace.id, kind: "main", runtime: "codex" }));
      return store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, topicId: null, runtimeRef: null });
    });
    await service.taskPlans.accept(plan.id, { run: true });
    await service.taskPlans.startReady();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain(`直属主控：${leadTask.title}（${leadTask.id}）`);
    expect(cards[0]).toContain("执行范围");
  });

  it("rejects a stale proposing lead before creating tasks or canvas groups", async () => {
    const plan = await legacyProposal();
    expect(() => service.tasks.updateTask(leadTask.id, { lead: false })).toThrow(/已有机器人任期/);
    store.updateTask(leadTask.id, { lead: false });
    await expect(service.taskPlans.accept(plan.id, { run: true })).rejects.toThrow(/来源主控已失效/);
    expect(store.listTasks()).toHaveLength(2);
    expect(service.canvases.canvas(topic.id).groups).toEqual([]);
  });

  it("starts local read-only middle leads with Bots disabled and routes delivery through the parent", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: alpha.path, windowsHide: true, stdio: "pipe" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const { task: parent } = await service.tasks.createTask({ title: "本地总主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const main = await service.tasks.addSession(parent.id, { profileId: "p-gpt", options: { model: "gpt-sol" } });
    expect(service.taskPlans.worktrees.hasLeadTree(parent.id, alpha.id)).toBe(true);
    const bot = service.bots.save({ name: "可选机器人", purpose: "资源协调", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    expect(service.botLeads.choices(main.id)).toContainEqual(expect.objectContaining({ id: bot.id }));
    expect(() => service.botLeads.choices(worker.id)).toThrow(/管理权限/);
    store.setKv("bots.enabled", "0");
    expect(service.botLeads.choices(main.id)).toEqual([]);

    const input = { operationKey: "local-middle-leads", summary: "两段分工", tasks: [
      { key: "animation", title: "动画主控", lead: true, firstMessage: "组织动画制作" },
      { key: "acceptance", title: "验收主控", lead: true, model: "p-ds/ds-model", dependsOn: ["animation"] },
    ] };
    const plan = await service.taskPlans.propose(main.id, input);
    const [animation, acceptance] = plan.created!.map(({ taskId }) => taskId) as [string, string];
    for (const taskId of [animation, acceptance]) {
      expect(store.getTask(taskId)).toMatchObject({ lead: true, leadMode: "local", managerTaskId: parent.id, topicId: topic.id });
      expect(service.botLeads.currentTerm(taskId)).toBeNull();
    }
    expect((await service.taskPlans.propose(main.id, input)).created).toEqual(plan.created);
    const coordinator = store.listSessions({ taskId: animation })[0]!;
    expect(coordinator).toMatchObject({ cwd: main.cwd, profileId: "p-gpt", options: { model: "gpt-sol", permission: "read-only" } });
    expect(roleCard(service, coordinator.id)).toContain("你在 AMO Studio 里的角色：主控");
    expect(store.listSessions({ taskId: acceptance })).toHaveLength(0);

    const work = await service.taskPlans.propose(coordinator.id, { summary: "分配动画", tasks: [{ title: "动画执行", firstMessage: "核对动画" }] });
    const executionId = work.created![0]!.taskId;
    const execution = store.listSessions({ taskId: executionId })[0]!;
    expect(store.getTask(executionId)?.managerTaskId).toBe(animation);
    expect(execution.cwd).toBe(main.cwd);
    await vi.waitFor(() => expect(store.getSession(execution.id)?.status).toBe("idle"));
    const workResult = service.orchestration.submit(execution.id, "动画已核对", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(coordinator.id, workResult.id, true, "直属主控验收");
    await vi.waitFor(() => expect(store.getSession(coordinator.id)?.status).toBe("idle"));

    const delivery = service.orchestration.submit(coordinator.id, "动画分工完成", "已验收执行交付", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(delivery.managerTaskId).toBe(parent.id);
    expect(store.listSessions({ taskId: acceptance })).toHaveLength(0);
    service.orchestration.review(main.id, delivery.id, true, "总主控验收");
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: acceptance })).toEqual([expect.objectContaining({ cwd: main.cwd, profileId: "p-ds", options: expect.objectContaining({ model: "ds-model", permission: "read-only" }) })]);
    expect(service.sharedContext.prerequisites(acceptance)).toEqual([delivery.id]);
  }, 20_000);

  it("creates a domain lead before starting it, and starts dependents only after accepted work is done", async () => {
    const seen: Array<{ lead: boolean; manager: string | null | undefined }> = [];
    const start = vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => {
      const task = store.getTask(owner.taskId!)!;
      seen.push({ lead: !!task.lead, manager: task.managerTaskId });
      return store.createSession({ ...leadSession, id: undefined, taskId: task.id, runtimeRef: null });
    });
    const bot = service.bots.save({ name: "资源机器人", purpose: "协调和验收资源", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "分工", tasks: [
      { key: "art", title: "资源负责人", leadBotId: bot.id, firstMessage: "组织资源制作" },
      { key: "logic", title: "资源接入", dependsOn: ["art"], firstMessage: "接入资源" },
    ] });
    const first = plan.created![0]!.taskId, second = plan.created![1]!.taskId;
    expect(service.botLeads.currentTerm(first)).toMatchObject({ botId: bot.id });
    await service.botLeads.flush();
    await vi.waitFor(() => {
      const current = service.botLeads.currentTerm(first);
      expect(current?.runState).toBe("idle");
      expect(store.findItems(current!.sessionId!, "user").some((item) => item.type === "user" && splitRoleUpdate(item.text).text === "组织资源制作")).toBe(true);
    });
    expect(seen).toEqual([]);
    service.tasks.updateTask(first, { column: "review" });
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: second })).toHaveLength(0);
    expect(() => service.tasks.updateTask(first, { column: "done" })).toThrow(/直属主控验收/);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: second })).toHaveLength(0);
    const summary = "前置完成".repeat(2100), verification = "详细验证".repeat(2200);
    acceptPrerequisite(first, summary, verification);
    await service.taskPlans.startReady();
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: second })).toHaveLength(1);
    expect(seen).toEqual([{ lead: false, manager: leadTask.id }]);
    const result = service.orchestration.results(first).at(-1)!;
    const message = start.mock.calls[0]![2].text;
    expect(message).toContain("接入资源");
    expect(message).toContain("【启动时已验收的前置交付】");
    expect(message!.length).toBeLessThan(650);
    expect(JSON.parse(message!.split("\n").at(-1)!)).toEqual([{ taskId: first, resultId: result.id, title: "资源负责人", preview: expect.stringMatching(/^前置完成.*…$/) }]);
    expect(message).not.toContain("详细验证");
    const evidence = service.orchestration.readResult(first, result.id, 6000, "verification");
    expect(evidence.text).toBe(verification.slice(6000));
    expect(service.sharedContext.prerequisites(second)).toEqual([result.id]);
  });

  it("resumes a persisted dependency queue without duplicating previously started tasks", async () => {
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "有前后置", tasks: [
      { key: "a", title: "先做" }, { key: "b", title: "后做", dependsOn: ["a"] },
    ] });
    const first = plan.created![0]!.taskId, second = plan.created![1]!.taskId;
    service.taskPlans.stop();
    acceptPrerequisite(first);
    const restored = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common"), deferWorkflows: true });
    vi.spyOn(restored.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    await restored.taskPlans.startReady();
    await restored.taskPlans.startReady();
    expect(store.listSessions({ taskId: first })).toHaveLength(1);
    expect(store.listSessions({ taskId: second })).toHaveLength(1);
  });

  it("rechecks waiting work for archiving, transfer and an already-created session before auto-starting", async () => {
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "等待前置验收", tasks: [
      { key: "a", title: "前置" },
      ...["archived", "transferred", "manual", "valid"].map((key) => ({ key, title: key, dependsOn: ["a"] })),
    ] });
    const id = (key: string) => plan.created!.find((item) => item.key === key)!.taskId;
    await service.tasks.archiveTask(id("archived"));
    const peer = store.createTask({ title: "另一个主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
    service.tasks.setManager(id("transferred"), peer.id);
    store.createSession({ ...leadSession, id: undefined, taskId: id("manual"), runtimeRef: null });
    service.tasks.updateTask(id("a"), { column: "review" });
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: id("valid") })).toHaveLength(0);
    acceptPrerequisite(id("a"));
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: id("archived") })).toHaveLength(0);
    expect(store.listSessions({ taskId: id("transferred") })).toHaveLength(0);
    expect(store.listSessions({ taskId: id("manual") })).toHaveLength(1);
    expect(store.listSessions({ taskId: id("valid") })).toHaveLength(1);
  });

  it("freezes the explicitly planned requirement before queuing and records actual prerequisite results", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    const draft = service.sharedContext.save(leadSession.id, { rootTaskId: leadTask.id, title: "共同需求", baseRevision: 0, body: "三枚投币", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户目标" }] });
    const first = service.sharedContext.publishVersion(leadSession.id, draft.id, draft.revision);
    const contextBasis = { contextId: first.id, version: 1 };
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "按一版派工", tasks: [
      { key: "a", title: "前置资源", contextBasis }, { key: "b", title: "后置集成", contextBasis, dependsOn: ["a"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId;
    const changed = service.sharedContext.save(leadSession.id, { rootTaskId: leadTask.id, title: "共同需求", baseRevision: first.revision, body: "五枚投币", changeNote: "调整数量", sources: [{ kind: "user_requirement", source: "用户调整" }] });
    service.sharedContext.publishVersion(leadSession.id, changed.id, changed.revision);
    expect(service.sharedContext.binding(b)?.version).toBe(1);
    expect(store.listSessions({ taskId: b })).toHaveLength(0);
    const worker = store.listSessions({ taskId: a })[0]!;
    service.sharedContext.getForSession(worker.id);
    service.sharedContext.adopt(worker.id, contextBasis);
    acceptPrerequisite(a);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: b })).toHaveLength(1);
    expect(service.sharedContext.binding(b)?.version).toBe(1);
    expect(service.sharedContext.prerequisites(b)).toEqual([service.orchestration.results(a).at(-1)!.id]);
  });

  it("does not start a bound dependent with an accepted prerequisite from the wrong version", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    const draft = service.sharedContext.save(leadSession.id, { rootTaskId: leadTask.id, title: "共同需求", baseRevision: 0, body: "三枚投币", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户目标" }] });
    const first = service.sharedContext.publishVersion(leadSession.id, draft.id, draft.revision);
    const changed = service.sharedContext.save(leadSession.id, { rootTaskId: leadTask.id, title: "共同需求", baseRevision: first.revision, body: "五枚投币", changeNote: "调整数量", sources: [{ kind: "user_requirement", source: "用户调整" }] });
    service.sharedContext.publishVersion(leadSession.id, changed.id, changed.revision);
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "版本不同的分工", tasks: [
      { key: "a", title: "前置资源", contextBasis: { contextId: first.id, version: 1 } },
      { key: "b", title: "后置集成", contextBasis: { contextId: first.id, version: 2 }, dependsOn: ["a"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId, worker = store.listSessions({ taskId: a })[0]!;
    service.sharedContext.getForSession(worker.id);
    service.sharedContext.adopt(worker.id, { contextId: first.id, version: 1 });
    acceptPrerequisite(a);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: b })).toHaveLength(0);
    service.tasks.updateTask(a, { column: "doing" });
    service.sharedContext.apply(leadSession.id, { contextId: first.id, version: 2, taskIds: [a] });
    service.sharedContext.getForSession(worker.id);
    service.sharedContext.adopt(worker.id, { contextId: first.id, version: 2 });
    acceptPrerequisite(a);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: b })).toHaveLength(1);
  });

  it("revokes old queued dispatch when its manager subtree transfers away and back", async () => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
    const top = store.createTask({ title: "原管理根", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const other = store.createTask({ title: "另一个管理根", workspaceId: alpha.id, topicId: topic.id, lead: true });
    bindLeadFixture(service, store.createSession({ ...leadSession, id: undefined, taskId: top.id, runtimeRef: null }));
    bindLeadFixture(service, store.createSession({ ...leadSession, id: undefined, taskId: other.id, runtimeRef: null }));
    service.tasks.setManager(leadTask.id, top.id);
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "排队派工", tasks: [
      { key: "a", title: "前置" }, { key: "b", title: "等待前置", dependsOn: ["a"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId;
    service.tasks.setManager(leadTask.id, other.id);
    service.tasks.setManager(leadTask.id, top.id);
    acceptPrerequisite(a);
    await service.taskPlans.startReady();
    expect(store.listSessions({ taskId: b })).toHaveLength(0);
    expect(JSON.parse(store.getKv("taskplans.pending-starts")!.value)[b]).toBeUndefined();
    const badges = events.flatMap(e => e.type === "task.upserted" && e.task.id === b ? [e.task.plannedModel] : []);
    expect(badges[0]?.profileId).toBe("p-ds");
    expect(badges.at(-1)).toBeUndefined();
  });
});

// 2026-11-17, plans/done/task-dependencies.md: the canvas's dependency lines are the one kind of dependency, and a queued task
// waits for them; a prerequisite counts as finished once its own direct manager accepted it (done, without a manager);
// a plan may depend on tasks its topic has already. Before, the queue kept its own list from the plan and ignored lines.
describe("dependencies (依赖统一)", () => {
  const started = (taskId: string) => store.listSessions({ taskId }).length > 0;
  const lines = () => service.canvases.canvas(topic.id).edges.map((e) => [e.from, e.to]);
  const removeLine = (from: string, to: string) => service.canvases.mutateCanvas(topic.id, (doc) => ({ ...doc, edges: doc.edges.filter((e) => !(e.from === from && e.to === to)) }));
  beforeEach(() => {
    vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    vi.spyOn(service.tasks, "startSession").mockImplementation(async (owner) => store.createSession({ ...leadSession, id: undefined, taskId: owner.taskId, runtimeRef: null }));
  });

  it("a line drawn later holds a queued task, and taking it away lets the task start", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "前后置", tasks: [
      { key: "a", title: "前置" }, { key: "x", title: "另一个前置" }, { key: "b", title: "后做", dependsOn: ["a"] },
    ] });
    const id = (key: string) => plan.created!.find((c) => c.key === key)!.taskId;
    service.canvases.canvasAddDependency(id("x"), id("b"));
    acceptPrerequisite(id("a"));
    await service.taskPlans.startReady();
    // Before: the queue knew only `a`, and started `b` while `x` was still being done.
    expect(started(id("b"))).toBe(false);
    removeLine(id("x"), id("b"));
    await vi.waitFor(() => expect(started(id("b"))).toBe(true));
  });

  it("taking away the line a plan drew lets its dependent start without waiting", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "前后置", tasks: [
      { key: "a", title: "前置" }, { key: "b", title: "后做", dependsOn: ["a"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId;
    expect(lines()).toContainEqual([a, b]);
    expect(started(b)).toBe(false);
    removeLine(a, b);
    await vi.waitFor(() => expect(started(b)).toBe(true));
  });

  it("a prerequisite under another manager counts once its own manager accepted it", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "前后置", tasks: [
      { key: "a", title: "前置" }, { key: "b", title: "后做", dependsOn: ["a"] }, { key: "c", title: "下游", dependsOn: ["b"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId;
    const peer = store.createTask({ title: "另一个主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const peerSession = bindLeadFixture(service, store.createSession({ ...leadSession, id: undefined, taskId: peer.id, runtimeRef: `thr-${peer.id}` }));
    service.tasks.setManager(a, peer.id);
    const result = service.orchestration.submit(store.listSessions({ taskId: a })[0]!.id, "前置完成", "隔离验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(peerSession.id, result.id, true, "验收通过");
    await service.taskPlans.startReady();
    // Before: only a prerequisite of the dependent's own manager counted, so `b` waited for good.
    expect(started(b)).toBe(true);
    // Removing the visual dependency after startup does not erase the real evidence used to start this task.
    removeLine(a, b);
    const c = plan.created![2]!.taskId;
    const delivery = service.orchestration.submit(store.listSessions({ taskId: b })[0]!.id, "后做完成", "集成验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(delivery.contextMismatch).toBeUndefined();
    const accepted = service.orchestration.review(leadSession.id, delivery.id, true, "验收通过");
    expect(service.sharedContext.isResultCurrent(b, accepted)).toBe(true);
    await service.taskPlans.startReady();
    expect(started(c)).toBe(true);
    acceptPrerequisite(c);
    expect(service.sharedContext.isResultCurrent(c, service.orchestration.results(c).at(-1)!)).toBe(true);
  });

  it("a cross-tree prerequisite reopened and accepted again invalidates old downstream delivery until it is redone", async () => {
    const peer = store.createTask({ title: "独立主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const peerSession = bindLeadFixture(service, store.createSession({ ...leadSession, id: undefined, taskId: peer.id, runtimeRef: null }));
    const a = store.createTask({ title: "已有前置", workspaceId: alpha.id, topicId: topic.id, managerTaskId: peer.id });
    const source = store.createSession({ ...leadSession, id: undefined, taskId: a.id, runtimeRef: null });
    const finish = (summary: string) => {
      const result = service.orchestration.submit(source.id, summary, "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
      return service.orchestration.review(peerSession.id, result.id, true, "验收通过");
    };
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "跨树复验", tasks: [{ key: "b", title: "集成", dependsOn: [a.id] }] });
    const b = plan.created![0]!.taskId;
    expect(lines()).toContainEqual([a.id, b]);
    expect(service.taskPlans.waitingFor(b).map((t) => t.id)).toEqual([a.id]);
    expect(started(b)).toBe(false);
    const canvas = service.canvases.canvas(topic.id);
    expect(service.canvases.saveCanvas(topic.id, { ...canvas, nodes: canvas.nodes.map((node) => node.kind === "task" && node.taskId === b ? { ...node, pos: { x: node.pos.x + 24, y: node.pos.y } } : node) }).edges).toEqual(canvas.edges);
    expect(service.taskPlans.waitingFor(b).map((t) => t.id)).toEqual([a.id]);
    finish("初次完成");
    await service.taskPlans.startReady();
    expect(started(b)).toBe(true);
    const executor = store.listSessions({ taskId: b })[0]!;
    const initial = service.orchestration.submit(executor.id, "初次集成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const accepted = service.orchestration.review(leadSession.id, initial.id, true, "验收通过");
    service.tasks.updateTask(a.id, { column: "doing" });
    expect(service.sharedContext.isResultCurrent(b, accepted)).toBe(false);
    turn(leadSession.id, "after-prerequisite-reopen");
    const next = await service.taskPlans.propose(leadSession.id, { summary: "等待有效集成", tasks: [{ key: "c", title: "下游", dependsOn: [b] }] });
    const c = next.created![0]!.taskId;
    expect(started(c)).toBe(false);
    const revised = finish("重新完成");
    expect(service.sharedContext.prerequisites(b)).toEqual([revised.id]);
    // Updating adoption must never rewrite the old delivery's frozen evidence.
    expect(service.orchestration.results(b).find((r) => r.id === accepted.id)?.prerequisiteResultIds).toEqual(initial.prerequisiteResultIds);
    expect(service.sharedContext.isResultCurrent(b, accepted)).toBe(false);
    await service.taskPlans.startReady();
    expect(started(c)).toBe(false);
    service.tasks.updateTask(b, { column: "doing" });
    const redone = service.orchestration.submit(executor.id, "按新版重新集成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(redone.prerequisiteResultIds).toEqual([revised.id]);
    await service.taskPlans.startReady();
    expect(started(c)).toBe(false); // New evidence is still submitted, not accepted.
    expect(service.taskPlans.waitingFor(c).map((t) => t.id)).toEqual([b]);
    const current = service.orchestration.review(leadSession.id, redone.id, true, "重新验收通过");
    expect(service.sharedContext.isResultCurrent(b, current)).toBe(true);
    await service.taskPlans.startReady();
    expect(started(c)).toBe(true);
    const downstream = service.orchestration.submit(store.listSessions({ taskId: c })[0]!.id, "恢复后验证", "采用最新集成结果", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(downstream.prerequisiteResultIds).toEqual([redone.id]);
    expect(service.orchestration.review(leadSession.id, downstream.id, true, "恢复链路通过").state).toBe("accepted");
  });

  it("dependsOn may name a task the topic has already: a line is drawn, and one without a manager counts once done", async () => {
    const ui = store.createTask({ title: "Free UI 移植", workspaceId: alpha.id, topicId: topic.id });
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "等 UI 移植完再接入", tasks: [{ key: "b", title: "接入", dependsOn: [ui.id] }] });
    const b = plan.created![0]!.taskId;
    expect(lines()).toContainEqual([ui.id, b]);
    expect(started(b)).toBe(false);
    service.tasks.updateTask(ui.id, { column: "done" });
    await vi.waitFor(() => expect(started(b)).toBe(true));
  });

  it("dependsOn still refuses what is neither in the proposal nor a live task of the topic", async () => {
    const elsewhere = store.createTask({ title: "别的专题", workspaceId: alpha.id, topicId: service.topics.createTopic({ title: "别处" }).id });
    const archived = store.createTask({ title: "已归档", workspaceId: alpha.id, topicId: topic.id });
    await service.tasks.archiveTask(archived.id);
    for (const dep of ["nope", elsewhere.id, archived.id]) {
      await expect(service.taskPlans.propose(leadSession.id, { summary: `依赖 ${dep}`, tasks: [{ key: "b", title: "后做", dependsOn: [dep] }] })).rejects.toThrow(/depends on/);
    }
  });

  it("a dependent started on its prerequisite's earlier delivery can be accepted after that one was redone", async () => {
    const plan = await service.taskPlans.propose(leadSession.id, { summary: "前后置", tasks: [
      { key: "a", title: "前置" }, { key: "b", title: "后做", dependsOn: ["a"] },
    ] });
    const a = plan.created![0]!.taskId, b = plan.created![1]!.taskId;
    acceptPrerequisite(a);
    await service.taskPlans.startReady();
    expect(started(b)).toBe(true);
    // `a` is done again: taken out of 完成, delivered anew and accepted.
    service.tasks.updateTask(a, { column: "doing" });
    acceptPrerequisite(a);
    const redone = service.orchestration.results(a).at(-1)!;
    expect(redone.state).toBe("accepted");
    // Before: `b` stayed on `a`'s first delivery, and its own could never be accepted, explanation or not.
    const delivered = service.orchestration.submit(store.listSessions({ taskId: b })[0]!.id, "后做完成", "隔离验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.review(leadSession.id, delivered.id, true, "验收通过")).toMatchObject({ state: "accepted" });
    expect(delivered.prerequisiteResultIds).toEqual([redone.id]);
    expect(service.sharedContext.prerequisites(b)).toEqual([redone.id]);
  });

  it("a task without a card that leaves the topic takes its dependency lines with it", () => {
    const leaving = store.createTask({ title: "没放卡片的任务", workspaceId: alpha.id, topicId: topic.id });
    const staying = store.createTask({ title: "留下的任务", workspaceId: alpha.id, topicId: topic.id });
    service.canvases.canvasAddDependency(leaving.id, staying.id);
    expect(service.canvases.canvas(topic.id).nodes.some((n) => n.kind === "task" && n.taskId === leaving.id)).toBe(false);
    service.tasks.patchTask(leaving.id, { topicId: service.topics.createTopic({ title: "别处" }).id });
    // Before: the line stayed, naming a task the topic no longer has, and every later save of the canvas was refused.
    expect(lines()).toEqual([]);
    expect(() => service.canvases.mutateCanvas(topic.id, (doc) => doc)).not.toThrow();
  });

  it("warns the lead when newly proposed tasks omit contextBasis despite a published root sharedContext", async () => {
    const put = vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: false, waiting: 1 });
    const draft = service.sharedContext.save(leadSession.id, { rootTaskId: leadTask.id, title: "知识库与策划", baseRevision: 0, body: "复用公用组件", changeNote: "v1", sources: [{ kind: "user_requirement", source: "文档" }] });
    const published = service.sharedContext.publishVersion(leadSession.id, draft.id, draft.revision);
    const plan = await service.taskPlans.propose(leadSession.id, {
      summary: "派发界面卡",
      tasks: [{ title: "首版界面", firstMessage: "实现界面" }],
    });
    const childId = plan.created![0]!.taskId;
    // Per shared-task-context.md: never auto-guess/bind latest, but explicitly warn the lead.
    expect(service.sharedContext.binding(childId)).toBeNull();
    const receipt=store.listMail({sessionId:leadSession.id}).find(m=>m.text.includes(childId));
    expect(receipt?.origin).toBe("dispatch");
    const notices = store.listMail({ sessionId: leadSession.id }).map((m) => m.text).join("\n");
    expect(notices).toContain(`共同需求 v${published.currentVersion}（${published.id}）`);
    expect(notices).toContain("context_apply");
    expect(notices).toContain(childId);
    expect(put).not.toHaveBeenCalled();
  });

  it("returns soft dispatch warnings on direct worker sprawl and overlapping ownedPaths patch cards", async () => {
    const propose = amoToolsFor(service, { sessionId: leadSession.id }).find((tool) => tool.name === "task_plan_propose")!;
    const parse = (res: { content: Array<{ type: string; text?: string }> }) => JSON.parse(res.content[0]!.text!) as {
      created: Array<{ key: string; taskId: string }>;
      warnings?: string[];
      note: string;
    };

    // Normal single writable card emits no warnings.
    turn(leadSession.id, "lead-turn-1");
    const first = parse(await propose.run({
      summary: "主实现卡",
      tasks: [{
        key: "main",
        title: "周活动主实现",
        permission: "workspace-write",
        phase: "impl",
        ownedPaths: ["Assets/MergeGame/UI"],
        firstMessage: "从正式入口完成首屏与整局",
      }],
    }));
    expect(first.warnings).toBeUndefined();
    const mainTaskId = first.created[0]!.taskId;

    // Chaining a second writable card onto the same unfinished ownedPaths triggers the patch-card reminder.
    turn(leadSession.id, "lead-turn-2");
    const patch = parse(await propose.run({
      summary: "补修棋盘布局",
      tasks: [{
        key: "patch",
        title: "棋盘布局补丁",
        permission: "workspace-write",
        phase: "prod-fix",
        ownedPaths: ["Assets/MergeGame/UI/Board.prefab"],
        dependsOn: [mainTaskId],
        firstMessage: "补修棋盘布局",
      }],
    }));
    expect(patch.warnings?.some((w) => w.includes(mainTaskId) && w.includes("task_review_result") && w.includes("Assets/MergeGame/UI"))).toBe(true);
    expect(patch.note).toContain("派工提醒：");

    // Crossing the active direct worker threshold (>8) triggers the sprawl reminder.
    for (let i = 0; i < 7; i += 1) {
      store.createTask({ title: `已有直属卡 ${i + 1}`, workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id, column: "doing" });
    }
    turn(leadSession.id, "lead-turn-3");
    const sprawl = parse(await propose.run({
      summary: "再拆一张卡",
      tasks: [{ key: "extra", title: "零散小卡", firstMessage: "补充一项小改动" }],
    }));
    expect(sprawl.warnings?.some((w) => w.includes("当前直属活跃执行卡已有 10 张") && w.includes("单一主实现负责人"))).toBe(true);
    expect(sprawl.note).toContain("当前直属活跃执行卡已有 10 张");
  });
});
