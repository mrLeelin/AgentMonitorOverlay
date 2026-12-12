import { describe, expect, it } from "vitest";
import { exampleSessions, type Session, type SessionItem } from "@amo-studio/protocol";
import { delegationProgress, withDelegationHistory } from "./delegations.js";

const time = "2026-12-12T00:00:00.000Z";
const parent: Session = { ...exampleSessions[0]!, id: "parent", status: "idle", archivedAt: null, endedAt: time };
const child = (id: string, status: Session["status"]): Session => ({ ...parent, id, status, startedBy: parent.id, reportTo: parent.id });
const base = { sessionId: parent.id, seq: 1, createdAt: time, raw: { runtime: "codex" as const, method: "session/delegation", turnId: "origin" } };
const record = (id: string): SessionItem => ({ ...base, id, type: "delegation", childSessionId: id, title: id, profileId: "claude" });
const report: Extract<SessionItem, { type: "user" }> = {
  ...base, id: "report", seq: 2, type: "user", text: "【子会话回传】\n代码已完成",
  delegationReport: { childSessionId: "code", turnId: "child-turn", outcome: "completed" },
  raw: { runtime: "codex", method: "user/inbox", turnId: "review" },
};

describe("delegated session progress", () => {
  it("keeps delivered siblings together while other children finish and clears the summary after processing", () => {
    const children = [child("code", "idle"), child("animation", "running")];
    const records = [record("code"), record("animation")];
    const pending = delegationProgress(records.concat({ ...report, delivery: "held" }), parent, children);
    expect(pending.summary?.label).toBe("1 个结果待回传 · 1 个运行中 · 等待回传");
    expect(pending.rows.get("code")?.delivered).toBe(false);
    const running = delegationProgress(records.concat(report), parent, children);
    expect(running.summary?.rows.map((row) => row.status)).toEqual(["本轮已回传", "运行中"]);
    const review: SessionItem = { ...base, id: "review", type: "turn", state: "running", startedAt: time, turnId: "review" };
    expect(delegationProgress([record("code"), report, review], { ...parent, status: "running" }, [children[0]!]).summary?.label).toBe("正在处理回传结果");
    expect(delegationProgress([record("code"), report, { ...review, state: "completed" }], parent, [children[0]!]).summary).toBeUndefined();
  });

  it("does not count an older report once the child has performed another turn", () => {
    const again = { ...child("code", "idle"), endedAt: "2026-12-12T00:00:30.000Z" };
    const progress = delegationProgress([record("code"), report], parent, [again]);
    expect(progress.rows.get("code")?.status).toBe("待回传");
    expect(progress.rows.get("code")?.report).toBeUndefined();
  });

  it("shows an error that occurred before the child could produce a report", () => {
    const failed = { ...child("code", "error"), endedAt: "2026-12-12T00:00:30.000Z" };
    expect(delegationProgress([record("code")], parent, [failed]).summary?.label).toBe("1 个出错");
  });

  it("rehydrates older successful launches without duplicating an explicit record", () => {
    const tool: SessionItem = { ...base, id: "tool", type: "tool", name: "mcp__amo__session_start", detail: '{"sessionId":"code"}', summary: "开会话", status: "completed" };
    const children = [child("code", "running")];
    expect(withDelegationHistory([tool], children)[1]).toMatchObject({ id: "delegation:tool", childSessionId: "code", raw: { turnId: "origin" } });
    expect(withDelegationHistory([tool, record("code")], children)).toHaveLength(2);
    expect(withDelegationHistory([tool], [])).toHaveLength(1);
  });
});
