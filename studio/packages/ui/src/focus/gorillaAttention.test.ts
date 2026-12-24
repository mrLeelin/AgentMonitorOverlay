import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { EntrySettings } from "../shell/entries.js";
import type { InternalPluginStatus } from "@amo-studio/protocol";
import { useGorillaAttention } from "./gorillaAttention.js";

const { loaders, call } = vi.hoisted(() => ({
  loaders: [] as Array<(() => Promise<unknown>) | null>,
  call: vi.fn(async (link: unknown, route: string) => ({ link, route })),
}));
vi.mock("../host/client.js", () => ({ call }));
vi.mock("../host/live.js", () => ({
  useLiveResource: ({ initial, load }: { initial: unknown; load: (() => Promise<unknown>) | null }) => {
    loaders.push(load);
    return [initial, undefined, () => {}];
  },
}));

const link = { url: "http://focus.invalid", token: "test" };

function Probe({ settings }: { settings: EntrySettings }) {
  useGorillaAttention(link, settings);
  return null;
}

it("selects attention requests independently from the live plugin grants and board switch", async () => {
  const gorilla: InternalPluginStatus = {
    id: "gorilla", name: "测试连接器", description: "", version: "1.0.0", apiVersion: 1,
    permissions: ["gorilla.board"], tools: [], events: [], installed: true, enabled: true,
    state: "ready", preferences: { sessionTool: false, autoRefresh: false },
  };
  const chat: InternalPluginStatus = { ...gorilla, id: "chat", permissions: ["chat.messaging"], requires: ["gorilla"] };
  const orders: InternalPluginStatus = { ...gorilla, id: "orders", permissions: ["orders.manage"], requires: ["gorilla"] };
  async function requested(internalPlugins: InternalPluginStatus[], teamTasksEnabled = true) {
    call.mockClear();
    loaders.length = 0;
    renderToStaticMarkup(createElement(Probe, { settings: { internalPlugins, teamTasksEnabled } }));
    for (const load of loaders) if (load) await load();
    return call.mock.calls.map(([, route]) => route);
  }
  expect(await requested([gorilla, chat], false)).toEqual(["GET /api/gorilla/chat/attention"]);
  expect(await requested([gorilla, orders, { ...chat, permissions: [] }])).toEqual(["GET /api/team-board/intake-center"]);
  expect(await requested([gorilla])).toEqual([]);
  expect(await requested([gorilla, orders], false)).toEqual([]);
  expect(await requested([gorilla, orders, chat])).toEqual(["GET /api/gorilla/chat/attention", "GET /api/team-board/intake-center"]);
});
