import { EventEmitter } from "node:events";
import { registerGuide } from "../../core/verification-guides.js";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { RuntimeRouter } from "../../host-runtimes.js";
import { type RuntimeEvents, type SessionRuntimeApi } from "../../runtime/runtime.js";
import { Store } from "../../store/store.js";
import { DIRECT_WORKTREE_PREFIX, releaseDirectWorktree, replaceWorktreeInstructions, sessionWorktreeInstructions, worktreeId, type DirectWorktree } from "./registry.js";

describe("session shared-worktree instructions", () => {
  let store: Store | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
    store = undefined;
  });

  function recordSparseTask(): DirectWorktree {
    const projectPath = join(process.cwd(), "project-fixture");
    const directory = join(process.cwd(), "checkout-fixture");
    const cwd = join(directory, "worktree");
    const record: DirectWorktree = {
      checkout: cwd, directory, cwd, sparse: true,
      workspaceId: "workspace", projectPath, projectName: "Fixture", taskId: "task", kind: "task",
    };
    store = new Store(":memory:");
    store.setKv(DIRECT_WORKTREE_PREFIX + worktreeId(cwd), JSON.stringify(record));
    return record;
  }

  it("gives ordinary and taskless sessions the shared worktree rule and requires confirmation when blocked", () => {
    const record = recordSparseTask();
    const ordinary = sessionWorktreeInstructions(store!, "task", record.projectPath);
    expect(sessionWorktreeInstructions(store!, null)).toBe(ordinary);
    expect(ordinary).toContain("只使用 AMO 为本会话分配的共享工作树");
    expect(ordinary).toContain("向用户说明卡点并等待确认");
    expect(ordinary).toContain("不得自行新建或换用 Git worktree、clone、临时 checkout 或验证工程");
    expect(ordinary).not.toMatch(/Unity|Library/);
    expect(ordinary).toContain("用户未明确选择稀疏树或全量树时，先在聊天询问并等待回答");
    expect(ordinary).not.toContain("git sparse-checkout add");
  });

  it("keeps sparse checkout instructions local to the assigned task and uses the same rule for Unity", () => {
    const record = recordSparseTask();
    const plain = sessionWorktreeInstructions(store!, "task", record.cwd);
    expect(plain).toContain("task_worktree_add_paths");
    expect(plain).toContain("task_worktree_search");
    expect(plain).toContain("task_worktree_preview");
    expect(plain).not.toContain("git sparse-checkout add");
    expect(plain).not.toMatch(/Unity|unity_editor_slot|team_unity_verification|PlayMode/);
    registerGuide(store!, "unity-editor", { version: 1, text: "", applies: () => false, preview: () => false, worktreeProject: path => path === record.projectPath });
    const prompt = sessionWorktreeInstructions(store!, "task", record.cwd);
    expect(prompt).toContain("在另一棵共享全量验收树排队运行");
    expect(prompt).toContain(record.cwd);
    expect(prompt).not.toContain("项目读写、构建和验证只使用");
    expect(prompt).toContain("禁止在稀疏树检出整个 Unity 工程");
    expect(prompt).toContain("team_unity_verification(action=status)");
    for (const mode of ["compile", "editmode", "test", "visual"]) expect(prompt).toContain("mode=" + mode);
    expect(prompt).toContain("snapshotPaths");
    expect(prompt).toContain("action=precheck");
    expect(prompt).toContain("本机用户决定");
    expect(replaceWorktreeInstructions(prompt, prompt)).toBe(prompt);
    expect(prompt).toContain("task_worktree_add_paths");
    expect(prompt).not.toContain("将本次改动带入已有 Library 缓存");
    expect(sessionWorktreeInstructions(store!, "other-task", record.cwd)).not.toContain(record.projectPath);
  });

  it("replaces the earlier clean-commit-only advice in a retained sparse session without appending a second rule", () => {
    const record = recordSparseTask();
    registerGuide(store!, "unity-editor", { version: 1, text: "", applies: () => false, preview: () => false, worktreeProject: path => path === record.projectPath });
    const current = sessionWorktreeInstructions(store!, "task", record.cwd);
    const previous = current.split("\n");
    previous[0] = previous[0]!.replace("后台 Unity", "Unity");
    previous[2] = "验证前核对任务、候选提交和共享树状态。缺测试、暂未提交或验收树不可用时，只暂停相应验证，报告原因并继续可独立完成的开发。不得擅自提交。";
    previous[4] = "普通任务由本地执行主会话调用 team_unity_verification(action=status)，核对 blocked 和 dirtyPaths。用 action=plan 按 checks 规划验证。无 Unity 依赖的纯逻辑可用 logic 指定已审查的相对源码和静态方法用例，在分配目录独立运行返回的 PowerShell，仅作预检。执行树干净后用 status 返回的完整 commit 调 action=start。mode=compile 只编译，省略 method。mode=test 运行 PlayMode 测试，独立用例在 additionalTests 合批。mode=visual 还须输出逐项断言和序列帧。后两者 method 填 UnityTests.PlayMode.命名空间.类.方法。用 status 和 log 核对结果。子会话交回主会话验证。";
    expect(replaceWorktreeInstructions("会话\n\n" + previous.join("\n") + "\n\n原说明", current)).toBe("会话\n\n" + current + "\n\n原说明");
  });

  it("replaces the current or pre-switch rule and its checkout details instead of adding a second copy", () => {
    const record = recordSparseTask();
    const current = sessionWorktreeInstructions(store!, "task", record.projectPath);
    const legacy = current.split("\n").slice(0, 3).join("\n");
    const sparse = sessionWorktreeInstructions(store!, "task", record.cwd);
    const next = `${current}\n\n当前会话的独立工作树目录为 E:/next，后续项目操作使用这个目录。`;
    for (const prompt of [`角色卡\n\n${legacy}\n\n技能`, `角色卡\n\n${current}\n\n技能`, `角色卡\n\n${sparse}\n\n技能`]) {
      const replaced = replaceWorktreeInstructions(prompt, next);
      expect(replaced).toBe(`角色卡\n\n${next}\n\n技能`);
      expect(replaced.split("工作树约束：")).toHaveLength(2);
    }
    expect(replaceWorktreeInstructions("角色卡", next)).toBe(`角色卡\n\n${next}`);
    expect(replaceWorktreeInstructions(undefined, next)).toBe(next);
  });

  it("notes when a switched-out tree was released, unless another live session still works in it", () => {
    const record = recordSparseTask();
    const workspace = store!.addWorkspace({ name: "Fixture", path: record.projectPath });
    const owner = store!.createTask({ title: "Fixture task", workspaceId: workspace.id });
    const base = { taskId: owner.id, topicId: null, parentId: null, kind: "main" as const, runtime: "codex" as const, profileId: "mock", workspaceId: workspace.id, cwd: record.cwd, title: "", runtimeRef: null, status: "idle" as const, writer: "workbench" as const };
    const leaving = store!.createSession(base);
    const staying = store!.createSession(base);
    releaseDirectWorktree(store!, record.cwd, leaving.id);
    expect(JSON.parse(store!.getKv(DIRECT_WORKTREE_PREFIX + worktreeId(record.checkout))!.value).releasedAt).toBeUndefined();
    store!.archiveSubtree(staying.id);
    releaseDirectWorktree(store!, join(record.cwd, "sub"), leaving.id);
    expect(JSON.parse(store!.getKv(DIRECT_WORKTREE_PREFIX + worktreeId(record.checkout))!.value).releasedAt).toEqual(expect.any(String));
  });

  it("passes the rule to the runtime when a chat starts without a task", async () => {
    const record = recordSparseTask();
    const workspace = store!.addWorkspace({ name: "Fixture", path: record.projectPath });
    const profile: ModelProfile = { id: "mock", label: "mock", runtime: "codex", provider: null, model: "mock" };
    const startSession = vi.fn(async () => undefined);
    const runtime = Object.assign(new EventEmitter<RuntimeEvents>(), { startSession });
    const router = new RuntimeRouter(store!, [profile], { codex: runtime as unknown as SessionRuntimeApi });
    router.setSessionPromptContext(async (input) => ({
      prompt: sessionWorktreeInstructions(store!, input.taskId, input.cwd),
      unavailable: [],
    }));

    await router.startSession({ workspace, profileId: profile.id, taskId: null, topicId: null });

    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({
      supplementalInstructions: expect.stringContaining("共享树缺失、不可用、版本不符或无法完成验证时"),
    }));
  });
});
