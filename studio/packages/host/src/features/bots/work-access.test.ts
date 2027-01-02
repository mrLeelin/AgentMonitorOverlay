import { simulateTool } from "./chat-tools.test-support.js";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { assignedExecutor } from "../botdata/data.js";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of dispose.splice(0)) await close(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amo-work-access-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "模拟", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  dispose.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root); });
  const project = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return host.projects.addWorkspace({ name, path });
  };
  const a = project("Alpha");
  const b = project("Beta");
  const configure = (mode: "full" | "read-only" | "standard") => saveExecutionPolicy(store, { expected: readExecutionPolicy(store),
    value: { ownerBased: true, defaultMode: mode, projects: [] } });
  configure("standard");
  const bot = host.bots.save({ name: "项目助手", purpose: "测试", workspaceId: a.id, enabled: true, profileId: "mock", memory: "",
    executionMode: "standard", assignmentPolicy: { mode: "project", workspaceIds: [a.id, b.id] } });
  return { store, host, bot, a, b, configure, work: host.bots.work };
}

it("keeps the assigned Bot's own mode across projects and default changes", () => {
  const { host, bot, a, b, store, configure } = fixture();
  const resolve = (id: string) => assignedExecutor(store, host.tasks.botExecutor(bot.id), id).options;
  configure("full");
  expect(resolve(a.id)).toMatchObject({ permission: "workspace-write", executionMode: "standard" });
  configure("read-only");
  expect(resolve(b.id)).toMatchObject({ permission: "workspace-write", executionMode: "standard" });
  host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  expect(resolve(a.id).permission).toBe("read-only");
});

it("binds confirmation to current project limits and revokes each type independently across projects", async () => {
  const { host, work, bot, a, b, configure, store } = fixture();
  const chat = await host.bots.home(bot.id);
  const draft = (workspaceId: string, text: string) => ({ sessionId: chat.id, workspaceId, operationId: crypto.randomUUID(), text, useWorktree: false });
  const appoint: Parameters<typeof work.dispatchHome>[2] = (input, record) => host.transaction(() => {
    const receipt = host.botLeads.appoint(input);
    record(receipt);
    return receipt;
  });
  const resolve=async (input:ReturnType<typeof draft>,kind="execute")=>{
    vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify({action:"assign",kind,changesAllowed:true}));
    const result=await simulateTool(work,bot.id,input);
    Object.assign(input,{conversationId:result.conversationId});
    return result;
  };
  const first = draft(a.id, "请修复订单排序");
  const old=await resolve(first);
  expect(old.fileAccess).toContain("需要审批");
  host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  expect((await resolve({...first})).fileAccess).toContain("只读");
  await expect(work.dispatchHome(bot.id, { ...first, action: "execute", revision: old.revision, confirm: true }, appoint)).rejects.toThrow("变化");
  expect(work.homeGrants(bot.id)).toEqual([]);
  host.bots.save({ changes: { executionMode: "standard" } }, bot.id);
  for (const project of [a, b]) {
    for (const [kind,request] of [["execute",draft(project.id,"请修复订单排序")],["lead",draft(project.id,"请开发一套完整的仓储系统")]] as const) {
      const preview=await resolve(request,kind);
      expect(preview.confirmation).toBe(true);
      const result = await work.dispatchHome(bot.id, { ...request, action: preview.kind, revision: preview.revision, confirm: true }, appoint);
      if (preview.kind === "execute") expect(store.listSessions({ taskId: result.taskId })[0]?.options).toMatchObject({ executionMode: "standard", permission: "workspace-write" });
    }
  }
  work.revokeHomeGrant(bot.id, { workspaceId: a.id, kind: "execute" });
  work.revokeHomeGrant(bot.id, { workspaceId: b.id, kind: "lead" });
  for (const project of [a, b]) {
    expect((await resolve(draft(project.id,"请修复登录按钮"))).confirmation).toBe(project===a);
    expect((await resolve(draft(project.id,"请开发一套完整的商城系统"),"lead")).confirmation).toBe(project===b);
  }
  await host.botLeads.flush();
});

it("does not restart a failed commission after revocation, even after a new grant", async () => {
  const { host, work, bot, a } = fixture();
  const chat = await host.bots.home(bot.id);
  const send = async (text: string) => {
    const draft = { sessionId: chat.id, workspaceId: a.id, operationId: crypto.randomUUID(), text, useWorktree: false };
    vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce('{"action":"assign","kind":"execute","changesAllowed":true}');
    const plan=await simulateTool(work,bot.id,draft);
    Object.assign(draft,{conversationId:plan.conversationId});
    expect(plan.confirmation).toBe(true);
    return work.dispatchHome(bot.id, { ...draft, action: "execute", revision: plan.revision, confirm: true }, () => { throw new Error("unexpected lead"); });
  };
  const spy = vi.spyOn(host.runtime, "startSession").mockRejectedValueOnce(new Error("模拟启动失败"));
  const failed = await send("请修复页面布局");
  spy.mockRestore();
  expect(failed.state).toBe("failed");
  work.revokeHomeGrant(bot.id, { workspaceId: a.id, kind: "execute" });
  const retry = () => work.retry(bot.id, { taskId: failed.taskId });
  await expect(retry()).rejects.toThrow("独立开工授权");
  await send("请开发登录接口");
  await expect(retry()).rejects.toThrow("独立开工授权");
});
