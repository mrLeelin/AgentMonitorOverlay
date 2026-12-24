import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HostEvent, ModelProfile, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { MOCK_CLAUDE_MODEL, removeTempDir, startMockAnthropic, type ClaudeMockServer, mockClaudeProvider } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { RecordingTerminalLauncher } from "../../terminal/launcher.js";
import { StaticCredentialReader } from "../credentials.js";
import { ClaudeRuntime, RuntimeRouter } from "../../host-runtimes.js";
import { handoffKey } from "./transcripts.js";

// Handing a Claude session to a terminal and taking it back, through HostService. The terminal itself is simulated:
// the launch is recorded, a turn "typed in the terminal" is run with the same command line in print mode (no window),
// and closing the terminal is the fake handle's exit().

const PROFILES: ModelProfile[] = [{ id: "claude-mock", label: "Mock Claude", runtime: "claude", provider: "mock", model: MOCK_CLAUDE_MODEL, credentialId: "mock" }];

let root: string;
let mock: ClaudeMockServer;
let store: Store;
let claude: ClaudeRuntime;
let service: HostService;
let launcher: RecordingTerminalLauncher;
let workspace: Workspace;
let task: Task;

const until = async (pred: () => boolean, label: string, timeoutMs = 60_000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const items = (id: string) => store.listItems(id);
const agentTexts = (id: string) => items(id).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent" && !i.streaming).map((i) => i.markdown);
const session = (id: string) => store.getSession(id)!;

/**
 * What a person typing one message into the handed-off terminal amounts to (print mode instead of the TUI). Async on
 * purpose: the mock API runs in this process and must keep answering while the CLI waits for it.
 */
async function typeInTerminal(index: number, text: string): Promise<void> {
  const launch = launcher.launches[index]!;
  const exe = /^& '(.+?)'/.exec(launch.command)![1]!;
  const args = launch.command.replace(/^& '.+?' /, "").split(" ");
  await promisify(execFile)(exe, ["-p", ...args, text], { cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 120_000 });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-handoff-"));
  mkdirSync(join(root, "workspace"));
  mock = await startMockAnthropic();
  store = new Store(join(root, "studio.db"));
  claude = new ClaudeRuntime({
    store,
    profiles: PROFILES,
    providers: { mock: mockClaudeProvider(mock.baseUrl) },
    credentials: new StaticCredentialReader({ mock: "mock-key" }),
    claudeHome: join(root, "claude-home"),
    baseEnv: { ...process.env, ANTHROPIC_API_KEY: "must-not-leak" },
  });
  launcher = new RecordingTerminalLauncher();
  service = new HostService(store, new RuntimeRouter(store, PROFILES, { claude }), PROFILES, { launcher });
  workspace = store.addWorkspace({ path: join(root, "workspace"), name: "ws" });
  task = store.createTask({ title: "handoff", workspaceId: workspace.id });
});

afterAll(async () => {
  await claude?.closeAll();
  store?.close();
  await mock?.close();
  if (root) removeTempDir(root);
});

describe("Claude terminal handoff", () => {
  it("hands over, stays read-only, and takes back what the terminal added when it closes", async () => {
    const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace, text: "hello" });
    await until(() => agentTexts(s.id).includes("MOCK: hello") && session(s.id).status === "idle", "first reply");

    const attach = await service.sessions.terminal(s.id, true);
    expect(attach).toMatchObject({ launched: true, envVar: null });
    const launch = launcher.launches[0]!;
    expect(launch).toMatchObject({ track: true, envMode: "replace", cwd: workspace.path });
    expect(launch.command).toMatch(new RegExp(`claude\\.exe' --resume ${s.runtimeRef} --permission-mode default$`));
    expect(launch.command).not.toContain("mock-key");
    expect(launch.env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: "mock-key", ANTHROPIC_BASE_URL: mock.baseUrl, CLAUDE_CONFIG_DIR: join(root, "claude-home") });
    expect(launch.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(session(s.id).writer).toBe("terminal-handoff");
    await expect(service.sessions.sendMessage(s.id, "from studio")).rejects.toMatchObject({ code: "read_only" });

    await typeInTerminal(0, "from the terminal");
    launcher.handles[0]!.exit();
    await until(() => session(s.id).writer === "workbench", "reclaimed on exit");
    expect(items(s.id).slice(-3).map((i) => [i.type, (i as { text?: string; markdown?: string; message?: string }).text ?? (i as { markdown?: string }).markdown ?? (i as { message?: string }).message])).toEqual([
      ["user", "from the terminal"],
      ["agent", "MOCK: from the terminal"],
      ["notice", "已从终端收回，导入了终端里新增的 2 条内容。"],
    ]);

    await service.sessions.sendMessage(s.id, "back in studio");
    await until(() => agentTexts(s.id).includes("MOCK: back in studio"), "reply after reclaim");
    expect(JSON.stringify(mock.requests.at(-1)!.body.messages)).toContain("MOCK: from the terminal");
  }, 180_000);

  it("closes the terminal when the person takes the session back at once", async () => {
    const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace, text: "one" });
    await until(() => session(s.id).status === "idle" && agentTexts(s.id).length === 1, "reply");
    await service.sessions.terminal(s.id, true);
    const handle = launcher.handles.at(-1)!;
    const back = await service.sessions.reclaim(s.id);
    expect(handle.killed).toBe(true);
    expect(back.writer).toBe("workbench");
    expect(items(s.id).at(-1)).toMatchObject({ type: "notice", message: "已从终端收回。" });
  }, 120_000);

  it("refuses while a reply is being generated", async () => {
    const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace, text: "[[slow]]" });
    await until(() => session(s.id).status === "running", "slow reply");
    await expect(service.sessions.terminal(s.id, true)).rejects.toMatchObject({ code: "conflict" });
    expect(session(s.id).writer).toBe("workbench");
    await claude.interrupt(s.id);
    await until(() => session(s.id).status === "idle", "interrupted turn settled");
  }, 120_000);
});

it("rolls back terminal history, cursor and writer, then imports once on retry", async () => {
  const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace });
  store.appendItem({ id: randomUUID(), sessionId: s.id, type: "user", text: "already saved", createdAt: new Date().toISOString() });
  const project = join(root, "claude-home", "projects", workspace.path.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const entry = (type: "user" | "assistant", content: unknown, parentUuid: string | null = null) => ({
    type, message: { role: type, content }, parentUuid, uuid: randomUUID(), cwd: workspace.path,
    sessionId: s.runtimeRef, timestamp: new Date().toISOString(), entrypoint: "cli",
  });
  const first = entry("user", "already saved");
  const transcript = join(project, `${s.runtimeRef}.jsonl`);
  writeFileSync(transcript, JSON.stringify(first) + "\n");
  await service.sessions.terminal(s.id, true);
  expect(store.getKv(handoffKey(s.id))?.value).toBe("1");
  const user = entry("user", "terminal question", first.uuid);
  const tool = entry("assistant", [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "echo test" } }], user.uuid);
  const result = entry("user", [{ type: "tool_result", tool_use_id: "tool-1", content: "fixture failure", is_error: true }], tool.uuid);
  const agent = entry("assistant", [{ type: "text", text: "terminal reply" }], result.uuid);
  writeFileSync(transcript, [first, user, tool, result, agent].map((row) => JSON.stringify(row)).join("\n") + "\n");
    const snapshot = () => ({ session: session(s.id), items: items(s.id), cursor: store.getKv(handoffKey(s.id)), seq: store.lastEventSeq() });
    const before = snapshot();
    const events: Array<{ event: HostEvent; transaction: boolean }> = [];
    const observe = (event: HostEvent) => events.push({ event, transaction: store.db.isTransaction });
    service.on("event", observe);
    try {
      store.db.exec("CREATE TEMP TRIGGER fail_reclaim BEFORE INSERT ON items WHEN NEW.type = 'agent' BEGIN SELECT RAISE(ABORT, 'injected reclaim failure'); END");
      try { await expect(service.sessions.reclaim(s.id)).rejects.toThrow("injected reclaim failure"); }
      finally { store.db.exec("DROP TRIGGER fail_reclaim"); }
      expect(snapshot()).toEqual(before);
      expect(events).toEqual([]);
      const back = await Promise.all([service.sessions.reclaim(s.id), service.sessions.reclaim(s.id)]);
      expect(back[0]).toEqual(back[1]);
      expect(back[0].writer).toBe("workbench");
      expect(store.getKv(handoffKey(s.id))?.value).toBe("");
      expect(items(s.id)).toHaveLength(before.items.length + 4);
      expect(events.map(({ event }) => event.type)).toEqual(["item.appended", "item.appended", "item.updated", "item.appended", "item.appended", "session.upserted"]);
      expect(events.every(({ transaction }) => !transaction)).toBe(true);
    } finally { service.off("event", observe); }

  expect(items(s.id).map((item) => item.type)).toEqual(["user", "user", "tool", "agent", "notice"]);
  expect(items(s.id)[2]).toMatchObject({ type: "tool", status: "failed", detail: "fixture failure" });
  expect(launcher.handles.at(-1)!.killed).toBe(true);
});

it.each([false, true])("rejects a vanished handoff transcript and allows retry (empty file: %s)", async (empty) => {
  const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace });
  const project = join(root, "claude-home", "projects", workspace.path.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const file = join(project, `${s.runtimeRef}.jsonl`);
  const entry = { type: "user", message: { role: "user", content: "already in transcript" }, parentUuid: null, uuid: randomUUID(), cwd: workspace.path, sessionId: s.runtimeRef, timestamp: new Date().toISOString(), entrypoint: "cli" };
  writeFileSync(file, empty ? "" : JSON.stringify(entry) + "\n");
  await service.sessions.terminal(s.id, true);
  const cursor = store.getKv(handoffKey(s.id));
  expect(cursor?.value).toBe(empty ? "0:present" : "1");
  const priorItems = items(s.id);
  const seq = store.lastEventSeq();
  const observe = vi.fn();
  service.on("event", observe);
  try {
    renameSync(file, file + ".saved");
    try { await expect(service.sessions.reclaim(s.id)).rejects.toThrow("找不到完整的 Claude 对话记录"); }
    finally { renameSync(file + ".saved", file); }
    expect(session(s.id).writer).toBe("terminal-handoff");
    expect(store.getKv(handoffKey(s.id))).toEqual(cursor);
    expect(items(s.id)).toEqual(priorItems);
    expect(store.lastEventSeq()).toBe(seq);
    expect(observe).not.toHaveBeenCalled();

    expect(await service.sessions.reclaim(s.id)).toMatchObject({ writer: "workbench" });
    expect(items(s.id).slice(priorItems.length)).toEqual([expect.objectContaining({ type: "notice", message: "已从终端收回。" })]);
    expect(store.getKv(handoffKey(s.id))?.value).toBe("");
  } finally { service.off("event", observe); }
});

it("reclaims a new session that never had a Claude transcript", async () => {
  const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace });
  await service.sessions.terminal(s.id, true);
  expect(store.getKv(handoffKey(s.id))?.value).toBe("0");
  expect(await service.sessions.reclaim(s.id)).toMatchObject({ writer: "workbench" });
  expect(items(s.id)).toEqual([expect.objectContaining({ type: "notice", message: "已从终端收回。" })]);
});

it("keeps missing Claude history blocked until a direct, matching confirmation, or restoration", async () => {
  const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace });
  const ref = s.runtimeRef!;
  store.appendItem({ id: randomUUID(), sessionId: s.id, type: "user", text: "prior input", createdAt: new Date().toISOString() });
  const before = items(s.id);
  const missing = { code: "conflict", details: { reason: "claude-history-missing", ref } };
  await expect(service.sessions.sendMessage(s.id, "draft", [], [], { fromPerson: true })).rejects.toMatchObject(missing);
  await expect(claude.sendMessage(s.id, "wake", [], { restartClaudeRef: ref })).rejects.toMatchObject(missing);
  await expect(claude.handoff(s.id)).rejects.toMatchObject(missing);
  await expect(claude.sendMessage(s.id, "stale", [], { fromPerson: true, restartClaudeRef: randomUUID() })).rejects.toThrow("已变化");
  expect(items(s.id)).toEqual(before);
  expect(session(s.id).runtimeRef).toBe(ref);
  const project = join(root, "claude-home", "projects", workspace.path.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const file = join(project, `${ref}.jsonl`);
  writeFileSync(file, "");
  expect((await claude.handoff(s.id)).command).toContain(`--resume ${ref}`);
  await claude.reclaim(s.id);
  renameSync(file, file + ".saved");
  await service.sessions.sendMessage(s.id, "draft", [], [], { fromPerson: true, restartClaudeRef: ref });
  await until(() => agentTexts(s.id).includes("MOCK: draft"), "reply on a new Claude thread");
  expect(session(s.id).runtimeRef).not.toBe(ref);
  expect(items(s.id).filter(i => i.type === "user").map(i => i.text)).toEqual(["prior input", "draft"]);
  expect(items(s.id).some(i => i.type === "notice" && i.message.includes("重新开始"))).toBe(true);
}, 90_000);
