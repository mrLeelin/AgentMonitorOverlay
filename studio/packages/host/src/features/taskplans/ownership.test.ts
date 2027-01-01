import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, PlannedTask, Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { enableLeadTree, keepInPlace } from "../../store/lead-tree.js";
import { Store } from "../../store/store.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { roleCardFor } from "../guide/role.js";
import { findOverlappingPaths, normalizeOwnedPaths, pathsOverlap } from "./ownership.js";

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
];

const git = (cwd: string, ...args: string[]) => execFileSync(
  "git",
  ["-c", "user.name=AMO test", "-c", "user.email=ownership@example.com", "-c", "commit.gpgsign=false", ...args],
  { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
).trim();

const initRepo = (path: string) => {
  git(path, "init", "-q");
  git(path, "commit", "-q", "--allow-empty", "-m", "base");
  return git(path, "rev-parse", "HEAD");
};

describe("task plan ownership & phase validation", () => {
  describe("path normalization and overlap detection", () => {
    it("normalizes slashes, leading ./, trailing glob suffixes, and preserves spaces in folder names", () => {
      expect(normalizeOwnedPaths([
        ".\\Assets\\Tests\\PlayMode\\StealLifecycle/**",
        "./Assets/Tests/PlayMode/StealLifecycle/",
        "Assets/Plugins/Easy Save 3/*",
      ])).toEqual([
        "Assets/Plugins/Easy Save 3",
        "Assets/Tests/PlayMode/StealLifecycle",
      ]);
      expect(normalizeOwnedPaths([])).toBeUndefined();
      expect(normalizeOwnedPaths(undefined)).toBeUndefined();
    });

    it("rejects absolute paths, parent traversals, git metadata, and internal wildcards", () => {
      expect(() => normalizeOwnedPaths(["/Assets/Tests"])).toThrow(/项目相对路径/);
      expect(() => normalizeOwnedPaths(["C:/Assets/Tests"])).toThrow(/字面文件或目录路径/);
      expect(() => normalizeOwnedPaths(["Assets/../Other"])).toThrow(/字面文件或目录路径/);
      expect(() => normalizeOwnedPaths([".git/config"])).toThrow(/字面文件或目录路径/);
      expect(() => normalizeOwnedPaths(["Assets/*/StealWorld.cs"])).toThrow(/字面文件或目录路径/);
    });

    it("detects exact, nested, case-insensitive, and Unity .meta overlaps without prefix false positives", () => {
      expect(pathsOverlap("Assets/Hotfix/StealWorld.cs", "assets/hotfix/stealworld.cs")).toBe(true);
      expect(pathsOverlap("Assets/Tests/PlayMode/StealLifecycle", "Assets/Tests/PlayMode/StealLifecycle/Foo.cs")).toBe(true);
      expect(pathsOverlap("Assets/Hotfix/StealWorld.cs", "Assets/Hotfix/StealWorld.cs.meta")).toBe(true);
      expect(pathsOverlap("Assets/Tests/StealLifecycle", "Assets/Tests/StealLifecycle.meta")).toBe(true);
      expect(pathsOverlap("Assets/Tests/StealLifecycle/A.cs", "Assets/Tests/StealLifecycle.meta")).toBe(true);

      expect(pathsOverlap("Assets/Hotfix/StealWorld.cs", "Assets/Hotfix/StealWorldHelper.cs")).toBe(false);
      expect(pathsOverlap("Assets/Tests/Steal", "Assets/Tests/StealLifecycle")).toBe(false);
      expect(pathsOverlap("Assets/Tests/StealLifecycle", "Assets/Tests/StealInteraction")).toBe(false);
      expect(pathsOverlap("Assets/Foo.meta", "Assets/Bar.meta")).toBe(false);
      expect(findOverlappingPaths(["Assets/A", "Assets/B.cs"], ["Assets/B.cs.meta", "Assets/C"])).toEqual(["Assets/B.cs ↔ Assets/B.cs.meta"]);
    });
  });

  describe("propose validation, shared tree concurrency, and role card injection", () => {
    let root: string;
    let store: Store;
    let servers: FakeServers;
    let service: HostService;
    let alpha: Workspace;
    let beta: Workspace;
    let topic: Topic;
    let leadTask: Task;
    let leadSession: Session;

    const addTurn = (sessionId: string, id: string) =>
      store.appendItem({ id, sessionId, createdAt: new Date().toISOString(), type: "turn", turnId: id, state: "running", startedAt: new Date().toISOString() });

    // An automatic permission grant is restricted to one project. Check directory ownership separately
    // on a confirmed legacy proposal, without transferring the lead's grant to another workspace.
    const confirmPaths = (id: string, tasks: PlannedTask[]) => {
      store.putTaskPlan({ id, topicId: topic.id, fromTaskId: leadTask.id, fromSessionId: leadSession.id, state: "open",
        createdAt: new Date().toISOString(), decidedAt: null, summary: "跨项目路径核对", tasks });
      return service.taskPlans.accept(id, { run: false });
    };

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "amo-studio-test-ownership-"));
      store = new Store(join(root, "studio.db"));
      servers = new FakeServers(PROFILES);
      service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
      for (const name of ["alpha", "beta"]) mkdirSync(join(root, name));
      alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
      beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
      topic = service.topics.createTopic({ title: "Steal 验收" });
      leadTask = store.createTask({ title: "Steal 总主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
      leadSession = bindLeadFixture(service, store.createSession({
        taskId: leadTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds",
        workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: `thr-${leadTask.id}`,
      }));
      addTurn(leadSession.id, "lead-turn-1");
      vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
    });

    afterEach(async () => {
      service.taskPlans.stop();
      await service.taskPlans.startReady();
      vi.restoreAllMocks();
      await servers.close();
      store.close();
      removeTempDir(root);
    });

    it("keeps the explicit binding requirement through dispatch without guessing from titles or paths", async () => {
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "无效范围", tasks: [{ title: "文档", testScope: "anything" }],
      })).rejects.toThrow(/testScope/);
      const plan = await service.taskPlans.propose(leadSession.id, {
        summary: "奖励显示", tasks: [
          { key: "fix", title: "奖励展示", permission: "workspace-write", testScope: "dynamic-ui" },
          { key: "doc", title: "UI 奖励图标文档", permission: "read-only" },
        ],
      });
      const id = plan.created!.find(row => row.key === "fix")!.taskId;
      expect(taskOwnership(store, id)).toEqual({ testScope: "dynamic-ui" });
      const get = amoToolsFor(service, { sessionId: leadSession.id }).find(tool => tool.name === "task_get")!;
      expect(JSON.parse((await get.run({ taskId: id })).content[0]!.text)).toMatchObject({ testScope: "dynamic-ui" });
      expect(taskOwnership(store, plan.created!.find(row => row.key === "doc")!.taskId)).toBeUndefined();
      const card = roleCardFor(service, { taskId: id, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "codex" });
      for (const word of ["testScope=dynamic-ui", "testEvidence", "binding.samples", "diffReview", "unverified"]) expect(card).toContain(word);
      expect(card).not.toContain("unity_editor_slot");
    });

    it("enforces per-card phase and permission consistency", async () => {
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "review 带写入路径",
        tasks: [{ key: "F", title: "独立复核", phase: "review", ownedPaths: ["Doc/ai/report.md"] }],
      })).rejects.toThrow(/只读复核阶段（review），不能声明写入路径/);

      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "review 带可写权限",
        tasks: [{ key: "F", title: "独立复核", phase: "review", permission: "workspace-write" }],
      })).rejects.toThrow(/派工权限应为 read-only/);

      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "可写阶段漏设写权限",
        tasks: [{ key: "B", title: "生命周期测试", phase: "test-only", ownedPaths: ["Assets/Tests/StealLifecycle"] }],
      })).rejects.toThrow(/派工权限为 read-only/);

      const reviewPlan = await service.taskPlans.propose(leadSession.id, {
        summary: "合法只读复核",
        tasks: [{ key: "F", title: "独立复核", phase: "review" }],
      });
      const reviewTaskId = reviewPlan.created![0]!.taskId;
      expect(taskOwnership(store, reviewTaskId)).toEqual({ phase: "review" });
      const card = roleCardFor(service, { taskId: reviewTaskId, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "codex" });
      expect(card).toContain("只读复核（review）");
      expect(card).toContain("本任务只读，不修改本地文件");
      for (const word of ["只补查缺口", "decision_request", "卡外的运行验证缺口写入 verification", "本卡明确要求的实测不得省略"]) expect(card).toContain(word);
    });

    it("allows parallel disjoint test-only cards in a shared tree, blocks overlapping parallel writes, and allows ordered or transitive dependencies", async () => {
      const base = initRepo(alpha.path);
      enableLeadTree(store, leadTask.id);
      service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);

      // Lead role card includes the structured phase/ownedPaths dispatch guidance.
      const leadCard = roleCardFor(service, { taskId: leadTask.id, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "codex" });
      expect(leadCard).toContain("ownedPaths");
      expect(leadCard).toContain("test-only");

      // Overlapping parallel writes are refused.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "并行改同一生产文件",
        tasks: [
          { key: "B", title: "生命周期修复", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs", "Assets/Tests/StealLifecycle"] },
          { key: "C", title: "交互修复", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs", "Assets/Tests/StealInteraction"] },
        ],
      })).rejects.toThrow(/写入路径重叠：Assets\/Hotfix\/StealWorld\.cs/);

      // Partial declaration in parallel is refused so the undeclared card cannot silently collide.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "一张声明一张裸奔",
        tasks: [
          { key: "B", title: "生命周期", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/StealLifecycle"] },
          { key: "C", title: "交互", permission: "workspace-write" },
        ],
      })).rejects.toThrow(/未声明 ownedPaths/);

      // Structured phase on parallel cards without ownedPaths is refused.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "有 phase 无 ownedPaths",
        tasks: [
          { key: "B", title: "生命周期", phase: "test-only", permission: "workspace-write" },
          { key: "C", title: "交互", phase: "test-only", permission: "workspace-write" },
        ],
      })).rejects.toThrow(/须同时声明互不重叠的 ownedPaths/);

      // Disjoint parallel test-only cards + transitive dependent prod-fix are accepted.
      const proposeTool = amoToolsFor(service, { sessionId: leadSession.id }).find((t) => t.name === "task_plan_propose")!;
      const response = await proposeTool.run({
        summary: "底座先行，测试并行，整合收口",
        operationKey: "steal-split-v1",
        tasks: [
          { key: "A2", title: "公共底座", phase: "scaffold", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealCommon/**"] },
          { key: "B", title: "生命周期测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealLifecycle/**"], dependsOn: ["A2"] },
          { key: "C", title: "交互测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealInteraction/**"], dependsOn: ["A2"] },
          { key: "D", title: "结算测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealSettlement/**"], dependsOn: ["A2"] },
          { key: "E", title: "整合测试", phase: "impl", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealCommon", "Assets/Tests/PlayMode/StealIntegrated"], dependsOn: ["B", "C", "D"] },
        ],
      });
      expect(response.isError).toBeUndefined();
      const body = JSON.parse(response.content[0]!.text) as { created: Array<{ key: string; taskId: string }>; assignments: Array<{ key: string; phase?: string; ownedPaths?: string[] }> };
      expect(body.assignments).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: "A2", phase: "scaffold", ownedPaths: ["Assets/Tests/PlayMode/StealCommon"] }),
        expect.objectContaining({ key: "B", phase: "test-only", testScope: "isolated", ownedPaths: ["Assets/Tests/PlayMode/StealLifecycle"] }),
        expect.objectContaining({ key: "C", phase: "test-only", ownedPaths: ["Assets/Tests/PlayMode/StealInteraction"] }),
      ]));

      const bTaskId = body.created.find((item) => item.key === "B")!.taskId;
      const bCard = roleCardFor(service, { taskId: bTaskId, topicId: topic.id, workspaceId: alpha.id, kind: "main", runtime: "codex" });
      expect(bCard).toContain("专项测试（test-only）");
      expect(bCard).toContain("testScope=isolated");
      expect(bCard).toContain("Assets/Tests/PlayMode/StealLifecycle");
      expect(bCard).toContain("禁止修改范围外文件");

      // Idempotent retry with the same operationKey must still succeed and not self-conflict.
      const retry = await proposeTool.run({
        summary: "底座先行，测试并行，整合收口",
        operationKey: "steal-split-v1",
        tasks: [
          { key: "A2", title: "公共底座", phase: "scaffold", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealCommon/**"] },
          { key: "B", title: "生命周期测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealLifecycle/**"], dependsOn: ["A2"] },
          { key: "C", title: "交互测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealInteraction/**"], dependsOn: ["A2"] },
          { key: "D", title: "结算测试", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealSettlement/**"], dependsOn: ["A2"] },
          { key: "E", title: "整合测试", phase: "impl", permission: "workspace-write", ownedPaths: ["Assets/Tests/PlayMode/StealCommon", "Assets/Tests/PlayMode/StealIntegrated"], dependsOn: ["B", "C", "D"] },
        ],
      });
      expect(retry.isError).toBeUndefined();
      expect(JSON.parse(retry.content[0]!.text).created).toEqual(body.created);
    }, 20_000);

    it("detects cross-batch write conflicts with unfinished tasks and clears them once ordered or done", async () => {
      const base = initRepo(alpha.path);
      enableLeadTree(store, leadTask.id);
      service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);

      const first = await service.taskPlans.propose(leadSession.id, {
        summary: "先派 B",
        operationKey: "wave-1",
        tasks: [{ key: "B", title: "修 StealWorld 生命周期", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs"] }],
      });
      const bId = first.created![0]!.taskId;
      addTurn(leadSession.id, "lead-turn-2");

      // Unordered overlapping card in wave 2 is rejected.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "波次2重叠",
        operationKey: "wave-2-conflict",
        tasks: [{ key: "C", title: "修 StealWorld 交互", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs"] }],
      })).rejects.toThrow(new RegExp(`与同目录未完成任务.*${bId}.*写入路径重叠`));

      // Unordered card without ownedPaths is also rejected while B has active ownedPaths.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "波次2裸奔",
        operationKey: "wave-2-undeclared",
        tasks: [{ key: "C", title: "不声明路径", permission: "workspace-write" }],
      })).rejects.toThrow(/未声明 ownedPaths/);

      // Disjoint path in wave 2 is allowed in parallel.
      const disjoint = await service.taskPlans.propose(leadSession.id, {
        summary: "波次2不重叠并行",
        operationKey: "wave-2-disjoint",
        tasks: [{ key: "D", title: "独立测试目录", phase: "test-only", permission: "workspace-write", ownedPaths: ["Assets/Tests/StealSettlement"] }],
      });
      expect(disjoint.state).toBe("accepted");

      // Ordering wave 2 after B via dependsOn allows editing StealWorld.cs.
      const ordered = await service.taskPlans.propose(leadSession.id, {
        summary: "波次2串行",
        operationKey: "wave-2-ordered",
        tasks: [{ key: "C", title: "修 StealWorld 交互", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs"], dependsOn: [bId] }],
      });
      expect(ordered.state).toBe("accepted");

      // Once B and C are marked done, a new wave can write StealWorld.cs without depending on them.
      store.updateTask(bId, { column: "done" });
      store.updateTask(ordered.created![0]!.taskId, { column: "done" });
      const afterDone = await service.taskPlans.propose(leadSession.id, {
        summary: "完成后再派",
        operationKey: "wave-3-after-done",
        tasks: [{ key: "F", title: "后续修整", phase: "prod-fix", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/StealWorld.cs"] }],
      });
      expect(afterDone.state).toBe("accepted");
    }, 20_000);

    it("does not flag separate projects or dedicated per-card worktrees, and stays backward-compatible with legacy proposals", async () => {
      const base = initRepo(alpha.path);
      initRepo(beta.path);
      // Put beta in scope so the lead may dispatch there.
      store.createTask({ title: "beta 现有卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });

      // Dedicated per-card worktrees (no shared lead tree) can write the same path in parallel.
      const dedicated = await service.taskPlans.propose(leadSession.id, {
        summary: "独立 worktree 并行",
        operationKey: "separate-worktrees",
        tasks: [
          { key: "A", title: "独立树 A", phase: "impl", permission: "workspace-write", ownedPaths: ["src/shared.ts"], execution: { kind: "worktree", baseCommit: base } },
          { key: "B", title: "独立树 B", phase: "impl", permission: "workspace-write", ownedPaths: ["src/shared.ts"], execution: { kind: "worktree", baseCommit: base } },
        ],
      });
      expect(dedicated.state).toBe("accepted");

      // The same relative path in different projects passes the ownership check, but a new automatic
      // cross-project grant must be refused and leave no half-created tasks.
      const count = store.listTasks().length;
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "跨项目同相对路径",
        operationKey: "cross-project",
        tasks: [
          { key: "A", title: "alpha 改", project: "alpha", phase: "impl", permission: "workspace-write", ownedPaths: ["src/index.ts"] },
          { key: "B", title: "beta 改", project: "beta", phase: "impl", permission: "workspace-write", ownedPaths: ["src/index.ts"] },
        ],
      })).rejects.toThrow(/当前任务不在本人授权的本地任务范围内/);
      expect(store.listTasks()).toHaveLength(count);
      const crossProject = await confirmPaths("legacy-cross-project", [alpha, beta].map(ws => ({
        key: ws.name, title: ws.name + " 改", workspaceId: ws.id, phase: "impl", executionPermission: "workspace-write", ownedPaths: ["src/index.ts"], dependsOn: [],
      })));
      expect(crossProject.state).toBe("accepted");

      // Legacy parallel writable cards with neither phase nor ownedPaths stay accepted when no active card owns paths in the same directory.
      store.updateTask(crossProject.created![0]!.taskId, { column: "done" });
      store.updateTask(crossProject.created![1]!.taskId, { column: "done" });
      const legacy = await service.taskPlans.propose(leadSession.id, {
        summary: "旧式并行",
        operationKey: "legacy-parallel",
        tasks: [
          { key: "L1", title: "旧卡 1", permission: "workspace-write" },
          { key: "L2", title: "旧卡 2", permission: "workspace-write" },
        ],
      });
      expect(legacy.state).toBe("accepted");

      // A new ownedPaths card must not run in parallel with an unfinished undeclared writable card in the same directory.
      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "新卡撞上已有裸奔写卡",
        operationKey: "owned-after-legacy",
        tasks: [{ key: "N1", title: "声明路径卡", phase: "impl", permission: "workspace-write", ownedPaths: ["src/index.ts"] }],
      })).rejects.toThrow(/未声明写入路径 ownedPaths/);
    }, 20_000);

    it("distinguishes keptInPlace and leadHomeInPlace tasks from shared lead trees", async () => {
      initRepo(alpha.path);
      enableLeadTree(store, leadTask.id, true);

      // Home project stays in place: collides with another in-place task in the same project, not a shared tree.
      const existingInProject = store.createTask({ title: "项目内已有可写卡", workspaceId: alpha.id, topicId: topic.id });
      service.store.setKv(`task.execution-permission:${existingInProject.id}`, "workspace-write");
      service.store.setKv(`task.ownership:${existingInProject.id}`, JSON.stringify({ phase: "impl", ownedPaths: ["Assets/Hotfix/Home.cs"] }));

      await expect(service.taskPlans.propose(leadSession.id, {
        summary: "主控原目录与项目内已有任务冲突",
        operationKey: "home-in-place-conflict",
        tasks: [{ key: "H1", title: "同目录改 Home.cs", phase: "impl", permission: "workspace-write", ownedPaths: ["Assets/Hotfix/Home.cs"] }],
      })).rejects.toThrow(/写入路径重叠：Assets\/Hotfix\/Home\.cs/);

      // A keptInPlace task under a shared-tree project stays in the project folder and does not collide with the shared tree.
      const betaBase = initRepo(beta.path);
      const oldBeta = store.createTask({ title: "留在原目录的旧卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
      keepInPlace(store, oldBeta.id);
      service.store.setKv(`task.execution-permission:${oldBeta.id}`, "workspace-write");
      service.store.setKv(`task.ownership:${oldBeta.id}`, JSON.stringify({ phase: "impl", ownedPaths: ["Assets/Hotfix/Beta.cs"] }));
      service.taskPlans.worktrees.assignLeadTree(leadTask.id, beta.id, betaBase);

      const inSharedTree = await confirmPaths("kept-in-place-no-false-conflict", [
        { key: "B1", title: "共享树改 Beta.cs", workspaceId: beta.id, phase: "impl", executionPermission: "workspace-write", ownedPaths: ["Assets/Hotfix/Beta.cs"], dependsOn: [] },
      ]);
      expect(inSharedTree.state).toBe("accepted");
    }, 20_000);
  });
});
