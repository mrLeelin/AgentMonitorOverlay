import { describe, expect, it } from "vitest";
import type { ModelProfile, ProfileChoices, Session } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { boardCardSessions, boardProgressLook, boardSessionCapsules, boardStatusSummary, capsuleTone } from "./cardSessions.js";

it("keeps idle doing cards in progress without masking actionable states", () => {
  expect(boardProgressLook("doing", "idle")?.label).toBe("进行中");
  for (const column of ["todo", "review", "done"] as const) expect(boardProgressLook(column, "idle")).toBeNull();
  for (const status of ["running", "awaiting-answer", "awaiting-approval", "awaiting-review", "error", "completed", "interrupted", null] as const)
    expect(boardProgressLook("doing", status)).toBeNull();
});

const session = (id: string, patch: Partial<Session> = {}): Session => ({
  ...exampleSessions[0]!,
  id,
  title: `会话 ${id}`,
  profileId: "p-codex",
  runtime: "codex",
  kind: "main",
  status: "idle",
  createdAt: "2026-12-07T01:00:00Z",
  updatedAt: "2026-12-07T01:00:00Z",
  archivedAt: null,
  options: {},
  ...patch,
});

const profiles: ModelProfile[] = [
  { id: "p-codex", label: "Codex", runtime: "codex", provider: null, model: null },
  { id: "p-claude", label: "Claude", runtime: "claude", provider: null, model: null },
];
const choices = new Map<string, ProfileChoices | null>([
  ["p-codex", { profileId: "p-codex", permissions: [], defaultPermission: "ask", source: "cli", models: [{ id: "gpt", label: "GPT-6.2-Sol", efforts: [], isDefault: true }] }],
  ["p-claude", { profileId: "p-claude", permissions: [], defaultPermission: "ask", source: "cli", models: [{ id: "sonnet", label: "Claude-4.5", efforts: [], isDefault: true }] }],
]);

describe("board multi-session capsules", () => {
  it("orders live main sessions by urgency then recency and ignores archived or branches when mains exist", () => {
    const idleNew = session("idle-new", { status: "idle", updatedAt: "2026-12-07T03:00:00Z" });
    const running = session("running", { status: "running", updatedAt: "2026-12-07T02:00:00Z" });
    const approval = session("approval", { status: "awaiting-approval", updatedAt: "2026-12-07T01:30:00Z" });
    const error = session("error", { status: "error", updatedAt: "2026-12-07T01:40:00Z" });
    const branch = session("branch", { kind: "sub", status: "awaiting-approval" });
    const archived = session("archived", { archivedAt: "2026-12-07T04:00:00Z", status: "error" });

    expect(boardCardSessions([idleNew, running, approval, error, branch, archived]).map((s) => s.id)).toEqual([
      "approval",
      "error",
      "running",
      "idle-new",
    ]);
  });

  it("summarizes all-quiet sessions cleanly and lists only active/abnormal counts when mixed", () => {
    expect(boardStatusSummary([session("a"), session("b")])).toEqual({ quietLabel: "全部空闲", items: [] });
    expect(boardStatusSummary([session("a", { status: "completed" }), session("b", { status: "completed" })])).toEqual({
      quietLabel: "全部已完成",
      items: [],
    });

    const mixed = boardStatusSummary(boardCardSessions([
      session("a", { status: "awaiting-approval" }),
      session("b", { status: "running" }),
      session("c", { status: "running" }),
      session("d", { status: "idle" }),
    ]));
    expect(mixed.quietLabel).toBeNull();
    expect(mixed.items.map((i) => [i.status, i.count])).toEqual([
      ["awaiting-approval", 1],
      ["running", 2],
    ]);
  });

  it("builds per-session capsules with model tooltip and caps visible count with overflow", () => {
    const list = boardCardSessions([
      session("1", { status: "awaiting-approval", runtime: "claude", profileId: "p-claude", title: "审批权限" }),
      session("2", { status: "running", runtime: "codex", profileId: "p-codex", title: "跑单测" }),
      session("3", { status: "idle", runtime: "codex", profileId: "p-codex", title: "查日志", updatedAt: "2026-12-07T01:04:00Z" }),
      session("4", { status: "idle", runtime: "codex", profileId: "p-codex", title: "看旧逻辑", updatedAt: "2026-12-07T01:03:00Z" }),
      session("5", { status: "idle", runtime: "codex", profileId: "p-codex", title: "补文档", updatedAt: "2026-12-07T01:02:00Z" }),
      session("6", { status: "idle", runtime: "claude", profileId: "p-claude", title: "归档准备", updatedAt: "2026-12-07T01:01:00Z" }),
    ]);
    const res = boardSessionCapsules(list, profiles, choices, 5);
    expect(res.visible).toHaveLength(5);
    expect(res.overflow).toHaveLength(1);
    expect(res.visible[0]).toMatchObject({ letter: "C", tone: "attention", model: "Claude-4.5" });
    expect(res.visible[0]!.tooltip).toContain("待批准 · Claude-4.5");
    expect(res.visible[0]!.tooltip).toContain("审批权限");
    expect(res.visible[0]!.tooltip).toContain("渠道 · Claude");
    expect(res.visible[0]!.tooltip).toContain("思考 · 不支持");
    expect(res.visible[0]!.tooltip).toContain("不支持 Fast");
    expect(res.overflowTooltip).toContain("归档准备");
    expect(res.overflowTooltip).toContain("不支持 Fast");
    expect(capsuleTone("interrupted")).toBe("error");
  });
});
