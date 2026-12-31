import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { composeHandoffContext, splitHandoffContext, type Id, type ModelProfile, type Session, type SessionItem, type SessionOptions } from "@amo-studio/protocol";
import { Store } from "../../store/store.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { readExecutionPolicy, saveExecutionPolicy, saveTaskExecutionSetting } from "../../store/execution-policy.js";
import { writeModelPrefs } from "../../core/model-prefs.js";
import { HostService } from "../../service.js";
import { CodexRuntime, RuntimeRouter } from "../../host-runtimes.js";
import { type RuntimeEvents, type SendMode, type SendOptions, type SessionRuntimeApi } from "../../runtime/runtime.js";
import { RecordingTerminalLauncher } from "../../terminal/launcher.js";
import { configuredClaudeDir, withConfigDir } from "../../runtime/claude/config-dir.js";
import { buildHandoffDigest } from "./handoff.js";

const PROFILES: ModelProfile[] = [
  { id: "codex-main", label: "Codex", runtime: "codex", provider: null, model: "gpt-5.4" },
  { id: "claude-main", label: "Claude", runtime: "claude", provider: null, model: "claude-opus-4-6" },
  { id: "pi-main", label: "Pi", runtime: "pi", provider: null, model: null },
];

class StubRuntime extends EventEmitter<RuntimeEvents> implements SessionRuntimeApi {
  readonly sent: Array<{ sessionId: Id; text: string; skillText?: string; runtimeRefBefore: string | null }> = [];
  readonly released: Id[] = [];
  readonly setOptionsCalls: Array<{ sessionId: Id; options: SessionOptions }> = [];

  constructor(private readonly store: Store, private readonly runtime: "codex" | "claude" | "pi") {
    super();
  }

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    const s = this.store.createSession({
      taskId: input.taskId,
      topicId: input.topicId,
      parentId: null,
      kind: "main",
      runtime: this.runtime,
      profileId: input.profileId,
      workspaceId: input.workspace.id,
      cwd: input.cwd,
      title: input.title ?? "",
      status: "idle",
      writer: "workbench",
      runtimeRef: `${this.runtime}-ref-1`,
      options: input.options ?? {},
    });
    if (input.text) await this.sendMessage(s.id, input.text, [], { skillText: input.skillText });
    return this.store.getSession(s.id)!;
  }

  async sendMessage(sessionId: Id, text: string, _images?: readonly unknown[], options?: SendOptions): Promise<{ mode: SendMode }> {
    const before = this.store.getSession(sessionId)!;
    this.sent.push({ sessionId, text, skillText: options?.skillText, runtimeRefBefore: before.runtimeRef });
    if (!before.runtimeRef) {
      this.store.updateSession(sessionId, { runtimeRef: `${this.runtime}-ref-lazy` });
    }
    this.store.appendItem({ id: `u-${Date.now()}-${Math.random()}`, sessionId, type: "user", text, createdAt: new Date().toISOString() });
    return { mode: "start" };
  }

  async releaseSession(sessionId: Id): Promise<void> {
    this.released.push(sessionId);
  }

  async choices(profileId: Id): Promise<{ profileId: Id; models: []; permissions: Array<{ id: string; label: string; description: string }>; defaultPermission: string; source: "builtin" }> {
    const permissions = this.runtime === "pi" ? [{ id: "full-access", label: "完全访问", description: "" }] : this.runtime === "claude"
      ? [{ id: "default", label: "每次询问", description: "" }, { id: "bypassPermissions", label: "完全访问", description: "" }]
      : [{ id: "ask", label: "逐条询问", description: "" }, { id: "full-auto", label: "完全访问", description: "" }];
    return { profileId, models: [], permissions, defaultPermission: permissions[0]!.id, source: "builtin" };
  }
  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    this.setOptionsCalls.push({ sessionId, options });
    return this.store.updateSession(sessionId, { options });
  }
  async rename(sessionId: Id, title: string): Promise<Session> { return this.store.updateSession(sessionId, { title }); }
  async interrupt(): Promise<void> {}
  async fork(): Promise<Session> { throw new Error("not used"); }
  async archive(): Promise<Session[]> { return []; }
  async unarchive(): Promise<Session[]> { return []; }
  async respondApproval(): Promise<void> {}
  async answerQuestion(): Promise<void> {}
  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> { throw new Error("not used"); }
  setWriter(sessionId: Id, writer: Session["writer"]): Session { return this.store.updateSession(sessionId, { writer }); }
}

describe("buildHandoffDigest", () => {
  it("preserves initial request, recent turns, edited files and failed commands while omitting reasoning", () => {
    let seq = 1;
    const base = () => ({ id: `i-${seq}`, sessionId: "s1", seq: seq++, createdAt: "2026-12-07T00:00:00.000Z" });
    const items: SessionItem[] = [
      { ...base(), type: "user", text: "最初需求：把跨渠道切换改成同会话无缝交接" },
      { ...base(), type: "user", text: "已收到（仅展示）", botLetter: { kind: "reply", heading: "甲", text: "已收到", recordOnly: true, peerStage: "accepted" } },
      { ...base(), type: "reasoning", text: "内部思考过程不应进入前情", streaming: false },
      { ...base(), type: "tool", name: "edit", kind: "edit", summary: "edit service.ts", status: "completed", files: [{ path: "src/service.ts", change: "update", added: 24, removed: 10 }] },
      { ...base(), type: "tool", name: "command", kind: "command", summary: "npm test", status: "failed", exitCode: 1, detail: "AssertionError: expected 1 to be 2" },
      { ...base(), type: "agent", markdown: "已经定位到 service.ts 的问题。", streaming: false },
      { ...base(), type: "user", text: composeHandoffContext("第二轮：继续补完 UI", "旧的嵌套前情不应重复出现") },
      { ...base(), type: "agent", markdown: "好的，下一步改 UI。", streaming: false },
    ];

    const digest = buildHandoffDigest(items, {
      sessionId: "s1",
      fromRuntime: "codex",
      fromLabel: "Codex",
      fromModel: "gpt-5.4",
      toRuntime: "claude",
      toLabel: "Claude",
      toModel: "claude-opus-4-6",
      cwd: "e:/Project/Tools/AmoStudio",
    });

    expect(digest.initialRequest).toBe(true);
    expect(digest.editedFiles).toBe(1);
    expect(digest.recentTurns).toBeGreaterThanOrEqual(2);
    expect(digest.text).toContain("最初需求：把跨渠道切换改成同会话无缝交接");
    expect(digest.text).toContain("src/service.ts");
    expect(digest.text).toContain("npm test (exit 1)");
    expect(digest.text).not.toContain("内部思考过程不应进入前情");
    expect(digest.text).not.toContain("仅展示");
    expect(digest.text).not.toContain("旧的嵌套前情不应重复出现");
    expect(digest.text).toContain("第二轮：继续补完 UI");
  });

  it("budgets long histories and keeps the initial request plus an omission hint", () => {
    let seq = 1;
    const base = () => ({ id: `i-${seq}`, sessionId: "s1", seq: seq++, createdAt: "2026-12-07T00:00:00.000Z" });
    const items: SessionItem[] = [
      { ...base(), type: "user", text: "原始目标：重构交接模块" },
      { ...base(), type: "agent", markdown: "收到原始目标。", streaming: false },
    ];
    for (let i = 1; i <= 10; i++) {
      items.push({ ...base(), type: "user", text: `第 ${i} 轮指令：${"x".repeat(600)}` });
      items.push({ ...base(), type: "agent", markdown: `第 ${i} 轮回复：${"y".repeat(600)}`, streaming: false });
    }

    const digest = buildHandoffDigest(items, {
      sessionId: "s1",
      fromRuntime: "codex",
      fromLabel: "Codex",
      toRuntime: "claude",
      toLabel: "Claude",
      cwd: "/repo",
      budgetChars: 3_000,
    });

    expect(digest.omittedTurns).toBeGreaterThan(0);
    expect(digest.text).toContain("## 初始需求");
    expect(digest.text).toContain("原始目标：重构交接模块");
    expect(digest.text).toContain("第 10 轮回复");
    expect(digest.text).toContain("已省略");
  });
});

describe("in-place cross-runtime switchProfile + lazy sendMessage", () => {
  it("refuses a channel incompatible with a task's read-only grant before saving the handoff", async () => {
    const store = new Store(":memory:");
    try {
      const workspace = store.addWorkspace({ name: "amo", path: "/repo" });
      const manager = store.createTask({ title: "管理", workspaceId: workspace.id, lead: true });
      const task = store.createTask({ title: "只读任务", workspaceId: workspace.id, managerTaskId: manager.id });
      setTaskExecutionPermission(store, task.id, "read-only");
      const codex = new StubRuntime(store, "codex"), pi = new StubRuntime(store, "pi");
      const host = new HostService(store, new RuntimeRouter(store, PROFILES, { codex, pi }), PROFILES);
      const session = await codex.startSession({ taskId: task.id, topicId: null, profileId: "codex-main", workspace, options: { permission: "read-only" } });
      await expect(host.sessions.switchProfile(session.id, { profileId: "pi-main" })).rejects.toThrow(/Pi.*不支持.*只读/);
      expect(store.getSession(session.id)).toEqual(session);
    } finally { store.close(); }
  });

  it("preserves the narrowest permission when changing profiles, returning to the origin or changing the model", async () => {
    const store = new Store(":memory:");
    try {
      const ws = store.addWorkspace({ name: "project", path: "/example" });
      const task = store.createTask({ title: "普通会话", workspaceId: ws.id });
      const codex = new StubRuntime(store, "codex"), claude = new StubRuntime(store, "claude"), pi = new StubRuntime(store, "pi");
      const host = new HostService(store, new RuntimeRouter(store, PROFILES, { codex, claude, pi }), PROFILES);
      const policy = (defaultMode: "read-only" | "standard" | "full") => saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { ownerBased: true, defaultMode, projects: [] } });
      policy("full");
      const s = await codex.startSession({ taskId: task.id, topicId: null, profileId: "codex-main", workspace: ws, options: { permission: "full-auto", executionMode: "full" } });
      const target = await host.sessions.switchProfile(s.id, { profileId: "claude-main" });
      expect(target.options).toMatchObject({ permission: "bypassPermissions", executionMode: "full" });
      for (const permission of ["acceptEdits", "auto"]) {
        await host.sessions.updateSessionOptions(s.id, { permission });
        await expect(host.sessions.switchProfile(s.id, { profileId: "codex-main" })).rejects.toThrow(/保留当前审批方式/);
        expect(store.getSession(s.id)).toMatchObject({ profileId: "claude-main", options: { permission } });
      }
      await host.sessions.updateSessionOptions(s.id, { permission: "default" });
      expect((await host.sessions.switchProfile(s.id, { profileId: "codex-main" })).options).toMatchObject({ permission: "workspace-write", executionMode: "standard" });
      await host.sessions.switchProfile(s.id, { profileId: "claude-main" });
      await host.sessions.updateSessionOptions(s.id, { permission: "plan" });
      const restored = await host.sessions.switchProfile(s.id, { profileId: "codex-main" });
      expect(restored.options).toMatchObject({ permission: "read-only", executionMode: "read-only" });
      expect(restored.runtimeRef).toBe(s.runtimeRef);
      await expect(host.sessions.switchProfile(s.id, { profileId: "pi-main" })).rejects.toThrow(/不支持/);
      expect(store.getSession(s.id)!.profileId).toBe("codex-main");
      await host.sessions.updateSessionOptions(s.id, { permission: "full-auto" });
      await host.sessions.switchProfile(s.id, { profileId: "claude-main" });
      policy("read-only");
      // New-session defaults no longer tighten an existing task. Apply its own limit explicitly.
      saveTaskExecutionSetting(store, task, { choice: "read-only" });
      expect((await host.sessions.switchProfile(s.id, { profileId: "codex-main" })).options).toMatchObject({ permission: "read-only", executionMode: "read-only" });
      policy("standard");
      saveTaskExecutionSetting(store, task, { choice: "inherit", confirmElevation: true });
      const locked = store.updateSession(s.id, { options: { permission: "workspace-write", executionMode: "limited" } });
      expect((await host.sessions.updateSessionOptions(locked.id, { model: "next" })).options.executionMode).toBe("limited");
    } finally { store.close(); }
  });

  it("switches in place without creating a second session, supports cancelling back, and lazily injects hidden handoff prelude", async () => {
    const store = new Store(":memory:");
    const ws = store.addWorkspace({ name: "amo", path: "/repo" });
    const task = store.createTask({ title: "重构交接", workspaceId: ws.id });
    const codex = new StubRuntime(store, "codex");
    const claude = new StubRuntime(store, "claude");
    const router = new RuntimeRouter(store, PROFILES, { codex, claude });
    const host = new HostService(store, router, PROFILES);

    const session = await host.tasks.startSession({ taskId: task.id, topicId: null }, ws, { profileId: "codex-main", text: "第一轮需求" });
    store.appendItem({ id: "a-1", sessionId: session.id, type: "agent", markdown: "Codex 已完成分析。", streaming: false, createdAt: new Date().toISOString() });
    writeModelPrefs(store, PROFILES, { "claude-main": { permission: "bypassPermissions" } });

    // 1. Switch in place. A previous target-channel preference must not grant full access.
    const switched = await host.sessions.switchProfile(session.id, { profileId: "claude-main", model: "claude-opus-4-6" });
    expect(switched.id).toBe(session.id);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
    expect(switched.runtime).toBe("claude");
    expect(switched.profileId).toBe("claude-main");
    expect(switched.runtimeRef).toBeNull();
    expect(switched.options.model).toBe("claude-opus-4-6");
    expect(switched.options.permission).toBe("default");
    expect(switched.pendingHandoff).toMatchObject({ fromRuntime: "codex", fromProfileId: "codex-main", fromRuntimeRef: "codex-ref-1" });
    expect(claude.sent).toHaveLength(0);

    // 2. Updating options while pending handoff does not wake the target runtime.
    const tweaked = await host.sessions.updateSessionOptions(session.id, { effort: "high" });
    expect(tweaked.options).toMatchObject({ model: "claude-opus-4-6", effort: "high" });
    expect(claude.setOptionsCalls).toHaveLength(0);

    // 3. Switching back to Codex before sending cancels the handoff and restores the original runtimeRef.
    const restored = await host.sessions.switchProfile(session.id, { profileId: "codex-main" });
    expect(restored.runtime).toBe("codex");
    expect(restored.runtimeRef).toBe("codex-ref-1");
    expect(restored.pendingHandoff).toBeUndefined();

    // 4. Switch to Claude again and send the next user message.
    await host.sessions.switchProfile(session.id, { profileId: "claude-main", model: "claude-opus-4-6" });
    await host.sessions.sendMessage(session.id, "请继续实现前端分隔线", [], [], { fromPerson: true });

    expect(codex.released).toEqual([session.id]);
    expect(claude.sent).toHaveLength(1);
    expect(claude.sent[0]!.runtimeRefBefore).toBeNull();
    expect(claude.sent[0]!.skillText).toBe("请继续实现前端分隔线");

    const parsed = splitHandoffContext(claude.sent[0]!.text);
    expect(parsed.text).toBe("请继续实现前端分隔线");
    expect(parsed.handoff).toContain("第一轮需求");
    expect(parsed.handoff).toContain("Codex 已完成分析。");

    const after = store.getSession(session.id)!;
    expect(after.pendingHandoff).toBeUndefined();
    expect(after.runtimeRef).toBe("claude-ref-lazy");

    const items = store.listItems(session.id);
    const handoffIdx = items.findIndex((i) => i.type === "handoff");
    const nextUserIdx = items.findIndex((i) => i.type === "user" && i.text.includes("请继续实现前端分隔线"));
    expect(handoffIdx).toBeGreaterThan(-1);
    expect(handoffIdx).toBeLessThan(nextUserIdx);
    expect(items[handoffIdx]).toMatchObject({
      type: "handoff",
      fromRuntime: "codex",
      toRuntime: "claude",
      toModel: "claude-opus-4-6",
      initialRequest: true,
    });
    vi.restoreAllMocks();
  });
});

it("reclaims a Codex terminal session through setWriter without reading terminal history", async () => {
  const store = new Store(":memory:");
  try {
    const servers = { on: vi.fn(), off: vi.fn(), ensure: vi.fn(async () => { throw new Error("unexpected app-server access"); }) };
    const codex = new CodexRuntime({ store, servers, profiles: PROFILES });
    const launcher = new RecordingTerminalLauncher();
    const host = new HostService(store, new RuntimeRouter(store, PROFILES, { codex }), PROFILES, { launcher });
    const workspace = store.addWorkspace({ name: "codex", path: "/codex" });
    const task = store.createTask({ title: "Codex", workspaceId: workspace.id });
    const session = store.createSession({ runtime: "codex", profileId: "codex-main", workspaceId: workspace.id, kind: "main", parentId: null, taskId: task.id, topicId: null, title: "Codex", status: "idle", writer: "workbench", runtimeRef: "codex-thread", options: {} });
    const item = store.appendItem({ id: "old-history", sessionId: session.id, type: "user", text: "already stored", createdAt: new Date().toISOString() });
    const original = configuredClaudeDir();
    vi.spyOn(codex, "attachInfo").mockResolvedValue({ url: "ws://fixture", token: "fixture", threadId: "codex-thread" });
    await withConfigDir({ dir: "other-claude-account", login: "local" }, () => host.sessions.terminal(session.id, true));
    expect(launcher.launches[0]?.envMode).toBe("replace");
    expect(launcher.launches[0]?.env.CLAUDE_CONFIG_DIR).toBe(original);
    const before = store.lastEventSeq();
    expect(await host.sessions.reclaim(session.id)).toMatchObject({ writer: "workbench", runtimeRef: "codex-thread" });
    expect(store.listItems(session.id)).toEqual([item]);
    expect(store.lastEventSeq()).toBe(before + 1);
    expect(servers.ensure).not.toHaveBeenCalled();
  } finally { store.close(); }
});
