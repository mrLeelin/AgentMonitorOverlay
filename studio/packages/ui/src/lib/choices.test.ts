import { afterEach, expect, it, vi } from "vitest";
import type { HostLink } from "../host/client.js";
import { draftPermission, executionChoices, recheckChoices, loadChoices, refreshProfileChoices, reloadProfileChoices } from "./choices.js";
import type { ModelProfile } from "@amo-studio/protocol";

it("carries a draft's restrictions across models and refuses incompatible channels", () => {
  const profiles: ModelProfile[] = (["codex", "claude", "pi", "dsh", "codex"] as const).map((runtime, i) => ({ id: String(i), label: runtime, runtime, provider: null, model: null }));
  expect(draftPermission("read-only", profiles, "0", "4")).toBe("read-only");
  expect(draftPermission("read-only", profiles, "0", "1")).toBe("plan");
  expect(draftPermission("plan", profiles, "1", "2")).toBeNull();
  // DSH cannot enforce per-command approvals. A switched draft preserves the narrower available permission.
  expect(draftPermission("workspace-write", profiles, "0", "3")).toBe("read-only");
  expect(draftPermission("full-auto", profiles, "0", "3")).toBeUndefined();
  expect(executionChoices(null, "dsh", "standard")).toMatchObject({permission:"read-only",follow:"仅支持只读"});
  expect(executionChoices(null, "claude", "standard")).toMatchObject({permission:"default",follow:"跟随 · 需要审批"});
  expect(executionChoices(null, "pi", "standard").permission).toBeUndefined();
});

const call = vi.hoisted(() => vi.fn());
vi.mock("../host/client.js", () => ({ call }));
const link = {} as HostLink;
const pending = { effortsPending: true, models: [{ id: "gpt-6.3-astra", efforts: ["none"] }] };
const ready = { models: [{ id: "gpt-6.3-astra", efforts: ["low", "high"] }] };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("refreshes open pickers after a slow GPT catalog without persisting provisional efforts", async () => {
  vi.useFakeTimers();
  const dispatchEvent = vi.fn(), setItem = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("localStorage", { setItem });
  call.mockResolvedValueOnce(pending).mockResolvedValueOnce(ready);
  expect(await loadChoices(link, "relay")).toEqual(pending);
  expect(setItem).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(dispatchEvent).toHaveBeenCalledOnce();
  expect(await loadChoices(link, "relay")).toEqual(ready);
  expect(setItem).toHaveBeenCalledWith("amo.choices.relay", JSON.stringify(ready));
  expect(call).toHaveBeenCalledTimes(2);
});

it("ignores a late retry after a channel refresh", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  let finish!: () => void;
  const late = new Promise(resolve => { finish = () => resolve({ models: [] }); });
  call.mockResolvedValueOnce(pending).mockReturnValueOnce(late).mockResolvedValueOnce(ready);
  await loadChoices(link, "changed");
  await vi.advanceTimersByTimeAsync(1000);
  reloadProfileChoices("changed");
  await loadChoices(link, "changed");
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(await loadChoices(link, "changed")).toEqual(ready);
});

it("refreshes remote choices in place without clearing existing cache on failure", async () => {
  const dispatchEvent = vi.fn(), setItem = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("localStorage", { setItem });
  const initial = { profileId: "p1", models: [{ id: "m-1", label: "M1", efforts: [] }], permissions: [], defaultPermission: "", source: "cli" as const };
  const updated = { ...initial, models: [...initial.models, { id: "m-2", label: "M2", efforts: [] }] };
  call.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(updated);

  expect(await loadChoices(link, "p1")).toEqual(initial);
  await expect(refreshProfileChoices(link, "p1")).rejects.toThrow("timeout");
  // Existing cache remains intact when refresh fails.
  expect(await loadChoices(link, "p1")).toEqual(initial);

  expect(await refreshProfileChoices(link, "p1")).toEqual(updated);
  expect(call).toHaveBeenLastCalledWith(link, "GET /api/profiles/:id/choices", { id: "p1" }, undefined, { refresh: "1" });
  expect(await loadChoices(link, "p1")).toEqual(updated);
  expect(setItem).toHaveBeenLastCalledWith("amo.choices.p1", JSON.stringify(updated));
  expect(dispatchEvent).toHaveBeenCalledOnce();
});

it("coalesces picker opens, keeps the last working list on failure and publishes a later change", async () => {
  vi.useFakeTimers();
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("localStorage", { setItem: vi.fn() });
  const old = { ...ready, source: "cli" };
  call.mockResolvedValueOnce(old).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...ready, source: "builtin" }).mockResolvedValueOnce({ ...old, models: [{ id: "new" }] });
  await loadChoices(link, "auto");
  await Promise.all([recheckChoices(link, "auto"), recheckChoices(link, "auto")]);
  await recheckChoices(link, "auto");
  expect(call).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5100);
  await recheckChoices(link, "auto");
  expect(await loadChoices(link, "auto")).toEqual(old);
  await vi.advanceTimersByTimeAsync(5100);
  await recheckChoices(link, "auto");
  expect((await loadChoices(link, "auto")).models[0]?.id).toBe("new");
  expect(dispatchEvent).toHaveBeenCalledTimes(1);
});
