import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ExecutionBatch, ProfileChoices, Session, SessionExecutionStatus, Task, TaskExecutionView } from "@amo-studio/protocol";
import { SessionOptionsBar } from "./SessionOptionsBar.js";
import { NewSessionCard } from "../task/NewSessionCard.js";
import { TaskExecutionSettingDialog } from "../task/TaskExecutionSettingDialog.js";
import { ExecutionDialog } from "../task/ExecutionDialog.js";
import { exactPermission, executionDisplay, inheritedPermission, sessionRestriction, taskModes } from "./executionDisplay.js";

const link = { url: "", token: "" };
const choices: ProfileChoices = {
  profileId: "mock", models: [], source: "builtin", defaultPermission: "workspace-write",
  permissions: ["read-only", "workspace-write", "full-auto", "auto-review", "ask"].map(id => ({ id, label: id, description: id })),
};
const profile = { id: "mock", label: "Mock", runtime: "codex" as const, model: null, provider: null };
const base = { automatic: false, reserved: false };
let status: SessionExecutionStatus;
let view: Partial<TaskExecutionView> | ExecutionBatch;
vi.mock("../host/live.js", () => ({ useLiveResource: ({ initial }: { initial: unknown }) => [initial === null ? view : status, vi.fn(), vi.fn()] }));
vi.mock("../attach/ComposerAddMenu.js", () => ({ ComposerAddMenu: () => null }));
vi.mock("../lib/Modal.js", () => ({ Modal: ({ children }: { children: unknown }) => children }));
vi.mock("../mcp/SessionMcp.js", () => ({ useSessionMcp: () => ({}), SessionMcpTray: () => null }));
vi.mock("../settings/useSettings.js", () => ({ useSettings: () => null }));
vi.mock("./inputPrefs.js", () => ({ useNewlineShortcut: () => ["shift"], useTaskEnter: () => ({}) }));
vi.mock("../lib/choices.js", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/choices.js")>(), useProfileChoices: () => ({ choices }),
}));

function renderBar(current: SessionExecutionStatus, phase: Session["status"], lead = false) {
  status = current;
  return renderToStaticMarkup(createElement(SessionOptionsBar, {
    link, choices, profile, presets: [], attach: {} as never, composerDisabled: false, disabled: false, goal: undefined, lead,
    session: { id: "mock-session", taskId: "task", runtime: "codex", profileId: profile.id, status: phase, options: { permission: "read-only" } } as Session,
  }));
}

it("renders the verified turn and only one difference, then removes it on the following turn", () => {
  const access = { ...base, currentVerified: true, currentMode: "standard", workMode: "full", effectiveSource: "task", isException: true } as const;
  const before = renderBar(access, "running");
  expect(before).toMatch(/data-testid="switch-permission" data-risky="true"><svg.*?<span>本轮 · 需要审批<\/span>/);
  expect(before).toContain("执行权限（本任务设置）");
  expect(before.match(/下次工作使用完全访问/g)).toHaveLength(1);
  const after = renderBar({ ...access, currentMode: "full" }, "running");
  expect(after).toContain("<span>完全访问 · 例外可写</span>");
  expect(after).not.toContain("下次工作");
  const missing = renderBar({ ...access, currentVerified: false }, "awaiting-approval");
  expect(missing).toContain("本轮权限未核实");
  expect(missing).not.toContain("下次工作");
  const paused = renderBar({ ...base, needsReconfirm: true, workMode: "full" }, "idle", true);
  expect(paused).toContain("<span>主控 · 管理与验收</span>");
  expect(paused).not.toContain('data-testid="session-lead-role"');
  expect(paused).not.toContain('data-risky="true"');
  expect(renderBar({ ...base, tightening: true, workMode: "standard" }, "running")).toContain("<span>正在收紧</span>");
});

it("renders one selector with three levels and keeps exceptions separate from the saved project", () => {
  for (const [effectiveMode, expected, source, sourceText] of [
    ["standard", "需要审批", "project", "项目设置"], ["full", "完全访问", "task", "本任务设置"], ["read-only", "只读", "ancestor", "上级任务"],
  ] as const) {
    view = { taskId: "task", effectiveMode, source, projectMode: "standard", isException: source === "task" };
    const html = renderToStaticMarkup(createElement(NewSessionCard, {
      link, profiles: [profile], task: { id: "task" } as Task, variant: "stage", busy: false, onStart() {},
    }));
    expect(html.match(/aria-label="权限"/g)).toHaveLength(1);
    expect(html.match(/<option /g)).toHaveLength(3);
    expect(html).toContain("跟随 · " + expected);
    expect(html).toContain('title="' + sourceText + '"');
    expect(html.includes("任务例外可写")).toBe(source === "task");
    expect(html.includes("data-risky=\"true\"")).toBe(effectiveMode === "full");
    expect(html).not.toContain("auto-review");
  }
});

it("opens on task choices, reports stricter sessions and never exposes an all-children grant", () => {
  for (const [choice, source, expected, recovery] of [
    ["inherit", "project", "需要审批", false],
    ["full", "task", "完全访问", true],
  ] as const) {
    const mode = choice === "inherit" ? "standard" : choice;
    view = {
      revision: "rev", taskId: "task", workspaceName: "项目", projectMode: "standard", hasChildren: true,
      choice, source, effectiveMode: mode, isException: recovery, includeChildren: recovery,
    };
    const html = renderToStaticMarkup(createElement(TaskExecutionSettingDialog, {
      link, taskId: "task", choices, session: { runtime: "codex", status: "idle" } as Session,
      workMode: "standard", onSaved() {}, onClose() {},
    }));
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain("任务权限：" + expected);
    expect(html).toContain("来源：" + (recovery ? "本任务设置" : "项目设置"));
    const checked = html.match(/<input [^>]+>/g)?.filter(input => input.includes("checked="));
    expect(checked).toHaveLength(1);
    expect(checked?.[0]).toContain('data-testid="task-exec-choice-' + mode + '"');
    expect(html).toContain(recovery ? "lucide-shield-alert" : "lucide-shield-check");
    expect(html.includes("本会话恢复跟随任务")).toBe(recovery);
    expect(html.includes('data-testid="task-exec-choice-inherit"')).toBe(recovery);
  }
});

it("only offers a session PATCH below both current work and the task ceiling", () => {
  const task = { effectiveMode: "full" } as TaskExecutionView;
  expect(sessionRestriction(task, "full", "standard", "codex", choices)).toBe("workspace-write");
  expect(sessionRestriction(task, "standard", "read-only", "codex", choices)).toBe("read-only");
  expect(sessionRestriction(task, "standard", "standard", "codex", choices)).toBeUndefined();
  expect(sessionRestriction(task, "limited", "standard", "codex", choices)).toBeUndefined();
  expect(sessionRestriction(task, "read-only", "full", "codex", choices)).toBeUndefined();
  expect(sessionRestriction({ ...task, effectiveMode: "standard" }, "full", "standard", "codex", choices)).toBeUndefined();
  expect(sessionRestriction({ ...task, isLead: true }, "full", "standard", "codex", choices)).toBeUndefined();
  expect(sessionRestriction(task, "full", "standard", "claude", choices)).toBeUndefined();
});

it("keeps future reauthorization opt-in after a revocation, even with an older writable grant", () => {
  for (const futureRevoked of [true, false]) {
    view = { scopeId: "root", revision: "rev", future: "full", project: "standard", futureRevoked, cards: [
      { id: "worker", title: "开发", fixed: false, network: false, sandboxNetwork: false, mode: "standard", busy: false, source: "项目" },
    ] };
    const html = renderToStaticMarkup(createElement(ExecutionDialog, { link, taskId: "root", onClose() {} }));
    expect(html.includes("后续派工待重新确认")).toBe(futureRevoked);
    expect(html.includes("恢复默认规则")).toBe(!futureRevoked);
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).not.toContain('checked=""');
  }
});

it("keeps unconfigured channels, legacy limits and unsupported native restrictions distinct", () => {
  expect(executionDisplay({ status: "idle", options: { permission: "read-only" } }, { ...base, effectiveMode: "standard", workMode: "read-only" }, undefined, true))
    .toMatchObject({ label: "需要审批", leadRole: "主控仅协调", current: "read-only" });
  expect(executionDisplay({ status: "awaiting-approval", options: { permission: "ask" } },
    { ...base, currentVerified: true, currentMode: "full", currentApproval: "untrusted" }).label).toBe("完全访问 · 逐条询问");
  expect(taskModes.map(m => exactPermission(m, "codex", choices))).toEqual(["read-only", "workspace-write", "full-auto"]);
  expect(exactPermission("standard", "codex", choices, "limited")).toBeUndefined();
  expect(exactPermission("full", "codex", choices, "standard")).toBeUndefined();
  expect(inheritedPermission("codex", choices, "limited")).toMatchObject({ label: "仅限工作目录", mode: "limited" });
  expect(inheritedPermission("claude", null, "standard")).toMatchObject({ id: "default", label: "需要审批", narrowed: false });
  expect(inheritedPermission("pi", null, "standard").problem).toContain("无法落实");
  expect(executionDisplay({ status: "idle", options: { permission: "workspace-write" } }, { ...base, managed: true }).label).toBe("仅限工作目录");
});
