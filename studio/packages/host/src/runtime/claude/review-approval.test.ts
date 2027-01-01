import { expect, it, vi } from "vitest";
import { ClaudeAsks } from "./asks.js";
import type { ClaudeCore } from "./core.js";
import type { Live } from "./live.js";
import { MESSAGE_PURPOSE_PREFIX } from "../../store/kv-keys.js";

function fixture() {
  const task = { id: "reviewer", managerTaskId: "lead", lead: false };
  const grants = new Map([["task.ownership:reviewer", JSON.stringify({ phase: "review" })], ["task.execution-permission:reviewer", "read-only"]]);
  const session = { taskId: task.id, startedBy: "" };
  const core = {
    store: { getTask: () => task, getKv: (key: string) => ({ value: grants.get(key) }) },
    requireSession: () => session,
    appendItem: vi.fn(() => ({ id: "approval" })), setStatus: vi.fn(),
  };
  const live = { approvals: new Map() } as Live;
  const asks = new ClaudeAsks(core as unknown as ClaudeCore);
  const ask = (tool: string) => asks.askPerson("worker", live, tool, { pattern: "outside/**/frame-index.tsv" }, { signal: new AbortController().signal });
  return { task, session, grants, core, live, ask };
}

it.each(["inquiry", "peer"])("routes a blocked %s through its reply without suggesting a forbidden tool", async mode => {
  const { session, grants, ask, live } = fixture();
  if (mode === "inquiry") grants.set(MESSAGE_PURPOSE_PREFIX + "worker", JSON.stringify({ active: mode }));
  else session.startedBy = "owner";
  const result = await ask("Glob");
  expect(result).toMatchObject({ behavior: "deny", message: expect.stringContaining("回复发起者") });
  if (result.behavior === "deny") expect(result.message).not.toContain("decision_request");
  expect(live.approvals.size).toBe(0);
});

it.each(["Read", "Glob", "Grep"])("declines an approval-only %s on a managed review without suspending the session", async tool => {
  const { core, live, ask } = fixture();
  for (let i = 0; i < 2; i++) await expect(ask(tool)).resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining("decision_request") });
  expect(core.appendItem).not.toHaveBeenCalled();
  expect(core.setStatus).not.toHaveBeenCalled();
  expect(live.approvals.size).toBe(0);
});

it.each(["lead", "unmanaged", "implementation", "writable", "unknown", "WebFetch"])("preserves normal approval handling for %s", mode => {
  const { task, grants, core, live, ask } = fixture();
  if (mode === "lead") task.lead = true;
  if (mode === "unmanaged") task.managerTaskId = "";
  if (mode === "implementation") grants.set("task.ownership:reviewer", JSON.stringify({ phase: "impl" }));
  if (mode === "writable") grants.set("task.execution-permission:reviewer", "workspace-write");
  if (mode === "unknown") grants.clear();
  void ask(mode === "WebFetch" ? mode : "Glob");
  expect(core.setStatus).toHaveBeenCalledWith("worker", "awaiting-approval");
  expect(live.approvals.size).toBe(1);
});
