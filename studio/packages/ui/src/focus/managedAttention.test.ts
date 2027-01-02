import { describe, expect, it } from "vitest";
import { planeTicketChatId, type DecisionRequest, type Session, type StudioBot, type Task } from "@amo-studio/protocol";
import { exampleSessions, exampleTasks } from "@amo-studio/testkit";
import { decisionNeedsPerson, replyNeedsPerson } from "./managedAttention.js";

const task = (id: string, lead = false, managerTaskId: string | null = null): Task => ({ ...exampleTasks[0]!, id, lead, managerTaskId });
const session = (taskId: string, status: Session["status"] = "idle"): Session => ({ ...exampleSessions[0]!, id: `s-${taskId}`, taskId, status });
const decision = (patch: Partial<DecisionRequest> = {}): DecisionRequest => ({ id: "d", sessionId: "s-worker", taskId: "worker", question: "用哪个音效？", options: ["甲", "乙"], state: "open", answer: null, createdAt: "2026-11-09T00:00:00Z", answeredAt: null, ...patch });
const tree = [task("root", true), task("sound", true, "root"), task("worker", false, "sound")];

describe("managed workflow attention", () => {
  it("only removes business decisions explicitly routed to a valid manager", () => {
    expect(decisionNeedsPerson(decision(), tree)).toBe(true);
    expect(decisionNeedsPerson(decision({ routedToTaskId: "sound" }), tree)).toBe(false);
    expect(decisionNeedsPerson(decision({ routedToTaskId: "root" }), tree)).toBe(false);
    expect(decisionNeedsPerson(decision({ routedToTaskId: "missing" }), tree)).toBe(true);
    expect(decisionNeedsPerson(decision({ routedToTaskId: "peer" }), [...tree, task("peer", true)])).toBe(true);
    expect(decisionNeedsPerson(decision({ routedToTaskId: "sound" }), tree.map((t) => t.id === "sound" ? { ...t, archivedAt: "2026-11-09T00:00:00Z" } : t))).toBe(true);
  });

  it("keeps routine managed replies with the root and exposes them if the root has no usable session", () => {
    const rootSession = session("root");
    for (const status of ["idle", "completed"] as const) expect(replyNeedsPerson(session("worker", status), tree, [rootSession])).toBe(false);
    expect(replyNeedsPerson(rootSession, tree, [rootSession])).toBe(false);
    expect(replyNeedsPerson(rootSession, tree.map((t) => t.id === "root" ? { ...t, column: "done" } : t), [rootSession])).toBe(true);
    expect(replyNeedsPerson(session("worker"), tree, [])).toBe(true);
    expect(replyNeedsPerson(session("worker"), tree, [{ ...rootSession, writer: "terminal-handoff" }])).toBe(true);
    expect(replyNeedsPerson(session("worker"), tree.filter((t) => t.id !== "sound"), [rootSession])).toBe(true);
  });

  it("preserves all runtime questions, approvals, review requests, failures and interruptions", () => {
    for (const status of ["awaiting-approval", "awaiting-answer", "awaiting-review", "error", "interrupted"] as const) expect(replyNeedsPerson(session("worker", status), tree, [session("root")])).toBe(true);
  });

  it("never treats a delivered task as waiting for a review, including optional adoption", () => {
    const work: Task = { ...task("delivery"), column:"done", finalDelivery:{mode:"auto", delivered:true, adoptionPending:true} };
    expect(replyNeedsPerson(session(work.id, "completed"), [work], [])).toBe(false);
    expect(replyNeedsPerson(session(work.id, "awaiting-approval"), [work], [])).toBe(true);
  });

  it("exposes completed non-home Bot chats for review while keeping home, ticket and peer chats quiet", () => {
    const botTask: Task = { ...task("bot-task"), botId: "b-1" };
    const bot: StudioBot = {
      id: "b-1", name: "小鲸鱼", purpose: "协助", memory: "", profileId: "p", workspaceId: null, enabled: true, taskId: botTask.id, homeSessionId: "s-home",
    };
    const home: Session = { ...session(botTask.id, "idle"), id: "s-home" };
    const nonHome: Session = { ...session(botTask.id, "completed"), id: "s-extra" };
    const ticket: Session = { ...session(botTask.id, "idle"), id: planeTicketChatId("job-1") };
    const peer: Session = { ...nonHome, id: "s-peer", botConversation: true };
    const all = [home, nonHome, ticket, peer];

    expect(replyNeedsPerson(nonHome, [botTask], all, [bot])).toBe(true);
    expect(replyNeedsPerson(home, [botTask], all, [bot])).toBe(false);
    expect(replyNeedsPerson(ticket, [botTask], all, [bot])).toBe(false);
    expect(replyNeedsPerson(peer, [botTask], all, [bot])).toBe(false);
    // Conservative while bots have not loaded yet so home chat does not flash as reviewable.
    expect(replyNeedsPerson(home, [botTask], all)).toBe(false);
    expect(replyNeedsPerson(nonHome, [botTask], all)).toBe(false);
  });
});
