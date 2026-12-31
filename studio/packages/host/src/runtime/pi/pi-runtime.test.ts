import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Session, SessionItem } from "@amo-studio/protocol";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { saveExecutionPolicy } from "../../store/execution-policy.js";
import { McpIdentities } from "../../mcp/identity.js";
import { PiRuntime } from "../../host-runtimes.js";
import { piCommands } from "./pi-runtime.js";

const profiles: ModelProfile[] = [{ id: "pi", label: "Pi", runtime: "pi", provider: null, model: null }];
const command = { command: process.execPath, args: [fileURLToPath(new URL("../../../../testkit/scripts/mock-pi.mjs", import.meta.url))] };
let root: string, store: Store, runtime: PiRuntime;
let workspace: ReturnType<Store["addWorkspace"]>, task: ReturnType<Store["createTask"]>;
const rows = (s: Session) => store.listItems(s.id);
const users = (s: Session) => rows(s).filter((i): i is Extract<SessionItem, { type: "user" }> => i.type === "user");
const replies = (s: Session) => rows(s).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Pi mock did not reach the expected state");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const start = (text = "hello", options = {}) => runtime.startSession({ taskId: task.id, topicId: null, workspace, profileId: "pi", text, options });
const ended = (s: Session) => until(() => ["idle", "completed", "error", "interrupted"].includes(store.getSession(s.id)!.status));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-pi-runtime-"));
  const path = join(root, "ws"); mkdirSync(path);
  store = new Store(":memory:");
  workspace = store.addWorkspace({ path, name: "Pi workspace" });
  task = store.createTask({ title: "Pi task", workspaceId: workspace.id });
  runtime = new PiRuntime(store, profiles, { dir: join(root, "pi"), command });
});
afterEach(async () => { await runtime.closeAll(); store.close(); removeTempDir(root); });

describe("Pi sessions against a subprocess RPC peer", () => {
  it("blocks ordinary Pi launches, live sends and compaction when the project no longer permits full access", async () => {
    const session = await start("正常工作");
    await ended(session);
    expect(rows(session).find(i => i.type === "turn")?.request?.execution).toMatchObject({ mode: "full", sandbox: "pi-native", verified: true });
    saveExecutionPolicy(store, { expected: { projects: [] }, value: { defaultMode: "standard", projects: [] } });
    await expect(start("blocked")).rejects.toThrow("标准开发");
    await expect(runtime.sendMessage(session.id, "blocked")).rejects.toThrow("标准开发");
    await expect(runtime.runCommand(session.id, "compact", "")).rejects.toThrow("标准开发");
    expect(users(session).map(row => row.text)).toEqual(["正常工作"]);
  });

  it("rejects read-only and limited launches even with a full-access native preset", async () => {
    await expect(start("", { permission: "full-access", executionMode: "read-only" })).rejects.toThrow("只读");
    await expect(start("", { permission: "full-access", executionMode: "limited" })).rejects.toThrow("标准开发");
    await expect(start("", { permission: "full-access", standardPermissionPinned: true })).rejects.toThrow("标准开发");
    await expect(start("", { permission: "full-access", executionPin: "read-only", standardPermissionPinned: true })).rejects.toThrow("只读");
    expect(store.listSessions()).toHaveLength(0);
  });

  it("delivers a Bot reminder once, refreshes on edits and replays after compaction", async () => {
    let rules = "项目约定甲";
    runtime.setBotContextResolver(async (_session, ids) => {
      const experience = "【近期经历】" + ids.join(",");
      return [rules, experience, experience];
    });
    const s = await start("一");
    await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain(rules);
    await runtime.sendMessage(s.id, "二"); await ended(s);
    expect(replies(s).at(-1)?.markdown).not.toContain(rules);
    expect(replies(s).at(-1)?.markdown).toContain("【近期经历】" + users(s)[1]!.id);
    expect(replies(s).at(-1)?.markdown.match(/【近期经历】/g)).toHaveLength(1);
    rules = "项目约定乙";
    await runtime.sendMessage(s.id, "三"); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain(rules);
    store.appendItem({ id: "compact", type: "compaction", state: "completed", sessionId: s.id, createdAt: new Date().toISOString() });
    await runtime.sendMessage(s.id, "四"); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain(rules);
  });

  it("returns the native skill source path and omits synthetic or unknown sources", () => {
    const file = join(root, "skill", "SKILL.md");
    expect(piCommands({ commands: [
      { name: "skill:release", source: "skill", sourceInfo: { path: file } },
      { name: "skill:unknown", source: "skill" },
      { name: "skill:inline", source: "skill", sourceInfo: { path: "<inline:skill>" } },
      { name: "extension", source: "extension", sourceInfo: { path: file } },
    ] })).toEqual([
      { name: "skill:release", description: "", group: "skill", skillPath: file },
      { name: "skill:unknown", description: "", group: "skill" },
      { name: "skill:inline", description: "", group: "skill" },
      { name: "extension", description: "", group: "custom" },
    ]);
  });

  it("reads first-message commands with no persisted session or model prompt", async () => {
    const result = await runtime.listProfileCommands("pi", workspace);
    expect(result.commands).toEqual([{ name: "mock-command", description: "模拟扩展命令", group: "custom" }]);
    expect(store.listSessions()).toHaveLength(0);
  });

  it("lists configured models and records a complete reply, tool result, and token usage", async () => {
    const choices = await runtime.choices("pi");
    expect(choices.models.map((m) => m.id)).toContain("mock/pi-test");
    expect(choices.defaultPermission).toBe("full-access");
    expect(choices.permissions.map((p) => p.id)).toEqual(["full-access"]);
    const s = await start("hello [[tool]]"); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain("MOCK-PI 1: hello");
    expect(users(s)[0]?.delivery).toBeUndefined();
    expect(rows(s).find((i) => i.type === "tool")).toMatchObject({ status: "completed", detail: "mock file content" });
    expect(rows(s).find((i) => i.type === "turn")).toMatchObject({ state: "completed", usage: { output: 20 } });
  });

  it("waits for agent_settled after agent_end announces a retry", async () => {
    const s = await start("hello [[retry]]");
    await new Promise((r) => setTimeout(r, 30));
    expect(store.getSession(s.id)?.status).toBe("running");
    await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain("MOCK-PI 1");
  });

  it("stops and sends a waiting message now as a separate turn", async () => {
    const s = await start("first [[hold]]");
    expect(await runtime.sendMessage(s.id, "second")).toEqual({ mode: "queue" });
    const row = users(s).at(-1)!; expect(row.delivery).toBe("waiting");
    await runtime.sendNow(s.id, row.id);
    await until(() => replies(s).some((r) => r.markdown.includes("second")));
    await ended(s);
    expect(users(s).at(-1)?.delivery).toBeUndefined();
    expect(rows(s).filter((i) => i.type === "turn").map((i) => i.state)).toEqual(["interrupted", "completed"]);
  });

  it("revalidates a queued message before transport and keeps the expired item", async () => {
    const s = await start("first [[hold]]");
    await runtime.sendMessage(s.id, "old requirement");
    const row = users(s).at(-1)!;
    runtime.setDispatchValidation((_id, itemId) => itemId !== row.id);
    await runtime.sendNow(s.id, row.id).catch(() => undefined);
    await until(() => store.getItem(row.id)?.type === "user" && (store.getItem(row.id) as Extract<SessionItem, { type: "user" }>).delivery === "expired");
    expect(replies(s).some((r) => r.markdown.includes("old requirement"))).toBe(false);
  });

  it.each(["send", "resend", "turn-start"] as const)("preserves permanent expiry at the %s dispatch barrier", async (seam) => {
    const s = await start("");
    const reason = "Requirement changed before Pi accepted the input";
    const expire = () => {
      const row = users(s).at(-1)!;
      store.replaceItem({ ...row, delivery: "expired", deliveryReason: reason, deliveryEndedAt: new Date().toISOString() });
    };
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atGate = new Promise<void>((resolve) => { entered = resolve; });
    const internal = runtime as unknown as { applyOptions(session: Session, live: unknown): Promise<void> };
    const apply = vi.spyOn(internal, "applyOptions").mockImplementation(async () => { entered(); await gate; });
    const listener = () => { if (seam === "turn-start" && store.getSession(s.id)?.status === "running") expire(); };
    runtime.on("event", listener);
    if (seam === "resend") store.appendItem({ id: "i-pi-expiry", sessionId: s.id, createdAt: new Date().toISOString(), type: "user", text: "old requirement", delivery: "held" });
    const sending = seam === "resend" ? runtime.resend(s.id, "i-pi-expiry", []) : runtime.sendMessage(s.id, "old requirement");
    try {
      await atGate;
      if (seam !== "turn-start") expire();
      release();
      await expect(sending).rejects.toThrow(reason);
      expect(users(s).at(-1)).toMatchObject({ delivery: "expired", deliveryReason: reason, text: "old requirement" });
      expect(replies(s)).toHaveLength(0);
    } finally { release(); apply.mockRestore(); runtime.off("event", listener); }
  });

  it("cancels queued messages on stop and can resend their original row", async () => {
    const s = await start("first [[hold]]");
    await runtime.sendMessage(s.id, "later");
    const row = users(s).at(-1)!;
    await runtime.interrupt(s.id); await ended(s);
    expect(store.getItem(row.id)).toMatchObject({ delivery: "unsent" });
    await runtime.resend(s.id, row.id, []); await ended(s);
    expect(users(s)).toHaveLength(2);
    expect(store.getItem(row.id)).toMatchObject({ text: "later" });
    expect(replies(s).at(-1)?.markdown).toContain("later");
  });

  it("resumes the same persisted Pi conversation after closing the runtime", async () => {
    const s = await start("one"); await ended(s);
    await runtime.closeAll();
    runtime = new PiRuntime(store, profiles, { dir: join(root, "pi"), command });
    await runtime.sendMessage(s.id, "two"); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain("MOCK-PI 2: two");
    expect(store.getSession(s.id)?.runtimeRef).toBe(s.runtimeRef);
  });

  it("maps Pi extension dialogs into a question and returns the selected answer", async () => {
    const s = await start("choose [[question]]");
    await until(() => rows(s).some((i) => i.type === "question"));
    const q = rows(s).find((i): i is Extract<SessionItem, { type: "question" }> => i.type === "question")!;
    expect(q).toMatchObject({ source: "pi-input", state: "pending" });
    await runtime.answerQuestion(s.id, q.id, { action: "answer", answers: [{ id: q.questions![0]!.id, selected: ["继续"] }] });
    await ended(s);
    expect(store.getItem(q.id)).toMatchObject({ state: "answered" });
    expect(replies(s).at(-1)?.markdown).toContain("-> 继续");
  });

  it("uses a separate read-only launch for coordinators and preserves regular Pi access", async () => {
    await expect(start("cannot", { permission: "read-only" })).rejects.toThrow(/Pi/);
    runtime = new PiRuntime(store, profiles, { dir: join(root, "pi"), command,
      identities: new McpIdentities(store), mcp: () => ({ url: "http://127.0.0.1:47900/mcp", token: "fake-token" }) });
    store.updateTask(task.id, { lead: true });
    const lead = await start("派工", { permission: "full-access" });
    await ended(lead);
    expect(replies(lead).at(-1)?.markdown).toContain("session_update_plan");
    expect(store.listItems(lead.id).find(i => i.type === "user")).toMatchObject({ text: "派工" });
    // Subsequent turns on the same live process do not re-append unchanged guidance.
    await runtime.sendMessage(lead.id, "继续");
    await ended(lead);
    expect(replies(lead).at(-1)?.markdown).not.toContain("session_update_plan");
    expect(lead.options.permission).toBe("read-only");
    expect(rows(lead).find(i => i.type === "turn")?.request?.execution).toMatchObject({ mode: "read-only", sandbox: "pi-read-tools", verified: true });
    expect(store.getKv(`pi-lead-readonly:${lead.id}`)?.value).toBe(lead.runtimeRef);
    expect((await runtime.setOptions(lead.id, { permission: "full-access" })).options.permission).toBe("read-only");
  });

  it("reports provider and child-process failures and can continue after a failure", async () => {
    const s = await start("fail [[fail]]"); await ended(s);
    expect(store.getSession(s.id)?.status).toBe("error");
    expect(rows(s).find((i) => i.type === "turn")).toMatchObject({ state: "failed" });
    await runtime.sendMessage(s.id, "recover"); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain("recover");
    await runtime.sendMessage(s.id, "crash [[crash]]").catch(() => undefined);
    await until(() => store.getSession(s.id)?.status === "error");
    expect(rows(s).filter((i) => i.type === "turn").at(-1)).toMatchObject({ state: "failed" });
  });

  it("sends real image bytes, compacts once, and updates only valid options", async () => {
    const s = await start("one"); await ended(s);
    const path = join(root, "image.png"), bytes = Buffer.from(TINY_PNG_BASE64, "base64"); writeFileSync(path, bytes);
    await runtime.sendMessage(s.id, "look", [{ id: "a-image", path, name: "image.png", mime: "image/png", size: bytes.length, createdAt: new Date().toISOString() }]); await ended(s);
    expect(replies(s).at(-1)?.markdown).toContain("[images:1]");
    expect(users(s).at(-1)?.images).toEqual([{ id: "a-image", path }]);
    await runtime.runCommand(s.id, "compact", "");
    expect(rows(s).filter((i) => i.type === "compaction")).toMatchObject([{ state: "completed", beforeTokens: 100 }]);
    await runtime.setOptions(s.id, { model: "mock/pi-other", effort: "high" });
    expect(store.getSession(s.id)?.options).toMatchObject({ model: "mock/pi-other", effort: "high" });
    await expect(runtime.setOptions(s.id, { model: "mock/missing" })).rejects.toThrow(/Model not found/);
    expect(store.getSession(s.id)?.options).toMatchObject({ model: "mock/pi-other", effort: "high" });
    await expect(runtime.sendMessage(s.id, "read-only question", [], { purpose: "inquiry" })).rejects.toThrow(/Pi/);
  });

  // 停止's grace timer belongs to the turn that was stopped. Both cases use stopGraceMs 300 on the real mock process.
  const stopNotices = (s: Session) => rows(s).filter((i) => i.type === "notice" && i.message.includes("未在停止期限内"));
  const setGrace = (ms: number) => { (runtime as unknown as { options: { stopGraceMs?: number } }).options.stopGraceMs = ms; };

  it("an old stop timer does not close the next turn started right after the stop", async () => {
    setGrace(300);
    const s = await start("first [[hold]]");
    await runtime.interrupt(s.id); await ended(s);
    await runtime.sendMessage(s.id, "second [[hold]]");
    await new Promise((r) => setTimeout(r, 700));
    expect(stopNotices(s)).toHaveLength(0);
    expect(store.getSession(s.id)?.status).toBe("running");
    await runtime.interrupt(s.id); await ended(s);
    expect(stopNotices(s)).toHaveLength(0);
    expect(rows(s).filter((i) => i.type === "turn").map((i) => i.state)).toEqual(["interrupted", "interrupted"]);
  });

  it("a stop answered late does not abort the next turn, and a turn that ignores stop is still closed", async () => {
    setGrace(300);
    const s = await start("first [[hold]]");
    const live = (runtime as unknown as { live: Map<string, { conn: { request: (type: string, ...rest: unknown[]) => Promise<unknown> } }> }).live.get(s.id)!;
    const request = live.conn.request.bind(live.conn);
    let releaseClear!: () => void;
    live.conn.request = (type, ...rest) => type === "clear_queue" ? new Promise((r) => { releaseClear = () => r({}); }) : request(type, ...rest);
    const stopping = runtime.interrupt(s.id);
    await until(() => !!releaseClear);
    // The turn ends by itself while Studio still waits on clear_queue, and the next one starts.
    await request("abort"); await ended(s);
    live.conn.request = request;
    await runtime.sendMessage(s.id, "second [[hold]]");
    releaseClear(); await stopping;
    await new Promise((r) => setTimeout(r, 700));
    expect(store.getSession(s.id)?.status).toBe("running");
    expect(stopNotices(s)).toHaveLength(0);

    // A turn that really ignores stop: the fallback still closes it.
    live.conn.request = (type, ...rest) => type === "abort" || type === "clear_queue" ? Promise.resolve({}) : request(type, ...rest);
    await runtime.interrupt(s.id);
    await until(() => stopNotices(s).length === 1);
    await ended(s);
  });

  it("a stop during cold recovery prevents the waiting send from reaching Pi", async () => {
    const s = await start("one"); await ended(s);
    await runtime.closeAll();
    runtime = new PiRuntime(store, profiles, { dir: join(root, "pi"), command: { ...command, env: { MOCK_PI_START_DELAY: "150" } } });
    const sending = runtime.sendMessage(s.id, "must not run").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 40));
    await runtime.interrupt(s.id);
    await sending;
    await new Promise((r) => setTimeout(r, 80));
    expect(replies(s)).toHaveLength(1);
    expect(replies(s)[0]?.markdown).toContain("one");
    expect(store.getSession(s.id)?.status).not.toBe("running");
  });
});
