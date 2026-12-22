import { createElement } from "react";
import type { Session } from "@amo-studio/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentInboxNav } from "./AgentInboxNav";

it("keeps forks but excludes subagents from the rail list and count", () => {
  const sessions = [
    { id: "main", kind: "main", status: "running" },
    { id: "fork", kind: "fork", parentId: "main", status: "running" },
    { id: "child", kind: "sub", parentId: "main", status: "running" },
    { id: "failed", kind: "sub", parentId: "main", status: "error" },
  ] as Session[];
  const render = (items: Session[]) => renderToStaticMarkup(
    createElement(AgentInboxNav, { rail: true, sessions: items.map(s => ({ ...s, taskId: "task" })), tasks: [{ id: "task", title: "任务" }] as never, topics: [], workspaces: [], onOpen: () => {} }),
  );
  const html = render(sessions);
  expect(html).toContain('aria-label="任务动态 · 等你 0 · 在动 2"');
  expect(html).toContain("nav-agent-main");
  expect(html).toContain("nav-agent-fork");
  expect(html).not.toContain("nav-agent-child");
  expect(html).not.toContain("nav-rail-agent-pip");
  expect(render(sessions.slice(2))).toBe("");
  expect(html).toContain("在动 2");
});

it("counts a pending approval once and retains a separate proposal when the rail is collapsed", () => {
  const html = renderToStaticMarkup(createElement(AgentInboxNav, {
    rail: true, sessions: [{ id: "s", taskId: "t", status: "awaiting-approval", kind: "main" }] as Session[],
    tasks: [{ id: "t", title: "审批任务" }] as never, workspaces: [], topics: [], onOpen: () => {},
    pending: ["t", "proposal"].map(id => ({ id, title: id, detail: "待处理", pick: () => {} })),
  }));
  expect(html).toContain("等你 2");
  expect(html).toContain("proposal");
  expect(html).toContain("nav-rail-agent-pip");
});
