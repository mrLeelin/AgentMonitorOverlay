import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { planeTicketChatId } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { openResponsibility, watchResponsibility } from "./responsibilityNavigation.js";

const call = vi.hoisted(() => vi.fn());
vi.mock("../host/client.js", () => ({ call }));
const link = { url: "http://localhost", token: "" };
beforeEach(() => { vi.stubGlobal("window", new EventTarget()); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("opens the requested tree even when a second collaboration reporting to it has higher inbox priority", async () => {
  const select = vi.fn(), navigate = vi.fn();
  const stop = watchResponsibility("task", "source", select);
  call.mockResolvedValueOnce({ chains: [
    { rootId: "helper", nodes: [{ id: "helper" }], contact: { kind: "task", id: "source" } },
    { rootId: "source", nodes: [{ id: "source" }, { id: "worker" }], contact: { kind: "task", id: "source" } },
  ] });
  await openResponsibility(link, "worker", { sessions: [] }, [], navigate);
  expect(select).toHaveBeenCalledExactlyOnceWith("source");
  expect(navigate).not.toHaveBeenCalled();
  stop();
});

it("switches from a draft or another conversation with the same bot before opening the selected chain", async () => {
  const wrong = vi.fn(), selected = vi.fn(), navigate = vi.fn();
  const stopDraft = watchResponsibility("bot", "bot", wrong);
  const stopOther = watchResponsibility("bot", "bot", wrong, "temp");
  const sessions = ["home", "temp"].map(id => ({ ...exampleSessions[0]!, id, taskId: "bot-task", archivedAt: null }));
  const bot = { id: "bot", name: "测试员", taskId: "bot-task", homeSessionId: "home", enabled: true, memory: "", purpose: "测试", profileId: "test", workspaceId: null };
  call.mockResolvedValueOnce({ chains: [{ rootId: "job", nodes: [{ id: "worker" }], contact: { kind: "bot", id: bot.id, sessionId: "home" } }] });
  await openResponsibility(link, "worker", { sessions }, [bot], navigate);
  expect(wrong).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "bot-task", sessionId: "home", botWorkspace: bot.id }));
  const stopHome = watchResponsibility("bot", "bot", selected, "home");
  expect(selected).toHaveBeenCalledExactlyOnceWith("job");
  stopHome(); stopOther(); stopDraft();
});

it("opens the exact ticket chat and chain when one Bot has several orders", async () => {
  const first = vi.fn(), second = vi.fn(), navigate = vi.fn();
  const stop = watchResponsibility("order", "first", first);
  const sessions = ["first", "second"].map(order => ({ ...exampleSessions[0]!, id: planeTicketChatId(order), taskId: "home", archivedAt: null }));
  const bot = { id: "bot", name: "测试员", taskId: "home", homeSessionId: null, enabled: true, memory: "", purpose: "测试", profileId: "test", workspaceId: null };
  call.mockResolvedValueOnce({ chains: [{ rootId: "root", nodes: [{ id: "root" }],
    contact: { kind: "order", id: "second", sessionId: planeTicketChatId("second") } }] });
  await openResponsibility(link, "root", { sessions }, [bot], navigate);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "home", botWorkspace: "bot", sessionId: planeTicketChatId("second") }));
  const stopSecond = watchResponsibility("order", "second", second);
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledExactlyOnceWith("root");
  stopSecond();
  stop();
});

it("links a separate coordinator back to the original task without attaching the coordinator's session to it", async () => {
  const select = vi.fn(), navigate = vi.fn();
  call.mockResolvedValueOnce({ chains: [
    { rootId: "helper", nodes: [{ id: "helper", sessionId: "helper-session" }], contact: { kind: "task", id: "source" } },
  ] });
  await openResponsibility(link, "helper", { sessions: [] }, [], navigate);
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "task", taskId: "source", sessionId: undefined, nav: expect.any(Number) });
  const stop = watchResponsibility("task", "source", select);
  expect(select).toHaveBeenCalledExactlyOnceWith("helper");
  stop();
});
