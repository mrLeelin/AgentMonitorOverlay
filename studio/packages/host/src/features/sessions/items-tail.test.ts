import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { sessionsRoutes } from "./routes.js";

// GET /api/sessions/:id/items?tail=n (2026-10-24): Focus reads a session's latest, not its whole log.

const PROFILES: ModelProfile[] = [{ id: "p", label: "P", runtime: "codex", provider: null, model: null }];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let session: Session;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-tail-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  const ws = store.addWorkspace({ path: root, name: "alpha" });
  const task = store.createTask({ title: "Long", workspaceId: ws.id });
  session = store.createSession({ taskId: task.id, topicId: null, runtime: "codex", profileId: "p", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, parentId: null, kind: "main" });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

describe("a session's latest items", () => {
  function page(query: string, id = session.id) {
    const target = sessionsRoutes(service).find(r => r.method === "GET" && r.path === "/api/sessions/:id/items")!;
    return target.handle({ method: "GET", path: target.path, params: { id }, query: new URLSearchParams(query), body: undefined }) as { id: string; seq: number }[];
  }

  it("seeks strictly before the cursor despite sequence gaps, pending items and newly appended replies", () => {
    const base = { sessionId: session.id, createdAt: "2026-10-24T10:00:00.000Z" };
    store.appendItem({ ...base, id: "pending", type: "question", source: "codex-input", state: "pending", questions: [] });
    const add = (id: string) => store.appendItem({ ...base, id, type: "agent", markdown: id, streaming: false });
    ["a", "b", "c", "d", "e", "f"].forEach(add);
    store.db.prepare("DELETE FROM items WHERE id = ?").run("c");
    const tail = page("tail=2");
    expect(tail.map(i => i.id)).toEqual(["pending", "e", "f"]);
    add("new");
    const middle = page("tail=2&before=" + tail.at(-2)!.seq);
    expect(middle.map(i => i.id)).toEqual(["b", "d"]);
    const oldest = page("tail=3&before=" + middle[0]!.seq);
    expect(oldest.map(i => i.id)).toEqual(["pending", "a"]);
    expect(page("tail=2&before=" + oldest[0]!.seq)).toEqual([]);
    expect(() => page("tail=2&before=3", "unknown")).toThrow();
  });

  it("includes at most one earlier plan only on request and never looks past a clear", () => {
    const base = { sessionId: session.id, createdAt: session.createdAt };
    const reply = (id: string, markdown = id) => store.appendItem({ ...base, id, type: "agent", markdown, streaming: false });
    const plan = { ...base, type: "tool", name: "update_plan", status: "completed", summary: "0/1 已完成", detail: "→ 运行测试" } as const;
    const recent = () => page("tail=2&includePlan=1").map(i => i.id);
    store.appendItem({ ...plan, id: "native" });
    reply("invalid", "描述 ```amo-plan");
    store.appendItem({ ...plan, id: "failed", status: "failed" });
    reply("a");
    expect(page("tail=2").map(i => i.id)).toEqual(["failed", "a"]);
    expect(recent()).toEqual(["native", "failed", "a"]);
    const transient = store.appendItem({ ...plan, id: "pending-plan", status: "running" });
    expect(recent()).toEqual(["native", "a", "pending-plan"]);
    if (transient.type === "tool") store.replaceItem({ ...transient, status: "failed" });
    reply("after");
    expect(recent()).toEqual(["native", "pending-plan", "after"]);
    const message = reply("message", "```amo-plan\n✓ 验证\n```");
    expect(recent()).toEqual(["after", "message"]);
    reply("b");
    reply("c");
    expect(recent()).toEqual(["message", "b", "c"]);
    expect(page("tail=1&includePlan=1&before=" + message.seq).map(i => i.id)).toEqual(["after"]);
    store.appendItem({ ...plan, id: "clear", summary: "0/0 已完成", detail: "" });
    expect(recent()).toEqual(["c", "clear"]);
    reply("d");
    reply("e");
    expect(recent()).toEqual(["d", "e"]);
  });

  it("returns only the trailing failures or current turn's confirmed edit paths for work alerts", () => {
    const base = { sessionId: session.id, createdAt: session.createdAt };
    const turn = (id: string, state: "running" | "completed" | "failed" | "interrupted") =>
      store.appendItem({ ...base, type: "turn", id, turnId: id, state, startedAt: session.createdAt });
    const edit = (id: string, path: string, status: "completed" | "failed" = "completed") => store.appendItem({
      ...base, type: "tool", id, name: "edit", status, summary: "patch", files: [{ path, added: 1, removed: 0, change: "update", diff: "+secret" }],
    });
    const alerts = () => service.sessions.workAlerts(session.id);
    expect(alerts()).toEqual({ failed: 0, paths: [] });
    turn("first", "completed");
    edit("old", "past.ts");
    turn("one", "failed");
    turn("stop", "interrupted");
    turn("two", "failed");
    turn("three", "failed");
    expect(alerts()).toEqual({ failed: 2, paths: [] });
    turn("retry", "running");
    edit("fail", "failed.ts", "failed");
    edit("edit1", "current.ts");
    edit("edit2", "current.ts");
    expect(alerts()).toEqual({ failed: 0, paths: ["current.ts"] });
    turn("done", "completed");
    expect(alerts()).toEqual({ failed: 0, paths: [] });
  });

  it("finds older completed edits independently of the visible page", () => {
    const common = { sessionId: session.id, createdAt: "2026-10-24T10:00:00.000Z", type: "tool", summary: "test", name: "edit", status: "completed" } as const;
    const files = [{ path: "main.ts", change: "update" as const, added: 1, removed: 0 }];
    store.appendItem({ ...common, id: "failed", status: "failed", files });
    store.appendItem({ ...common, id: "empty", files: [] });
    store.appendItem({ ...common, id: "first", files });
    store.appendItem({ ...common, id: "second", name: "write", files });
    store.appendItem({ ...common, id: "shell", name: "shell", files });
    expect(page("edits=1&first=1").map(i => i.id)).toEqual(["first"]);
    expect(page("edits=1").map(i => i.id)).toEqual(["first", "second"]);
    expect(() => page("edits=1&tail=5")).toThrow(/edits/);
  });

  it("rejects invalid backward cursors and limits rather than falling back to a full read", () => {
    for (const query of ["before=0&tail=1", "before=-1&tail=1", "before=1.5&tail=2", "before=bad&tail=2", "before=2", "before=2&tail=1001", "before=3&tail=0", "before=4&tail=1&after=0"]) {
      expect(() => page(query)).toThrow(/before/);
    }
  });

  it("gives the last n oldest first, with the questions and approvals still waiting from before them", () => {
    const at = "2026-10-24T10:00:00.000Z";
    const add = (id: string, extra: Record<string, unknown>) => store.appendItem({ id, sessionId: session.id, createdAt: at, ...extra } as never);
    add("q-old", { type: "question", source: "codex-input", state: "answered", questions: [] });
    add("q-wait", { type: "question", source: "codex-input", state: "pending", questions: [] });
    add("ap-wait", { type: "approval", state: "pending", kind: "command", summary: "npm test" });
    for (let n = 0; n < 10; n++) add(`a${n}`, { type: "agent", markdown: `reply ${n}`, streaming: false });

    expect(service.sessions.items(session.id).map((i) => i.id)).toHaveLength(13);
    expect(service.sessions.items(session.id, 0, 3).map((i) => i.id)).toEqual(["q-wait", "ap-wait", "a7", "a8", "a9"]);
    // Within the last n already: once.
    const replies = Array.from({ length: 10 }, (_, n) => `a${n}`);
    expect(service.sessions.items(session.id, 0, 11).map((i) => i.id)).toEqual(["q-wait", "ap-wait", ...replies]);
    expect(store.listLastItems(session.id, 2).map((i) => i.id)).toEqual(["a8", "a9"]);
  });
});
