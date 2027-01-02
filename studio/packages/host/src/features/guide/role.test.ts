import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCanvas, splitRoleUpdate, TASK_DESCRIPTION_MAX, type ModelProfile, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { McpIdentities } from "../../mcp/identity.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { managesTask } from "../../core/role.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { enableLeadTree, keepInPlace } from "../../store/lead-tree.js";
import { writeWorktreeSettings } from "../checkout/settings.js";
import { workerGuidance } from "../../guidance/work-order.js";
import { botSessionPrompt, botSessionPromptKey } from "../botdata/data.js";
import { sessionWorktreeInstructions, SHARED_WORKTREE_INSTRUCTIONS, SPARSE_PEER_RULE } from "../checkout/registry.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";
import { noteOwnDescription, recordRole, roleCard, roleCardFor, roleUpdate } from "./role.js";
import { botUnityInstruction, SHARED_UNITY_WORKER_INSTRUCTION } from "../../guidance/unity.js";
import { missingWorkGuidance, planGuidance, subagentGuidance, subagentPolicy } from "../../core/plan-guidance.js";
import { TEST_DATA_GUIDANCE, TEST_REVIEW_GUIDANCE } from "../../core/test-isolation.js";
import { guideText } from "./guide.js";

// 2026-10-17: Codex threads start with the role card as developer instructions; a task's later changes (topic, canvas
// references, 主控, 说明) come with the session's next message; a 主控 relays to tasks referenced on its canvas.

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let alpha: Workspace;
let topic: Topic;
let task: Task;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-role-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  // Wired as host-process does.
  const runtime = new CodexRuntime({
    store,
    servers,
    profiles: PROFILES,
    identities: new McpIdentities(store),
    roleInstructions: (draft) => roleCardFor(service, { ...draft, kind: "main", runtime: "codex" }),
    roleGiven: (sessionId) => recordRole(service, sessionId),
  });
  service = new HostService(store, runtime, PROFILES, { commonDir: join(root, "common") });
  mkdirSync(join(root, "alpha"));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
  topic = service.topics.createTopic({ title: "迁移" });
  task = store.createTask({ title: "装甲车", workspaceId: alpha.id });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

const until = async (pred: () => boolean) => {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(pred()).toBe(true);
};
const userTexts = (sessionId: string) => store.listItems(sessionId).flatMap((i) => (i.type === "user" ? [i.text] : []));
const start = (taskId: string, text = "开始") => service.tasks.startSession({ taskId, topicId: null }, alpha, { profileId: "p-ds", text });
const send = async (session: Session, text: string) => {
  const before = userTexts(session.id).length;
  await service.sessions.sendMessage(session.id, text);
  await until(() => userTexts(session.id).length > before);
  return userTexts(session.id).at(-1)!;
};
const reference = (topicId: string, taskId: string) =>
  store.putCanvas({ ...emptyCanvas(topicId), nodes: [{ id: `r-${taskId}`, kind: "ref", taskId, groupId: null, pos: { x: 0, y: 0 } }] });

describe("role card (2026-10-17)", () => {
  it.each(["codex", "claude", "dsh", "deepseek", "pi", "antigravity"] as const)("limits %s proactive guidance to ordinary parent sessions", runtime => {
    const subject = { taskId: task.id, topicId: null, workspaceId: alpha.id, kind: "main", runtime } as const;
    const card = roleCardFor(service, subject);
    expect(card).toContain("先查 session_routes");
    expect(card).toContain("automatic: true");
    expect(card).toContain("每条请求最多安排 4 个");
    expect(card).toContain("仅在确认无组");
    const prompt = subagentGuidance(subagentPolicy(store, subject));
    expect(missingWorkGuidance(runtime, "smart", "", prompt)).toContain(prompt);
    expect(missingWorkGuidance(runtime, "smart", card, prompt)).toBe("");
    service.config.updateSettings({ subagentLimit: 10 });
    expect(roleCardFor(service, subject)).toContain("每条请求最多安排 10 个，每个主会话同时最多运行 10 个");
    const peer = { ...subject, startedBy: "parent" };
    expect(roleCardFor(service, peer)).not.toContain("automatic: true");
    expect(roleCardFor(service, { ...subject, kind: "sub" })).not.toContain("automatic: true");
    expect(roleCardFor(service, { ...subject, kind: "fork" })).not.toContain("automatic: true");
    const helper = roleCardFor(service, { ...peer, autoAssistant: true });
    expect(helper).toContain("自动只读助手");
    expect(helper).not.toMatch(/automatic: true|session_start|task_submit_result|bot_collaborate/);
    service.config.updateSettings({ subagentMode: "manual" });
    const manual = roleCardFor(service, subject);
    expect(manual).toContain("仅按要求开启");
    expect(manual).not.toContain("automatic: true");
    expect(manual).toContain("model 和 report: true");
  });

  it("refreshes existing sessions after changing collaboration mode, without prompting after a transfer to a lead", async () => {
    const session = await start(task.id);
    const key = "role-stamp:" + session.id;
    const previous = JSON.parse(store.getKv(key)!.value);
    delete previous.subagentPolicy;
    store.setKv(key, JSON.stringify(previous));
    const upgrade = roleUpdate(service, session.id);
    expect(upgrade.lines).toEqual([subagentGuidance("proactive")]);
    expect(roleUpdate(service, session.id).lines).toEqual(upgrade.lines);
    upgrade.told();
    for (const subagentMode of ["manual", "proactive"] as const) {
      service.config.updateSettings({ subagentMode });
      const next = roleUpdate(service, session.id);
      expect(next.lines).toEqual([subagentGuidance(subagentMode)]);
      next.told();
      expect(roleUpdate(service, session.id).lines).toEqual([]);
    }
    service.config.updateSettings({ subagentLimit: 1 });
    const changed = roleUpdate(service, session.id);
    expect(changed.lines).toEqual([subagentGuidance("proactive", 1)]);
    changed.told();
    expect(roleUpdate(service, session.id).lines).toEqual([]);
    const lead = store.createTask({ title: "管理", workspaceId: alpha.id, lead: true });
    store.updateTask(task.id, { managerTaskId: lead.id });
    expect(roleCard(service, session.id)).not.toContain("automatic: true");
    expect(roleUpdate(service, session.id).lines.join("")).toContain("主动协作指引已失效");
  });

  it("provides the child role in Codex developer instructions before the first message", async () => {
    const parent = await start(task.id);
    for (const automatic of [false, true]) {
      await service.runtime.startSession({ taskId: task.id, topicId: null, workspace: alpha, profileId: "p-ds", delegatedBy: { id: parent.id, report: true, automatic }, options: { permission: "read-only" } });
      const call = servers.fakes.get("p-ds")!.calls.filter(c => c.method === "thread/start").at(-1)!;
      const instructions = (call.params as { developerInstructions: string }).developerInstructions;
      expect(instructions).not.toContain("automatic: true");
      expect(instructions.includes("自动只读助手")).toBe(automatic);
    }
  });

  it.each([
    ["codex", "update_plan"], ["claude", "TaskCreate 和 TaskUpdate（旧版用 TodoWrite）"],
    ["dsh", "todo_write"], ["deepseek", "mcp__amo__session_update_plan"],
    ["pi", "session_update_plan"], ["antigravity", "原生计划工具（没有时用 AMO 工具 session_update_plan）"],
  ] as const)("lets %s decide when a chat checklist is useful", (runtime, tool) => {
    const subject = { taskId: task.id, topicId: null, workspaceId: alpha.id, kind: "main", runtime } as const;
    const card = roleCardFor(service, subject);
    expect(card).toContain("自主决定是否使用执行清单");
    expect(card).not.toContain("多步任务开始前");
    expect(card).toContain("仅在耗时较长、跨模块或有多个独立交付项时，可用");
    expect(card).toContain(tool);
    expect(card).toContain("阶段切换或结束时合并更新状态");
    expect(card).toContain("结束时标明实际完成情况");
    expect(card).toContain("简单或常规任务直接执行");
    expect(card).toContain("不为清单创建看板任务");
    expect(card).not.toContain("amo-plan");
    expect(card).toContain(TEST_DATA_GUIDANCE);
    expect(missingWorkGuidance(runtime, "smart", card)).toBe("");
    expect(missingWorkGuidance(runtime, "smart", planGuidance(runtime, "smart"))).toBe(TEST_DATA_GUIDANCE);
    expect(roleCardFor(service, { ...subject, kind: "sub" })).not.toContain("自主决定是否使用执行清单");
    expect(roleCardFor(service, { ...subject, runtime: "remote" })).not.toContain("自主决定是否使用执行清单");
    service.config.updateSettings({ executionPlanMode: "required" });
    const required = roleCardFor(service, subject);
    expect(required).toContain("多步任务开始前");
    expect(required).toContain(tool);
    expect(required).not.toContain("自主决定是否使用执行清单");
    service.config.updateSettings({ executionPlanMode: "off" });
    const off = roleCardFor(service, subject);
    expect(off).toContain("不使用对话执行清单");
    expect(off).not.toContain(tool);
    expect(off).toContain(TEST_DATA_GUIDANCE);
    expect(missingWorkGuidance(runtime, "off", off)).toBe("");
  });

  it("updates checklist instructions once per change and rejects invalid settings", async () => {
    expect(service.config.settings().executionPlanMode).toBe("smart");
    const session = await start(task.id);
    for (const mode of ["off", "required", "smart"] as const) {
      expect(service.config.updateSettings({ executionPlanMode: mode }).executionPlanMode).toBe(mode);
      expect(splitRoleUpdate(await send(session, "继续")).update).toContain(planGuidance("codex", mode));
      expect(roleUpdate(service, session.id).lines).toEqual([]);
      expect(() => service.config.updateSettings({ executionPlanMode: "unknown" })).toThrow("执行清单");
      expect(service.config.settings().executionPlanMode).toBe(mode);
    }
  });

  it("keeps isolation independent of engine, limits the two-input check to dynamic UI and avoids restore-only saves", () => {
    expect(TEST_DATA_GUIDANCE).not.toMatch(/Unity|PlayMode|Editor|PlayerPrefs/);
    for (const term of ["Figma", "隔离预览", "禁止在正式代码", "真实存档", "中断", "新增文件和差异", "测试资源引用", "强制覆盖", "固定值", "动态 UI", "两组不同输入", "正式绑定入口", "关闭重开", "列表复用", "独立子控件"]) expect(TEST_DATA_GUIDANCE).toContain(term);
    expect(guideText("collab")).toContain(TEST_DATA_GUIDANCE);
    expect(guideText("lead")).toContain(TEST_REVIEW_GUIDANCE);
    for (const term of ["实际渲染截图", "实际渲染截图或 GIF", "交互要真实操作", "不录屏", "修改前后对比", "先自己查看效果", "未验证项"]) expect(TEST_DATA_GUIDANCE).toContain(term);
    expect(TEST_REVIEW_GUIDANCE).toContain("不把视频设为验收条件");
    expect(TEST_DATA_GUIDANCE + TEST_REVIEW_GUIDANCE).not.toMatch(/附操作录屏|GIF 或视频|动图或录屏|视频给可打开/);
  });

  it("serves order instructions by stage without expanding other stages in the opening text or guide overview", () => {
    expect(botUnityInstruction(false)).toContain("execution.sparsePaths");
    expect(botUnityInstruction(true)).not.toContain("execution.sparsePaths");
    for (const leadTree of [true, false]) expect(botUnityInstruction(leadTree)).toContain('amo_guide({section:"unity-plan"})');
    expect(SHARED_UNITY_WORKER_INSTRUCTION).toContain('amo_guide({section:"unity-test"})');
    const overview = guideText();
    const opening = overview + botUnityInstruction(true) + SHARED_UNITY_WORKER_INSTRUCTION;
    const stages = {
      order: ["plane-requester", "completionCriteria", "testScope=dynamic-ui", "git --no-optional-locks"],
      "order-delivery": ["功能检查：", "acceptanceChecks", "outputIncludes", "needs-human"],
      "unity-plan": ["assemblies", "team_unity_verification(action=plan)", "fixturePaths", "混合仓库", "unityScope", "visualSteps", "alternatives"],
      "unity-editmode": ["UiPreview.Run", "ui.Click", "uiKit=", "OpenUIForm", "ui.Check", "samples", "finally"],
      "unity-test": ["禁止改写真实 PlayerPrefs", "-testPlatform EditMode", "-testPlatform PlayMode", "unityEditModeTest", "logicOnly=true", "AMO_UNITY_RUN_ID", "AMO_UNITY_RUN_READY", "AMO_UNITY_CHECK", "AMO_UNITY_RUN_COMPLETE", "playModeMethod"],
      "unity-visual": ["frame-index.tsv", "screenshots.json", "visualAudit", "videoRanges"],
      "unity-submit": ["unityPlayModeTest", "playModeCheckCount", "unityRequireFramework", "unityAdditionalTests", "unityReuse"],
      "unity-rework": ["newRepairPaths", "correct-repair-paths", "rework-entry"],
    } as const;
    for (const [section, terms] of Object.entries(stages)) {
      expect(overview).toContain(section);
      for (const term of terms) {
        expect(opening).not.toContain(term);
        expect(guideText(section)).toContain(term);
      }
      // The first term identifies each stage. Only cross-references should appear in other guides.
      for (const [other, [uniqueTerm]] of Object.entries(stages)) if (other !== section) expect(guideText(section)).not.toContain(uniqueTerm);
    }
    for (const section of ["unity-plan", "unity-test", "unity-submit"]) expect(guideText(section)).toContain("unityEditModeTest");
    expect(guideText("unity-test")).not.toContain("备份还原");
  });

  it("allows a direct lead request with context in new and retained execution threads", async () => {
    const session = await start(task.id);
    expect(roleCard(service, session.id)).toContain("你开一个主控吧");
    expect(guideText("tasks")).toContain("你开一个主控吧");
    const key = "role-stamp:" + session.id;
    const old = JSON.parse(store.getKv(key)!.value);
    delete old.leadRequest;
    store.setKv(key, JSON.stringify(old));
    expect(splitRoleUpdate(await send(session, "继续")).update).toContain("无需单独发送");
    expect(splitRoleUpdate(await send(session, "下一步")).update).toBeNull();
  });

  it("delivers isolation to a retained plain-project thread once, after a successful send", async () => {
    const session = await start(task.id);
    const key = "role-stamp:" + session.id;
    const old = JSON.parse(store.getKv(key)!.value);
    old.testIsolation = 4;
    store.setKv(key, JSON.stringify(old));
    expect(roleUpdate(service, session.id).lines).toEqual([TEST_DATA_GUIDANCE]);
    expect(splitRoleUpdate(await send(session, "继续")).update).toContain(TEST_DATA_GUIDANCE);
    expect(splitRoleUpdate(await send(session, "下一步")).update).toBeNull();
  });

  it("gives existing and new managers and workers the milestone reporting contract, once per role", async () => {
    const lead = store.createTask({ title: "汇报", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const manager = await startLeadFixture(service, lead, "p-ds");
    const worker = await service.tasks.addSession(store.createTask({ title: "试玩版", workspaceId: alpha.id, topicId: topic.id, managerTaskId: lead.id }).id, { profileId: "p-ds" });
    for (const [session, keyword] of [[worker, "mailbox_send({toTaskId"], [manager, "主动汇报"]] as const) {
      expect(roleCard(service, session.id)).toContain(keyword);
      recordRole(service, session.id);
      const key = "role-stamp:" + session.id;
      const old = JSON.parse(store.getKv(key)!.value);
      if (session.id === manager.id) old.managedReporting = "root";
      else delete old.managedReporting;
      store.setKv(key, JSON.stringify(old));
      const update = roleUpdate(service, session.id);
      expect(update.lines.join("")).toContain(keyword);
      if (session.id === manager.id) expect(update.lines.join("")).toContain("同一问题只说新增结论");
      expect(roleUpdate(service, session.id).lines).toEqual(update.lines);
      update.told();
      expect(roleUpdate(service, session.id).lines).toEqual([]);
    }
  });

  it("refreshes evidence and recovery guidance once for existing leads", async () => {
    const lead = store.createTask({ title: "核对证据", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const session = await startLeadFixture(service, lead, "p-ds");
    recordRole(service, session.id);
    const key = "role-stamp:" + session.id;
    const previous = JSON.parse(store.getKv(key)!.value);
    delete previous.evidenceReading;
    store.setKv(key, JSON.stringify(previous));
    const next = roleUpdate(service, session.id);
    expect(next.lines.join("")).toContain("按 missing 补齐证据");
    expect(next.lines.join("")).toContain("在既有权限内恢复");
    next.told();
    expect(roleUpdate(service, session.id).lines).toEqual([]);
  });

  it("supersedes previous recording instructions for an existing lead once, without changing the stored assignment", async () => {
    const description = "旧版派工要求附交互录屏";
    const lead = store.createTask({ title: "核对界面", workspaceId: alpha.id, topicId: topic.id, description, lead: true });
    const session = await startLeadFixture(service, lead, "p-ds");
    recordRole(service, session.id);
    const key = "role-stamp:" + session.id;
    store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), testIsolation: 4 }));
    const update = roleUpdate(service, session.id);
    expect(update.lines).toContain(TEST_DATA_GUIDANCE);
    expect(update.lines).toContain(TEST_REVIEW_GUIDANCE);
    expect(update.lines.join("")).toContain("不因缺视频退回");
    expect(roleUpdate(service, session.id).lines).toEqual(update.lines);
    update.told();
    expect(roleUpdate(service, session.id).lines).toEqual([]);
    expect(store.getTask(lead.id)?.description).toBe(description);
  });

  it.each([undefined, true])("updates Codex checklist guidance once after delivery (previous stamp %s)", async (previous) => {
    const session = await start(task.id);
    const key = "role-stamp:" + session.id;
    const old = JSON.parse(store.getKv(key)!.value);
    old.executionPlan = previous;
    store.setKv(key, JSON.stringify(old));
    expect(roleUpdate(service, session.id).lines).toContain(planGuidance("codex", "smart"));
    expect(splitRoleUpdate(await send(session, "继续")).update).toContain(planGuidance("codex", "smart"));
    expect(splitRoleUpdate(await send(session, "下一步")).update).toBeNull();
  });

  it("gives only the managed owner delivery instructions, including before the peer has a stored session", () => {
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const child = store.createTask({ title: "实现", workspaceId: alpha.id, topicId: topic.id, managerTaskId: lead.id });
    const draft = { taskId: child.id, workspaceId: alpha.id, topicId: null, kind: "main", runtime: "codex" } as const;
    setTaskExecutionPermission(store, child.id, "workspace-write");
    const owner = roleCardFor(service, draft);
    expect(owner).toContain("通知和询问回合不操作 Git");
    expect(owner).toContain("执行卡不能用 task_message 上报");
    expect(owner).toContain("自检通过留证后直接继续");
    expect(owner).toContain("仍由主控先验收该阶段");
    expect(owner).not.toContain("unity_editor_slot"); // A plain repository has no engine-specific playbook.
    const peer = roleCardFor(service, { ...draft, startedBy: "session-owner" });
    expect(peer).toContain("同卡只读助手");
    expect(peer).toContain("只读复核以下要求");
    expect(peer).toContain("update_plan");
    expect(roleCardFor(service, { ...draft, runtime: "pi", startedBy: "session-owner" })).not.toContain("session_update_plan");
    expect(peer).toContain("session-owner");
    expect(peer).not.toMatch(/task_submit_result|task_git|decision_request|session_start|unity_editor_slot/);
    const session = store.createSession({ ...draft, profileId: "p-ds", parentId: null, writer: "workbench", title: "只读复核", status: "idle", runtimeRef: null });
    store.setSessionStartedBy(session.id, "session-owner");
    expect(roleCard(service, session.id)).toContain(`（${session.id}，codex）`);
    setTaskExecutionPermission(store, child.id, "read-only");
    expect(roleCardFor(service, draft)).not.toMatch(/task_git|unity_editor_slot/);
  });

  it.each(["sparse", "full"] as const)("uses the frozen %s checkout for lead, worker and peer guidance after project settings change", async mode => {
    await service.internalPlugins.change("unity", { action: "disable" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: alpha.path, windowsHide: true, encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "baseline");
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    enableLeadTree(store, lead.id);
    writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: mode } } });
    service.taskPlans.worktrees.assignLeadTree(lead.id, alpha.id, git("rev-parse", "HEAD"));
    writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: mode === "sparse" ? "full" : "sparse" } } });
    const child = store.createTask({ title: "实现", workspaceId: alpha.id, topicId: topic.id, managerTaskId: lead.id });
    setTaskExecutionPermission(store, child.id, "workspace-write");
    const draft = { taskId: child.id, workspaceId: alpha.id, topicId: null, kind: "main", runtime: "codex" } as const;
    const dispatch = roleCardFor(service, { ...draft, taskId: lead.id });
    const owner = roleCardFor(service, draft);
    const peer = roleCardFor(service, { ...draft, startedBy: "owner" });
    for (const card of [dispatch, owner, peer]) {
      expect(card.includes("task_worktree_search")).toBe(mode === "sparse");
      expect(card.includes("task_worktree_preview")).toBe(mode === "sparse");
      expect(card).not.toMatch(/AMO_UNITY_RUN_ID|team_unity_verification|PlayMode/);
    }
    expect(dispatch.includes("requiredPaths")).toBe(mode === "sparse");
    expect(dispatch + peer).not.toContain("task_worktree_add_paths");
    expect(owner.includes("task_worktree_add_paths")).toBe(mode === "sparse");
    expect(workerGuidance(store, draft, owner)?.text ?? "").toBe("");
    if (mode === "sparse") {
      const checkout = (await service.taskPlans.worktrees.prepare(child.id))!;
      const input = { taskId: child.id, topicId: null, workspace: alpha, cwd: checkout.cwd, profileId: "p-ds" };
      const source = await service.runtime.startSession(input);
      const helper = await service.runtime.startSession({ ...input, managedPeer: { startedBy: source.id, reportTo: source.id }, options: { permission: "read-only" } });
      const calls = servers.fakes.get("p-ds")!.calls.filter(c => c.method === "thread/start");
      const prompt = (calls.at(-1)!.params as { developerInstructions: string }).developerInstructions;
      expect(prompt).toContain(SPARSE_PEER_RULE);
      expect(prompt).not.toContain("task_worktree_add_paths");
      // A stored worktree section from a version that didn't distinguish helpers must be replaced on resume.
      const key = botSessionPromptKey(helper.id);
      const previous = sessionWorktreeInstructions(store, child.id, checkout.cwd);
      expect(previous).toContain("task_worktree_add_paths");
      store.setKv(key, "保留角色\n\n" + previous);
      const restored = botSessionPrompt(store, helper.id)!;
      expect(restored).toContain("保留角色");
      expect(restored).toContain(SPARSE_PEER_RULE);
      expect(restored).toContain("task_worktree_preview");
      expect(restored).not.toContain("task_worktree_add_paths");
      store.setKv(key, restored);
      expect(botSessionPrompt(store, helper.id)).toBe(restored);
    }
    keepInPlace(store, child.id);
    expect(roleCardFor(service, draft)).not.toContain("task_worktree_add_paths");
  }, 15_000);

  it("sends sparse checkout instructions with the native thread even when Goal supplies the first input", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: alpha.path, windowsHide: true, stdio: "ignore" });
    git("init");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "baseline");
    for (const sparse of [true, false]) {
      const { session } = await service.tasks.createTask({ workspaceId: alpha.id, title: "检查执行目录", worktree: { sparse }, firstSession: { profileId: "p-ds" } });
      expect(session?.cwd).toBeTruthy();
      const call = servers.fakes.get("p-ds")!.calls.filter((c) => c.method === "thread/start").at(-1)!;
      const instructions = (call.params as { developerInstructions: string }).developerInstructions;
      expect(instructions).toContain("你在 AMO Studio 里的角色");
      expect(instructions.includes("task_worktree_add_paths")).toBe(sparse);
      expect(instructions).not.toContain("git sparse-checkout add");
      if (sparse) {
        const key = botSessionPromptKey(session!.id);
        const legacy = "保留角色\n\n" + SHARED_WORKTREE_INSTRUCTIONS + "\n\n独立稀疏工作树的任务目录为 E:/old\n用 git rev-parse 查根\n在该根目录用 git sparse-checkout add 追加\n\n保留技能";
        store.setKv(key, legacy);
        const restored = botSessionPrompt(store, session!.id)!;
        expect(restored).toContain("task_worktree_add_paths");
        expect(restored).not.toContain("git sparse-checkout add");
        expect(restored).not.toMatch(/team_unity_verification|Unity|PlayMode/);
        expect(restored).not.toContain("E:/old");
        expect(restored).not.toContain("项目读写、构建和验证只使用");
        expect(restored).toContain("保留角色");
        expect(restored).toContain("保留技能");
        expect(restored.split("工作树约束：")).toHaveLength(2);
        expect(store.getKv(key)?.value).toBe(legacy);
      }
    }
  });

  it("requires visible named reviews on Antigravity and delivers the rule once to existing threads", async () => {
    const card = roleCardFor(service, { taskId: task.id, topicId: null, workspaceId: alpha.id, kind: "main", runtime: "antigravity" });
    expect(card).toContain("使用 Codex 进行审核");
    expect(card).toContain("session_start 开可见的 AMO 子对话");
    expect(card).toContain("model 和 report: true，不填 route");
    expect(card).toContain("禁止自行通过命令行");
    expect(card).toContain("不得绕过或擅自换模型");
    const session = await start(task.id);
    const key = "role-stamp:" + session.id;
    const old = JSON.parse(store.getKv(key)!.value);
    delete old.amoDelegation;
    store.setKv(key, JSON.stringify(old));
    const change = roleUpdate(service, session.id);
    expect(change.lines.join("\n")).toContain("使用 Codex 进行审核");
    expect(roleUpdate(service, session.id).lines).toEqual(change.lines);
    change.told();
    expect(roleUpdate(service, session.id).lines).toEqual([]);
  });

  it("starts a Codex thread with the session's role card as developer instructions", async () => {
    await start(task.id);
    const call = servers.fakes.get("p-ds")!.calls.find((c) => c.method === "thread/start")!;
    const instructions = (call.params as { developerInstructions?: string }).developerInstructions;
    expect(instructions).toContain("你在 AMO Studio 里的角色：执行");
    expect(instructions?.match(/自主决定是否使用执行清单/g)).toHaveLength(1);
    expect(instructions?.match(/测试数据隔离/g)).toHaveLength(1);
    expect(instructions).toContain("update_plan");
    expect(instructions).toContain("任务：装甲车");
    expect(instructions).toContain("新会话");
  });

  it("pages pending tasks without injecting every title or duplicating a generated contract preview",async()=>{
    const description="负责人对照".repeat(70)+"最终条件";
    const rows=Array.from({length:22},(_,i)=>store.createTask({title:"待办工作"+i,workspaceId:alpha.id,topicId:topic.id,column:"todo",description}));
    const current=rows[0]!;
    const card=roleCardFor(service,{taskId:current.id,topicId:topic.id,workspaceId:alpha.id,kind:"main",runtime:"codex"});
    expect(card).toContain("board_list");
    expect(card).not.toContain("待办工作1");
    expect(card).toContain("负责人对照");
    const kickoff=service.taskPlans.startInstruction(current);
    expect(kickoff).not.toContain("负责人对照");
    expect(kickoff).toContain('section:"description"');
    const direct=description+"本人亲自指定的首句";
    expect(service.taskPlans.startInstruction({...current,firstMessage:direct})).toBe(direct);
    const tools=amoToolsFor(service,null);
    const get=tools.find(t=>t.name==="task_get")!;
    expect(JSON.parse((await get.run({taskId:current.id,section:"description"})).content[0]!.text).description).toBe(description);
    const list=tools.find(t=>t.name==="board_list")!;
    const filter={column:"todo",topic:topic.id};
    expect(JSON.parse((await list.run(filter)).content[0]!.text).tasks).toHaveLength(22);
    const one=JSON.parse((await list.run({...filter,offset:0})).content[0]!.text);
    expect(one).toMatchObject({nextOffset:20,total:22});
    const next={...filter,offset:one.nextOffset,revision:one.revision};
    const two=JSON.parse((await list.run(next)).content[0]!.text);
    expect([...one.tasks,...two.tasks].map(t=>t.id).sort()).toEqual(rows.map(t=>t.id).sort());
    expect((await list.run({...next,column:"doing"})).isError).toBe(true);
    store.updateTask(current.id,{column:"doing"});
    expect((await list.run(next)).isError).toBe(true);
  });

  it("keeps short task descriptions readable and retrieves a long contract by itself", async () => {
    const subject = { taskId: task.id, topicId: null, workspaceId: alpha.id, kind: "main", runtime: "codex" } as const;
    store.updateTask(task.id, { description: "需求\n尾要求" });
    const full = roleCardFor(service, subject);
    expect(full).toContain("\n> 尾要求\n");
    expect(full).not.toContain("task_get");

    const description = `${"需求".repeat(TASK_DESCRIPTION_MAX / 2)}\n更多要求`;
    store.updateTask(task.id, { description });
    const preview = roleCardFor(service, subject);
    expect(preview).toContain("任务说明预览（已截断）");
    expect(preview).toContain(`task_get({taskId:"${task.id}",section:"description"})`);
    expect(preview).not.toContain("更多要求");
    const get = amoToolsFor(service, null).find((t) => t.name === "task_get")!;
    expect(JSON.parse((await get.run({ taskId: task.id, section: "description" })).content[0]!.text)).toEqual({ id: task.id, title: task.title, description });
  });

  it("tells the session what changed with its next message, once", async () => {
    const session = await start(task.id);
    expect(splitRoleUpdate(await send(session, "继续")).update).toBeNull();

    // Referenced on a topic's canvas: the card says so, and the next message too.
    reference(topic.id, task.id);
    expect(roleCard(service, session.id)).toContain("也被引用在专题「迁移」");
    const referenced = splitRoleUpdate(await send(session, "接着做"));
    expect(referenced.text).toBe("接着做");
    expect(referenced.update).toContain("任务被引用到了专题「迁移」");
    expect(splitRoleUpdate(await send(session, "再来")).update).toBeNull();

    // Moved into the topic, marked 主控 by an older Host, described: the changes it can still hear in one note.
    service.tasks.updateTask(task.id, { topicId: topic.id });
    // Simulate a role persisted by an older Host; the current API requires a Bot appointment instead (2026-11-28).
    store.updateTask(task.id, { lead: true, description: "迁移装甲车的数据表" });
    // The old thread cannot continue without a current Bot term. The role update itself remains available.
    await expect(send(session, "看看")).rejects.toThrow(/主控需要任命机器人/);
    const update = roleUpdate(service, session.id).lines.join("\n");
    // Without a Bot term the mark alone makes no session a 主控 (core/role.ts), so it is not told it became one.
    expect(update).not.toContain("你现在是「主控」");
    expect(update).toContain("任务现在在专题「迁移」");
    expect(update).toContain("任务说明改成了：迁移装甲车的数据表");
    expect(update).not.toContain("不再在");
    expect(update).toContain("amo_whoami");
  });

  it("does not tell a session the 说明 it wrote itself, but still tells its other changes and the task's other sessions", async () => {
    const writer = await start(task.id);
    const other = await start(task.id, "另一个");
    reference(topic.id, task.id);
    service.tasks.updateTask(task.id, { description: "合入策划分支" });
    noteOwnDescription(service, writer.id);
    const own = splitRoleUpdate(await send(writer, "提交吧")).update!;
    expect(own).toContain("任务被引用到了专题「迁移」");
    expect(own).not.toContain("任务说明");
    expect(splitRoleUpdate(await send(other, "继续")).update).toContain("任务说明改成了：合入策划分支");
  });

  it("only notes a session it never told (one from before), without a note", async () => {
    const session = await start(task.id);
    store.setKv(`role-stamp:${session.id}`, "");
    service.tasks.updateTask(task.id, { description: "新说明" });
    expect(splitRoleUpdate(await send(session, "一")).update).toBeNull();
    service.tasks.updateTask(task.id, { description: "再改" });
    expect(splitRoleUpdate(await send(session, "二")).update).toContain("任务说明改成了：再改");
  });

  it("does not grant management through canvas references", async () => {
    const lead = store.createTask({ title: "迁移主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
    const leadSession = await startLeadFixture(service, lead, "p-ds");
    expect(() => service.relays.send(leadSession.id, { taskId: task.id, text: "x" })).toThrow(/不在你的管理范围/);
    reference(topic.id, task.id);
    expect(() => service.relays.send(leadSession.id, { taskId: task.id, text: "先做数据" })).toThrow(/不在你的管理范围/);
  });

  it("gives the selected read-only local session management tools only within its task tree", async () => {
    const lead = store.createTask({ title: "本地主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const child = store.createTask({ title: "执行任务", workspaceId: alpha.id, topicId: topic.id, managerTaskId: lead.id });
    store.updateTask(task.id, { topicId: topic.id });
    const session = await start(lead.id);
    const thread = servers.fakes.get("p-ds")!.calls.find((entry) => entry.method === "thread/start");
    expect(thread?.params).toMatchObject({
      sandbox: "read-only",
      developerInstructions: expect.stringContaining("你在 AMO Studio 里的角色：主控"),
    });
    expect(session.botLeadTerm).toBeUndefined();
    expect(isLocalLeadSession(store, session)).toBe(true);
    expect(managesTask(service, session.id, child.id)).toBe(true);
    expect(managesTask(service, session.id, task.id)).toBe(false);
    const tools = () => amoToolsFor(service, { sessionId: session.id });
    expect(tools().find((tool) => tool.name === "task_plan_propose")?.autoApprove).toBe(true);
    expect(tools().some((tool) => tool.name === "session_start")).toBe(false);
    await expect(service.sessions.startPeer(session.id, { text: "尝试开执行会话", route: "fallback" })).rejects.toThrow(/主控的本地文件只读/);

    store.setKv("sessions.inbox.paused", JSON.stringify([session.id]));
    expect(isLocalLeadSession(store, session)).toBe(false);
    expect(isLocalLeadSession(store, session, { allowPaused: true })).toBe(true);
    expect(roleCard(service, session.id)).toContain("你在 AMO Studio 里的角色：主控");
    expect(tools().every((tool) => tool.readOnly)).toBe(true);
    store.deleteKv(`codex-lead-readonly:${session.id}`);
    expect(isLocalLeadSession(store, session, { allowPaused: true })).toBe(false);
  });

  it("registers a cold local lead's tools only during an explicit work resume and preserves pauses on failure or a later stop", async () => {
    const lead = store.createTask({ title: "暂停后继续", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const session = await start(lead.id);
    await until(() => store.getSession(session.id)?.status === "idle");
    const { inbox } = service.sessions;
    inbox.pause(session.id);
    const tools = () => amoToolsFor(service, { sessionId: session.id });
    const send = vi.spyOn(service.runtime, "sendMessage");
    try {
      for (const purpose of ["inquiry", "notification"] as const) {
        send.mockImplementationOnce(async () => {
          expect(tools().every(tool => tool.readOnly)).toBe(true);
          return { mode: "start" };
        });
        await service.sessions.sendMessage(session.id, "只问状态", [], [], { fromPerson: true, purpose });
        expect(inbox.isPaused(session.id)).toBe(true);
      }
      const work = () => service.sessions.sendMessage(session.id, "继续", [], [], { fromPerson: true, purpose: "work" });
      let registered: ReturnType<typeof tools> = [];
      send.mockImplementationOnce(async () => {
        registered = tools();
        expect(registered.some(tool => tool.name === "task_message")).toBe(true);
        expect(registered.some(tool => tool.name === "session_start")).toBe(false);
        expect((await registered.find(tool => tool.name === "task_describe")!.run({ description: "不能提前写入" })).isError).toBe(true);
        throw new Error("模拟恢复失败");
      });
      await expect(work()).rejects.toThrow(/模拟恢复失败/);
      expect(inbox.isPaused(session.id)).toBe(true);
      expect(tools().every(tool => tool.readOnly)).toBe(true);
      send.mockImplementationOnce(async () => {
        inbox.pause(session.id);
        expect(tools().every(tool => tool.readOnly)).toBe(true);
        return { mode: "start" };
      });
      await work();
      expect(inbox.isPaused(session.id)).toBe(true);
      send.mockImplementationOnce(async () => { registered = tools(); return { mode: "start" }; });
      await work();
      expect(inbox.isPaused(session.id)).toBe(false);
      expect((await registered.find(tool => tool.name === "task_describe")!.run({ description: "恢复后补验" })).isError).toBeUndefined();
      expect(store.getTask(lead.id)?.description).toBe("恢复后补验");
    } finally { send.mockRestore(); }
  });

  it("keeps fixed Claude tools registered for manual resume without allowing work while paused", async () => {
    const lead = store.createTask({ title: "Claude 主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const session = store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "claude",
      profileId: "claude-local", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: "native-claude-session", options: { permission: "plan" } });
    store.setKv("sessions.inbox.paused", JSON.stringify([session.id]));
    const tools = amoToolsFor(service, { sessionId: session.id });
    const describe = tools.find((tool) => tool.name === "task_describe");
    expect(describe?.autoApprove).toBe(true);
    const args = { description: "分工目标" };
    expect((await describe?.run(args))?.isError).toBe(true);
    store.deleteKv("sessions.inbox.paused");
    expect((await describe?.run(args))?.isError).toBeUndefined();
    expect(store.getTask(lead.id)?.description).toBe(args.description);
  });

  it("ignores retired sub-session notes and notifies running leads on runtime switch", async () => {
    store.setKv("settings:subsession-notes", JSON.stringify([{ profileId: "p-ds", model: "ds-model", note: "手动选型参考" }]));
    service.config.updateSettings({
      routingConfig: {
        behaviors: [
          { id: "beh-quick", key: "quick", name: "快速取证", description: "核对目录" },
          { id: "beh-code", key: "code", name: "常规开发", description: "写代码" },
        ],
        groups: [
          { id: "grp-a", name: "组 A", lanes: [{ id: "l1", profileId: "p-ds", model: "ds-model", isFallback: true, behaviorIds: ["beh-quick"] }] },
          { id: "grp-b", name: "组 B", lanes: [{ id: "l2", profileId: "p-ds", model: "ds-model", isFallback: true, behaviorIds: ["beh-code"] }] },
        ],
        defaultGroupId: "grp-a",
      },
    });
    const lead = store.createTask({ title: "切组主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
    const session = await start(lead.id);
    const card = roleCard(service, session.id);
    expect(card).toContain("主控派工组「组 A」已启用");
    expect(card).toContain('route: "quick"');
    expect(card).not.toContain("人写的模型用法");
    expect(splitRoleUpdate(await send(session, "未切组")).update).toBeNull();

    service.tasks.updateTask(lead.id, { routingGroupId: "grp-b" });
    const switched = splitRoleUpdate(await send(session, "已切到组 B"));
    expect(switched.update).toContain("主控派工组已变更为「组 B」");
    expect(switched.update).toContain('"code"（常规开发）');
    expect(splitRoleUpdate(await send(session, "再次发送")).update).toBeNull();

    service.config.updateSettings({ routingConfig: { behaviors: [], groups: [], defaultGroupId: null } });
    const disabled = splitRoleUpdate(await send(session, "停用派工组"));
    expect(disabled.update).toContain("主控派工组「组 B」已停用");
    expect(roleCard(service, session.id)).not.toContain("手动选型参考");
  });
});
