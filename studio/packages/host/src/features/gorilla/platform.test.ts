import type { ForkOptions } from "node:child_process";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import { Store } from "../../store/store.js";
import type { PlatformHost } from "../../platform-host.js";
import { GorillaTeamBoard } from "./board.js";
import { GorillaChatHub, HubFailure } from "./chat-hub.js";

const sent = vi.hoisted(() => [] as unknown[]);
vi.mock("node:child_process", async (importOriginal) => {
  const node = await importOriginal<typeof import("node:child_process")>();
  return {
    ...node,
    fork(file: string, args: string[], options: ForkOptions) {
      const child = node.fork(file, args, options);
      if (args[0] === "gorilla") {
        const send = child.send.bind(child);
        vi.spyOn(child, "send").mockImplementation((...params: Parameters<typeof child.send>) => {
          sent.push(params[0]);
          return send(...params);
        });
      }
      return child;
    },
  };
});

function fixture() {
  sent.length = 0;
  const store = new Store(":memory:");
  const host = { store, options: { credentials: { read: () => "fixture-board-key" } } } as unknown as PlatformHost;
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("test must supply a response"));
  onTestFinished(async () => {
    fetch.mockRestore();
    unbind();
    try { await manager.stop(); }
    finally { store.close(); }
  });
  return { manager, fetch, board: new GorillaTeamBoard(host), chat: new GorillaChatHub(store, () => {}) };
}

const receipt = z.object({ message_ids: z.array(z.string()).min(1) });

it("runs board and chat on Host transport with only chat operation names crossing IPC", async () => {
  const { board, chat, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json({ projects: [{ id: "pj_fixture", name: "项目" }] }));
  await expect(board.projects()).resolves.toEqual({ projects: [{ id: "pj_fixture", name: "项目" }] });

  fetch.mockResolvedValueOnce(Response.json({ message_ids: ["msg_1"] }));
  const text = "fixture private message";
  await expect(chat.request("POST", "/conversations/fixture%20group/messages", receipt, {
    token: "fixture-chat-token", body: { text },
  })).resolves.toEqual({ message_ids: ["msg_1"] });
  fetch.mockResolvedValueOnce(Response.json({ agent: { id: "rb_fixture" } }));
  await expect(chat.request("PATCH", "/me", z.object({ agent: z.object({ id: z.string() }) }), {
    token: "fixture-chat-token", body: { name: "fixture" },
  })).resolves.toEqual({ agent: { id: "rb_fixture" } });

  const [boardCall, sendCall, patchCall] = fetch.mock.calls;
  expect(new URL(String(boardCall?.[0])).pathname).toBe("/ai/api/board/agent/projects");
  expect(boardCall?.[1]).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Bearer fixture-board-key" } });
  expect(String(sendCall?.[0])).toBe("https://messages.dxx.cn/api/v1/agent-hub/agent/v1/conversations/fixture%20group/messages");
  expect(sendCall?.[1]).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal),
    headers: { "x-agent-token": "fixture-chat-token", "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  expect(patchCall?.[1]).toMatchObject({ method: "PATCH", redirect: "error" });
  expect(sent).toEqual([
    expect.objectContaining({ operation: "gorilla.projects", input: { projects: [{ id: "pj_fixture", name: "项目" }] } }),
    expect.objectContaining({ operation: "gorilla.chatPlan", input: { operation: "send" } }),
    expect.objectContaining({ operation: "gorilla.chatPlan", input: { operation: "profile" } }),
  ]);
});

it("retains chat HTTP errors and receipt validation and rejects a relative route escape", async () => {
  const { chat, fetch } = fixture();
  await expect(chat.request("POST", "/conversations/%2e%2e/messages", receipt)).rejects.toMatchObject({ code: "bad_request" });
  expect(fetch).not.toHaveBeenCalled();
  expect(sent).toEqual([]);

  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(chat.request("GET", "/me", z.unknown(), { token: "fixture" })).rejects.toBeInstanceOf(HubFailure);
  fetch.mockResolvedValueOnce(Response.json({ message_ids: [] }));
  await expect(chat.request("POST", "/conversations/g/messages", receipt, { token: "fixture", body: { text: "fixture" } })).rejects.toBeInstanceOf(z.ZodError);
});

it("cancels a long poll and denies subsequent sends with chat or its platform disabled", async () => {
  const { chat, manager, fetch } = fixture();
  let ready!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => { ready = resolve; });
  fetch.mockImplementationOnce((_url, options) => new Promise<Response>((_resolve, reject) => {
    const signal = options!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    ready(signal);
  }));
  const controller = new AbortController();
  const polling = chat.request("GET", "/events?wait=25&max=1", z.unknown(), { token: "fixture", signal: controller.signal, wait: 35_000 });
  const transportSignal = await started;
  expect(String(fetch.mock.calls[0]?.[0])).toContain("/events?wait=25&max=1");
  expect(sent).toEqual([expect.objectContaining({ operation: "gorilla.chatPlan", input: { operation: "poll" } })]);
  await manager.change("chat", { action: "disable" });
  controller.abort();
  await expect(polling).rejects.toMatchObject({ name: "AbortError" });
  expect(transportSignal.aborted).toBe(true);
  const send = () => chat.request("POST", "/conversations/g/messages", receipt, { token: "fixture", body: { text: "fixture" } });
  await expect(send()).rejects.toMatchObject({ code: "read_only" });
  await manager.change("orders", { action: "disable" });
  await manager.change("gorilla", { action: "disable" });
  await expect(send()).rejects.toMatchObject({ code: "read_only" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("cancels while awaiting a request plan without waiting for the worker or sending a request", async () => {
  const { chat, manager, fetch } = fixture();
  let finishPlan!: (error: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => { finishPlan = reject; });
  const plan = vi.spyOn(manager, "call").mockImplementationOnce(() => pending);
  const controller = new AbortController();
  const polling = chat.request("GET", "/events?wait=25&max=1", z.unknown(), { signal: controller.signal, wait: 35_000 });
  expect(plan).toHaveBeenCalledTimes(1);
  controller.abort();
  try { await expect(polling).rejects.toMatchObject({ name: "AbortError" }); }
  finally { finishPlan(new Error("fixture plan ended")); }
  expect(fetch).not.toHaveBeenCalled();
});
