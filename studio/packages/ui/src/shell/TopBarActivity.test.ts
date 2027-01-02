import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DecisionRequest, ModelProfile, PlaneBotAttention, ProfileChoices, ScheduleProposal, Session, StudioBot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { describe, expect, it } from "vitest";
import { buildTopBarActivity } from "./topBarActivityModel.js";
import { TopBarActivity } from "./TopBarActivity.js";

const ws: Workspace = { id: "ws1", name: "JellybeanUnity", path: "E:/JellybeanUnity", createdAt: "2026-12-01" };
const topic: Topic = { id: "tp1", title: "协作·发版机器人", description: "", workspaceIds: ["ws1"], createdAt: "2026-12-01", updatedAt: "2026-12-01", archivedAt: null };
const bot = {
  id: "bot1",
  name: "验收小鲸",
  avatar: "mascot:whale",
  purpose: "负责验收",
  enabled: true,
  profileId: "claude-sub",
  options: { model: "sonnet-4.6", effort: "medium" },
  createdAt: "2026-12-01",
  updatedAt: "2026-12-01",
} as unknown as StudioBot;

const profiles: ModelProfile[] = [
  { id: "codex-sub", label: "Codex", runtime: "codex", options: {} } as unknown as ModelProfile,
  { id: "claude-sub", label: "Claude", runtime: "claude", options: {} } as unknown as ModelProfile,
];

const choices = new Map<string, ProfileChoices | null>([
  [
    "codex-sub",
    {
      profileId: "codex-sub",
      models: [{ id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: true }],
      permissions: [],
    } as unknown as ProfileChoices,
  ],
  [
    "claude-sub",
    {
      profileId: "claude-sub",
      models: [{ id: "sonnet-4.6", label: "Sonnet 4.6", efforts: ["low", "medium", "high"], defaultEffort: "medium", fast: false }],
      permissions: [],
    } as unknown as ProfileChoices,
  ],
]);

const task = (id: string, patch: Partial<Task>): Task => ({
  id,
  title: id,
  workspaceId: "ws1",
  topicId: null,
  column: "doing",
  createdAt: "2026-12-27T10:00:00Z",
  updatedAt: "2026-12-27T10:00:00Z",
  archivedAt: null,
  ...patch,
});

const session = (id: string, patch: Partial<Session>): Session =>
  ({
    id,
    taskId: null,
    topicId: null,
    title: id,
    kind: "main",
    runtime: "codex",
    profileId: "codex-sub",
    options: { model: "gpt-5.4", effort: "high" },
    status: "idle",
    createdAt: "2026-12-27T10:00:00Z",
    updatedAt: "2026-12-27T10:05:00Z",
    archivedAt: null,
    ...patch,
  }) as Session;

describe("buildTopBarActivity", () => {
  it("uses the actual work order state regardless of words in the pause reason or failure caption", () => {
    const base: PlaneBotAttention = {id:"order",taskId:null,botName:bot.name,botTaskId:"home",botSessionId:"chat",
      item:{number:"1",title:"等待验收的异常"},state:"paused"};
    const kind = (patch: Partial<PlaneBotAttention>) => buildTopBarActivity({
      tasks:[],sessions:[],workspaces:[ws],topics:[],decisions:[],proposals:[],bots:[bot],profiles,choices,planeJobs:[{...base,...patch}],
    }).pending[0]?.kind;
    expect(kind({systemPauseReason:"交付审核失败"})).toBe("decision");
    expect(kind({systemPauseReason:"Paused"})).toBe("decision");
    expect(kind({state:"awaiting-user",unityFailure:{runId:"run",message:"验收未通过"}})).toBe("decision");
    expect(kind({state:"failed",failureStage:"rework"})).toBe("issue");
    expect(kind({state:"failed",failureStage:"writeback",mode:"managed"})).toBe("issue");
    expect(kind({state:"review",unityEnvironment:{runId:"run",message:"Interrupted"}})).toBe("issue");
    expect(kind({state:"review"})).toBe("review");
    expect(kind({state:"sent",requesterReview:"confirmed"})).toBe("decision");
  });

  it("surfaces only the delivered lead that another live task is waiting for, once per version", () => {
    const args = { sessions: [], workspaces: [ws], topics: [topic], decisions: [], proposals: [], bots: [], profiles, choices, planeJobs: [] };
    const tasks = [task("root", { lead: true, column: "done", finalDelivery: { mode: "auto", delivered: true } }),
      task("one", { column: "todo" }), task("two", { column: "todo" })];
    expect(buildTopBarActivity({ ...args, tasks }).pending).toHaveLength(0);
    const prerequisites = { one: ["root"], two: ["root"] };
    const isolated = task("root", { lead:true, column:"done", finalDelivery:{mode:"auto", delivered:true, adoptionPending:true, recognizedAt:"2027-01-02"} });
    expect(buildTopBarActivity({ ...args, tasks:[isolated, ...tasks.slice(1)], prerequisites }).pending).toHaveLength(0);
    expect(buildTopBarActivity({ ...args, tasks, prerequisites }).pending).toMatchObject([
      { kind: "review", detail: expect.stringContaining("补验"), target: { kind: "responsibility", taskId: "root" } },
    ]);
    expect(buildTopBarActivity({ ...args, tasks: [tasks[0]!], prerequisites }).pending).toHaveLength(0);
    expect(buildTopBarActivity({ ...args, tasks: tasks.map(t => ({ ...t, finalDelivery: undefined })), prerequisites }).pending).toHaveLength(0);
  });
  it("routes an idle order's operation directly to its chain and keeps the other ticket on the same bot independent", () => {
    const tasks = [task("root", { lead: true }), task("sub", { lead: true, managerTaskId: "root" }), task("root-2", { lead: true })];
    const sessions = [session("lead", { taskId: "root" }), session("child", { taskId: "sub" }), session("lead-2", { taskId: "root-2" })];
    const job = { id: "order", taskId: null, rootTaskId: "root", botName: bot.name, botTaskId: "home", botSessionId: "chat",
      item: { number: "1", title: "工单一" }, state: "awaiting-user" as const, pendingOperation: true as const, requestTaskIds: ["sub"] };
    const second = { ...job, id: "other", rootTaskId: "root-2", botSessionId: "chat-2", item: { number: "2", title: "工单二" }, requestTaskIds: [] };
    const data = { tasks, sessions, workspaces: [ws], topics: [], decisions: [], proposals: [], bots: [bot], profiles, choices,
      signals: [{ taskId: "sub", sessionId: "child", kind: "operation" as const }, { taskId: "root", sessionId: "lead", kind: "operation" as const }] };
    const both = buildTopBarActivity({ ...data, planeJobs: [job, second] });
    expect(both.counts).toMatchObject({ all: 2, decision: 2 });
    expect(both.pending.every(row => row.where === "团队工单" && row.owner?.name === bot.name)).toBe(true);
    expect(both.pending.map(row => row.target)).toEqual([{ kind: "responsibility", taskId: "root" }, { kind: "responsibility", taskId: "root-2" }]);
    const native = { ...second, pendingOperation: undefined };
    const posted = { ...job, pendingOperation: undefined, awaitingRequester: true, requestTaskIds: [] };
    const after = buildTopBarActivity({ ...data, signals: [], planeJobs: [posted, native] });
    expect(after.pending).toMatchObject([{ id: "plane/other", target: { kind: "task", taskId: "home", sessionId: "chat-2" } }]);
  });

  it("routes nested and parallel prompts to a single original root and excludes management-only reviews", () => {
    const tasks = [task("root", { lead: true }), task("sub", { lead: true, managerTaskId: "root" }),
      task("review", { column: "review", managerTaskId: "sub" }), task("fix", { managerTaskId: "sub" }), task("verify", { managerTaskId: "root" })];
    const data = { tasks, sessions: [], workspaces: [ws], topics: [], decisions: [], proposals: [], planeJobs: [], bots: [], profiles, choices };
    expect(buildTopBarActivity(data).pending).toEqual([]);
    const sessions = [session("a", { taskId: "fix", status: "awaiting-approval" }), session("b", { taskId: "verify", status: "error" })];
    const { pending } = buildTopBarActivity({ ...data, sessions });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: "issue", id: "root", target: { kind: "responsibility", taskId: "root" } });
    expect(pending[0]!.kinds).toContain("decision");
  });

  it("deduplicates multi-signal tasks, orders by issue > decision > review, and skips plain idle review tasks", () => {
    const tasks: Task[] = [
      task("lead1", { title: "发版主控", lead: true, topicId: "tp1" }),
      task("t-err", { title: "签名超时", managerTaskId: "lead1", holderBot: { id: bot.id, name: bot.name, profileId: bot.profileId }, column: "review" }),
      task("t-dec", { title: "确认回收阈值", managerTaskId: "lead1" }),
      task("t-rev", { title: "序列帧验收", holderBot: { id: bot.id, name: bot.name, profileId: bot.profileId }, column: "review" }),
      task("t-plain-review", { title: "普通待审阅空闲卡", column: "review" }),
      task("t-run", { title: "修复画布手势", column: "doing" }),
    ];
    const sessions: Session[] = [
      session("s-err", { taskId: "t-err", status: "error", updatedAt: "2026-12-27T10:20:00Z" }),
      session("s-dec", { taskId: "t-dec", status: "awaiting-answer", updatedAt: "2026-12-27T10:15:00Z" }),
      session("s-plain", { taskId: "t-plain-review", status: "idle" }),
      session("s-run", { taskId: "t-run", status: "running", updatedAt: "2026-12-27T10:25:00Z" }),
      session("s-sub", { taskId: "t-run", kind: "sub", status: "running" }),
    ];
    const decisions: DecisionRequest[] = [
      { id: "d1", taskId: "t-dec", sessionId: "s-dec", state: "open", question: "稀疏树保留几天？" } as DecisionRequest,
    ];
    const proposals: ScheduleProposal[] = [
      { id: "p1", prompt: "每日晚间巡检" } as ScheduleProposal,
    ];

    const res = buildTopBarActivity({
      tasks,
      sessions,
      workspaces: [ws],
      topics: [topic],
      decisions,
      proposals,
      planeJobs: [],
      bots: [bot],
      profiles,
      choices,
    });

    // Plain idle review card without lead/bot must NOT inflate pending count.
    expect(res.pending.map((item) => [item.id, item.kind])).toEqual([
      ["t-err", "issue"],
      ["t-dec", "decision"],
      ["proposal/p1", "decision"],
      ["t-rev", "review"],
    ]);
    // Multi-signal task (error + review) counts once in all, but matches both issue and review filters.
    expect(res.counts).toEqual({ all: 4, issue: 1, decision: 2, review: 2 });
    expect(res.pending[0]?.owner).toMatchObject({ kind: "bot", id: "bot1", avatar: "mascot:whale" });
    expect(res.pending[1]?.owner).toMatchObject({ kind: "lead", id: "lead1", name: "发版主控" });

    // Running excludes subagents and preserves model name + effort.
    expect(res.running).toHaveLength(1);
    expect(res.running[0]?.title).toBe("修复画布手势");
    expect(res.running[0]?.model.name).toBe("GPT-5.4");
    expect(res.running[0]?.model.effort).toBe("高");
  });

  it("keeps single-use operations visible on an idle lead without treating its children's reviews as human prompts", () => {
    const tasks = [task("lead", { lead: true }), task("child", { managerTaskId: "lead", column: "review" })];
    const data = { tasks, sessions: [session("s", { taskId: "lead" })], workspaces: [ws], topics: [], decisions: [], proposals: [], planeJobs: [], bots: [], profiles, choices };
    const { pending } = buildTopBarActivity({ ...data, signals: [{ taskId: "lead", sessionId: "s", kind: "operation" }] });
    expect(pending).toMatchObject([{ kind: "decision", detail: "等待你批准操作", target: { kind: "responsibility", taskId: "lead" } }]);
    expect(buildTopBarActivity(data).pending).toHaveLength(0);
  });

  it("hides running list when showRunning is false while preserving pending signals", () => {
    const res = buildTopBarActivity({
      tasks: [task("t1", { title: "审批" }), task("t2", { title: "在跑" })],
      sessions: [
        session("s1", { taskId: "t1", status: "awaiting-approval" }),
        session("s2", { taskId: "t2", status: "running" }),
      ],
      workspaces: [ws],
      topics: [],
      decisions: [],
      proposals: [],
      planeJobs: [],
      bots: [],
      profiles,
      choices,
      showRunning: false,
    });
    expect(res.pending).toHaveLength(1);
    expect(res.pending[0]?.cta).toBe("去批准");
    expect(res.running).toHaveLength(0);
  });
});

describe("TopBarActivity markup", () => {
  it("renders idle pill when empty and dual-segment pill with model + effort when active", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(TopBarActivity, {
        link: { url: "", token: "" },
        tasks: [],
        sessions: [],
        workspaces: [],
        topics: [],
        decisions: [],
        proposals: [],
        planeJobs: [],
        bots: [],
        profiles,
        onNavigate: () => {},
      }),
    );
    expect(emptyHtml).toContain("topbar-activity-idle");
    expect(emptyHtml).not.toContain("needs-you");

    const activeHtml = renderToStaticMarkup(
      createElement(TopBarActivity, {
        link: { url: "", token: "" },
        tasks: [task("t1", { title: "待批准任务" }), task("t2", { title: "运行中任务" })],
        sessions: [
          session("s1", { taskId: "t1", status: "awaiting-approval" }),
          session("s2", { taskId: "t2", status: "running", options: { model: "gpt-5.4", effort: "high" } }),
        ],
        workspaces: [ws],
        topics: [],
        decisions: [],
        proposals: [],
        planeJobs: [],
        bots: [],
        profiles,
        onNavigate: () => {},
      }),
    );
    expect(activeHtml).toContain('data-testid="needs-you"');
    expect(activeHtml).toContain("待处理");
    expect(activeHtml).toContain('data-testid="topbar-activity-running"');
    expect(activeHtml).toContain("进行中");
  });
});
