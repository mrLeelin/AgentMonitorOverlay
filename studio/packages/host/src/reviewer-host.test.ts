import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { GitReviewComment, HostEvent, StateSnapshot, ViewOpenResult, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostAlreadyRunningError, hostPaths, readHostInfo } from "./host-files.js";
import { HostPortInUseError } from "./desktop/server.js";
import { startReviewerHost, type RunningReviewerHost } from "./reviewer-host.js";
import { LocalGitReview } from "./features/gitreview/local.js";
import { Store } from "./store/store.js";

vi.mock("./host-process.js", () => { throw new Error("Reviewer must not load the Studio startup module"); });
vi.mock("./service.js", () => { throw new Error("Reviewer must not load HostService"); });
vi.mock("./runtime/credentials.js", () => { throw new Error("Reviewer must not load model credentials"); });
vi.mock("./features/index.js", () => { throw new Error("Reviewer must not load the Studio feature registry"); });

let root: string;
let dataDir: string;
let workspace: string;
const running: RunningReviewerHost[] = [];
const seen: HostEvent[] = [];
async function boot(dir = dataDir, port = 0) {
  const host = await startReviewerHost({ dataDir: dir, port, onEvent: e => seen.push(e) });
  running.push(host);
  return host;
}
function request(host: RunningReviewerHost, path: string, input?: unknown) {
  return fetch(host.info.url + path, {
    method: input === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + host.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify(input),
  });
}
async function read<T>(host: RunningReviewerHost, path: string, input?: unknown) {
  const res = await request(host, path, input);
  expect(res.status, path).toBe(200);
  return await res.json() as T;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-test-"));
  dataDir = join(root, "data");
  workspace = join(root, "work");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "notes.md"), "# Plan\n");
  seen.length = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of running.splice(0)) await host.shutdown();
  removeTempDir(root);
});

describe("standalone Reviewer Host", () => {
  it("keeps authenticated local routes with no Studio tasks, model credentials, MCP or session writes", async () => {
    const host = await boot();
    const paths = hostPaths(dataDir);
    expect(readHostInfo(dataDir)).toEqual(host.info);
    for (const path of [paths.mcpToken, paths.codex, paths.claudeHome, paths.dsh]) expect(existsSync(path)).toBe(false);
    expect((await fetch(host.info.url + "/api/state")).status).toBe(401);
    expect(await (await fetch(host.info.url + "/api/health")).json()).toMatchObject({ ok: true, running: 0 });
    expect(await read(host, "/api/state")).toMatchObject({ profiles: [], topics: [], sessions: [], tasks: [], workspaces: [] });
    for (const path of ["/api/credentials", "/api/bots", "/api/team-board", "/api/workspaces/w/git/rehearsal", "/api/sessions/s/changes", "/api/viewpacks?sessionId=s"]) {
      expect((await request(host, path)).status, path).toBe(404);
    }
    for (const path of ["/mcp", "/api/shutdown", "/api/tasks", "/api/workspaces/w/review-comments/send", "/api/workspaces/w/visual-return", "/api/workspaces/w/git/selection"]) {
      expect((await request(host, path, {})).status, path).toBe(404);
    }
    const ws = await read<Workspace>(host, "/api/workspaces", { path: workspace });
    expect((await request(host, "/api/workspaces/" + ws.id + "/visual-review", { taskId: "missing" })).status).toBe(409);
    expect((await request(host, "/api/review/open", { workspaceId: ws.id, file: "notes.md", mode: "file", sessionId: "missing" })).status).toBe(404);
  });

  it("leaves legacy conversation data unread by the standalone workbench and intact for its owner", async () => {
    mkdirSync(dataDir);
    const file = hostPaths(dataDir).db;
    const seed = new Store(file);
    const { ws, task, session } = (() => {
      try {
        const ws = seed.addWorkspace({ name: "legacy", path: workspace });
        const task = seed.createTask({ title: "legacy task", workspaceId: ws.id });
        const session = seed.createSession({ taskId: task.id, topicId: null, workspaceId: ws.id, cwd: workspace, parentId: null,
          kind: "main", title: "legacy session", runtime: "codex", profileId: "legacy", status: "idle", writer: "workbench", runtimeRef: null });
        return { ws, task, session };
      } finally { seed.close(); }
    })();
    const host = await boot();
    expect(await read(host, "/api/state")).toMatchObject({ workspaces: [{ id: ws.id }], tasks: [], sessions: [] });
    const path = "/api/workspaces/" + ws.id;
    expect((await request(host, path + "/git/status?worktree=" + session.id)).status).toBe(404);
    expect((await request(host, path + "/visual-review", { taskId: task.id })).status).toBe(409);
    expect((await request(host, "/api/viewpacks", { sessionId: session.id, items: [{ kind: "file", path: "notes.md" }] })).status).toBe(404);
    expect((await request(host, "/api/review/open", { mode: "file", file: "notes.md", workspaceId: ws.id, sessionId: session.id })).status).toBe(404);
    expect(seen).toEqual([]);
    await host.shutdown();
    const after = new Store(file);
    try {
      expect(after.getTask(task.id)).toEqual(task);
      expect(after.getSession(session.id)).toEqual(session);
      expect(after.listViewPacks(session.id)).toEqual([]);
    } finally { after.close(); }
  });

  it("replays opens, serves a local pack and preserves drafts and the CLI token after restart", async () => {
    const host = await boot();
    await host.openReview({ path: workspace, mode: "file", file: "notes.md" });
    const snapshot = await read<StateSnapshot>(host, "/api/state");
    const ws = snapshot.workspaces[0]!;
    expect(seen.map(e => e.type)).toEqual(["workspace.upserted", "review.open"]);
    const messages: HostEvent[] = [];
    const socket = new WebSocket(host.info.url.replace("http:", "ws:") + "/api/events?since=0&token=" + host.token);
    socket.on("message", data => messages.push(JSON.parse(data.toString())));
    try {
      await once(socket, "open");
      await vi.waitFor(() => expect(messages).toEqual(seen));
      const { pack } = await read<ViewOpenResult>(host, "/api/viewpacks", { workspaceId: ws.id, items: [{ kind: "file", path: "notes.md", line: 1 }] });
      expect(await read(host, "/api/viewpacks/" + pack.id)).toEqual(pack);
      await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({ type: "viewpack.open", packId: pack.id }));
      expect(messages.map(e => e.seq)).toEqual(seen.map(e => e.seq));
      const path = "/api/workspaces/" + ws.id + "/review-comments";
      const note = await read<GitReviewComment>(host, path, { range: "file", path: "notes.md", side: "new", line: 1, lineText: "# Plan", note: "核对范围" });
      await Promise.all([host.shutdown(), host.shutdown()]);
      expect(readHostInfo(dataDir)).toBeNull();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
      const next = await boot();
      expect(next.token === host.token).toBe(true);
      expect(await read(next, path)).toEqual([note]);
      expect(await read(next, path + "/copy", { ids: [note.id] })).toMatchObject({ text: expect.stringContaining("核对范围"), sent: [{ state: "sent", sessionId: null }] });
    } finally { socket.terminate(); }
  });

  it("keeps the active owner on a collision and releases a failed startup's lock", async () => {
    const active = await boot();
    await expect(boot()).rejects.toBeInstanceOf(HostAlreadyRunningError);
    const other = join(root, "retry");
    await expect(boot(other, active.info.port)).rejects.toBeInstanceOf(HostPortInUseError);
    expect(readHostInfo(dataDir)).toEqual(active.info);
    expect(existsSync(hostPaths(other).lock)).toBe(false);
    expect(readHostInfo(other)).toBeNull();
    expect((await boot(other)).info.port).not.toBe(active.info.port);
  });

  it("drains admitted work before closing the database and rejects new opens during shutdown", async () => {
    const host = await boot();
    const open = LocalGitReview.prototype.openReview;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const spy = vi.spyOn(LocalGitReview.prototype, "openReview").mockImplementationOnce(async function (this: LocalGitReview, input) {
      await gate;
      return open.call(this, input);
    });
    const pending = host.openReview({ path: workspace, mode: "file", file: "notes.md" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
    const closing = host.shutdown();
    try {
      expect(existsSync(hostPaths(dataDir).lock)).toBe(true);
      await expect(host.openReview({ path: workspace })).rejects.toThrow("正在关闭");
    } finally { resume(); }
    await pending;
    await closing;
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
  });
});
