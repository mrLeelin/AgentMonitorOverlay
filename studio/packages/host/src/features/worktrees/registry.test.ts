import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { RuntimeRouter, type RuntimeEvents, type SessionRuntimeApi } from "../../runtime/runtime.js";
import { Store } from "../../store/store.js";
import { DIRECT_WORKTREE_PREFIX, sessionWorktreeInstructions, worktreeId, type DirectWorktree } from "./registry.js";

describe("session shared-worktree instructions", () => {
  let store: Store | undefined;

  afterEach(() => {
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
    expect(ordinary).toContain("不得自行新建或换用 Git worktree、clone、临时 checkout 或 Unity 验证工程");
    expect(ordinary).not.toContain("git sparse-checkout add");
  });

  it("keeps sparse checkout instructions local to the assigned task and uses the same rule for Unity", () => {
    const record = recordSparseTask();
    const prompt = sessionWorktreeInstructions(store!, "task", record.cwd);
    expect(prompt).toContain("Unity 编译和实测也在共享树进行");
    expect(prompt).toContain(record.cwd);
    expect(prompt).toContain("git sparse-checkout add");
    expect(prompt).not.toContain("将本次改动带入已有 Library 缓存");
    expect(sessionWorktreeInstructions(store!, "other-task", record.cwd)).not.toContain(record.projectPath);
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
