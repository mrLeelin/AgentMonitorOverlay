import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fakeAcpAgent, removeTempDir, startMockAnthropic } from "@amo-studio/testkit";
import type { DshStatus, ModelProfile, Session, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { startHost, type RunningHost } from "../../host-process.js";
import { FakeServers } from "../codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../credentials.js";
import { checkDeepSeekKey, deepSeekClient } from "./api.js";

let host: RunningHost | undefined, root: string | undefined;
afterEach(async () => { vi.unstubAllGlobals(); await host?.shutdown(); host = undefined; if (root) removeTempDir(root); root = undefined; });

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${host!.info.url}${path}`, { method, headers: { authorization: `Bearer ${host!.token}`, "content-type": "application/json", connection: "close" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await res.json(); if (!res.ok) throw new Error(JSON.stringify(data)); return data as T;
}

it("saves the API direct 「单次回复上限」 and refuses values it cannot send", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-max-output-"));
  host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }) });
  expect(await call<DshStatus>("PUT", "/api/dsh", { source: "api" })).toMatchObject({ source: "api", maxOutputTokens: 16384 });
  expect(await call<DshStatus>("PUT", "/api/dsh", { maxOutputTokens: 32768 })).toMatchObject({ source: "api", maxOutputTokens: 32768 });
  expect(await call<DshStatus>("GET", "/api/dsh")).toMatchObject({ maxOutputTokens: 32768 });
  await expect(call("PUT", "/api/dsh", { maxOutputTokens: 200_000 })).rejects.toThrow(/单次回复上限/);
  await expect(call("PUT", "/api/dsh", { maxOutputTokens: "big" })).rejects.toThrow(/单次回复上限/);
  expect(await call<DshStatus>("PUT", "/api/dsh", { maxOutputTokens: null })).toMatchObject({ maxOutputTokens: 16384 });
});

it("adds API direct without DSH and persists the selection across Host restarts", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-selection-"));
  const profiles: ModelProfile[] = [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }];
  const options = { dataDir: join(root, "data"), port: 0, profiles, servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }) };
  host = await startHost(options);
  expect(await call<DshStatus>("PUT", "/api/dsh", { source: "api" })).toMatchObject({ source: "api", active: { kind: "api" }, unavailable: null, auth: "key" });
  expect((await call<StateSnapshot>("GET", "/api/state")).profiles[0]).toMatchObject({ runtime: "deepseek", model: "deepseek-flash" });
  expect(await call("GET", "/api/profiles/dsh-deepseek/choices")).toMatchObject({ defaultPermission: "read-only", source: "builtin" });
  mkdirSync(join(root, "ws"));
  const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
  const { task } = await call<{ task: Task }>("POST", "/api/tasks", { title: "direct", workspaceId: ws.id });
  const session = await call<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "dsh-deepseek" });
  expect(session.runtime).toBe("deepseek");
  await host.shutdown(); host = await startHost(options);
  expect((await call<DshStatus>("GET", "/api/dsh")).source).toBe("api");
  await call("PUT", "/api/dsh", { source: "auto" });
  expect(await call("GET", `/api/sessions/${session.id}/choices`)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: "deepseek-flash" })]) });
  expect((await call<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.runtime).toBe("deepseek");
  expect((await call<StateSnapshot>("GET", "/api/state")).profiles[0]?.runtime).toBe("dsh");
});

it("keeps an existing DSH session on ACP when the next session selects API", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-dsh-direct-switch-"));
  mkdirSync(join(root, "ws"));
  host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), dshAgent: fakeAcpAgent() });
  const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
  const { task } = await call<{ task: Task }>("POST", "/api/tasks", { title: "old", workspaceId: ws.id });
  const s = await call<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "dsh-deepseek" });
  await call("PUT", "/api/dsh", { source: "api" });
  expect(await call("GET", `/api/sessions/${s.id}/choices`)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: "deepseek-official/deepseek-v4-flash" })]) });
  expect(await call("POST", `/api/sessions/${s.id}/messages`, { text: "still ACP" })).toMatchObject({ mode: "start" });
  const end = Date.now() + 5000;
  while ((await call<StateSnapshot>("GET", "/api/state")).sessions.find((x) => x.id === s.id)?.status !== "idle") { if (Date.now() > end) throw new Error("ACP did not settle"); await new Promise((r) => setTimeout(r, 20)); }
  expect(JSON.stringify(await call("GET", `/api/sessions/${s.id}/items`))).toContain("MOCK-DSH: still ACP");
});

it("checks the key using only the unbilled model-list endpoint", async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }] })));
  vi.stubGlobal("fetch", fetchMock);
  await checkDeepSeekKey("test-key");
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.deepseek.com/models");
});

it("runs the actual Host's AMO tools with the direct session's identity over HTTP", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-amo-")); mkdirSync(join(root, "ws"));
  const mock = await startMockAnthropic({ script: (req) => req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "mcp__amo__amo_whoami", input: {} } });
  try {
    host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), deepseekClient: (key) => deepSeekClient(key, mock.baseUrl) });
    await call("PUT", "/api/dsh", { source: "api" });
    const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
    const { task, session } = await call<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "direct AMO identity", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", text: "who am I" } });
    const end = Date.now() + 6000;
    for (;;) {
      const status = (await call<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.status;
      if (status === "error") throw new Error(JSON.stringify(await call("GET", `/api/sessions/${session.id}/items`)));
      if (status === "completed") break;
      if (Date.now() > end) throw new Error("Direct Host did not settle"); await new Promise((r) => setTimeout(r, 20));
    }
    const items = JSON.stringify(await call("GET", `/api/sessions/${session.id}/items`));
    expect(items).toContain(task.id); expect(items).toContain("mcp__amo__amo_whoami");
  } finally { await host?.shutdown(); host = undefined; await mock.close(); }
});
