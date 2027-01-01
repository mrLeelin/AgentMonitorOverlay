import { describe, expect, it } from "vitest";
import type { Session, SessionItem } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { delegationProgress, reportText, withDelegationHistory } from "./delegations.js";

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
  it("only marks successful pending children as finished, even when a failure is queued", () => {
    const children = [child("code", "idle"), child("active", "running"), child("question", "awaiting-answer"), child("failure", "error"), child("done", "idle")];
    const failed = { ...report, id: "failed", delivery: "held" as const, delegationReport: { ...report.delegationReport!, childSessionId: "failure", outcome: "failed" as const } };
    const progress = delegationProgress([...children.map(c => record(c.id)), report, failed], parent, children);
    expect(progress.summary?.rows.map(r => [r.status, r.awaitingDelivery, r.delivered])).toEqual([
      ["已回传", false, true], ["运行中", false, false], ["待你回答", false, false], ["出错", false, false], ["已完成 · 等待主会话接收", true, false],
    ]);
  });

  it("keeps delivered siblings together while other children finish and clears the summary after processing", () => {
    const children = [child("code", "idle"), child("animation", "running")];
    const records = [record("code"), record("animation")];
    const pending = delegationProgress(records.concat({ ...report, delivery: "held" }), parent, children);
    expect(pending.summary?.label).toBe("1 个结果等待主会话接收 · 1 个运行中 · 等待回传");
    expect(pending.rows.get("code")?.status).toBe("已完成 · 等待主会话接收");
    expect(pending.inlineReportIds.has(report.id)).toBe(true);
    expect(pending.rows.get("code")?.delivered).toBe(false);
    const running = delegationProgress(records.concat(report), parent, children);
    expect(running.summary?.rows.map((row) => row.status)).toEqual(["已回传", "运行中"]);
    const review: SessionItem = { ...base, id: "review", type: "turn", state: "running", startedAt: time, turnId: "review" };
    expect(delegationProgress([record("code"), report, review], { ...parent, status: "running" }, [children[0]!]).summary?.label).toBe("正在处理回传结果");
    expect(delegationProgress([record("code"), report, { ...review, state: "completed" }], parent, [children[0]!]).summary).toBeUndefined();
  });

  it("does not count an older report once the child has performed another turn", () => {
    const again = { ...child("code", "idle"), endedAt: "2026-12-12T00:00:30.000Z" };
    const progress = delegationProgress([record("code"), report], parent, [again]);
    expect(progress.rows.get("code")?.status).toBe("已完成 · 等待主会话接收");
    expect(progress.rows.get("code")?.delivered).toBe(false);
    expect(progress.rows.get("code")?.reports).toEqual([report]);
  });

  it("keeps all rounds and the original delivery id and reason for retry", () => {
    const failed = { ...report, id: "retry", delivery: "unsent" as const, deliveryReason: "连接断开" };
    const progress = delegationProgress([record("code"), report, failed], parent, [child("code", "idle")]);
    expect(progress.rows.get("code")).toMatchObject({ status: "回传失败", reports: [report, failed] });
    expect([...progress.inlineReportIds]).toEqual(["report", "retry"]);
    expect(reportText(failed)).toBe("代码已完成");
    expect(reportText({ ...report, text: '【子会话回传】\n摘要…\n完整记录见 task_read_reply({itemId:"i-123"})。' })).toBe("摘要…");
  });

  it("only folds matching inbox messages once their delegation is loaded", () => {
    const children = [child("code", "idle")];
    const legacy = { ...report, delegationReport: undefined, text: "【你开的会话「开发」（code）这一轮做完了】\n检查通过" };
    const person = { ...legacy, id: "mine", fromPerson: true };
    expect(delegationProgress([report], parent, children).inlineReportIds.size).toBe(0);
    expect(delegationProgress([record("other"), report], parent, children).inlineReportIds.size).toBe(0);
    const progress = delegationProgress([record("code"), legacy, person], parent, children);
    expect([...progress.inlineReportIds]).toEqual(["report"]);
    expect(progress.rows.get("code")?.reports).toEqual([legacy]);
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

  it("keeps a batch of follow-ups together across the page boundary without duplicating later sends", () => {
    const children = [child("code", "idle"), child("config", "running"), child("review", "running")];
    const follow = (id: string, seq: number): SessionItem => ({
      ...base, id: `send-${seq}`, seq, type: "tool", name: "amo.session_send", detail: JSON.stringify({ sessionId: id, delivered: true }), summary: "续发", status: "completed",
    });
    const page = [follow("code", 501), follow("config", 502), follow("review", 503), follow("review", 504), { ...report, seq: 505, delivery: "held" as const }];
    const running = { ...parent, status: "running" as const };
    for (const items of [page, [...children.map(c => record(c.id)), ...page]]) {
      const progress = delegationProgress(withDelegationHistory(items, children), running, children);
      expect(progress.summary?.label).toBe("1 个结果等待主会话接收 · 2 个运行中");
      expect(progress.summary?.rows.map(r => [r.item.childSessionId, r.status, r.reports.length])).toEqual([
        ["code", "已完成 · 等待主会话接收", 1], ["config", "运行中", 0], ["review", "运行中", 0],
      ]);
      expect([...progress.inlineReportIds]).toEqual(["report"]);
    }
  });

  it("recovers a row from reports alone without folding personal messages, unknown senders or cancelled reports", () => {
    const children = [child("code", "idle")];
    const legacy = { ...report, id: "legacy", delegationReport: undefined, text: "【你开的会话「开发」（code）这一轮做完了】\n初查通过" };
    const ignored = [{ ...legacy, id: "mine", fromPerson: true }, { ...report, id: "cancelled", queueCancelled: true },
      { ...report, id: "unknown", delegationReport: { ...report.delegationReport!, childSessionId: "unknown" } }];
    const items = withDelegationHistory([...ignored, legacy, report], children);
    const progress = delegationProgress(items, parent, children);
    expect(progress.rows.size).toBe(1);
    expect(progress.rows.get("delegation:legacy")).toMatchObject({ status: "已回传", reports: [legacy, report] });
    expect([...progress.inlineReportIds]).toEqual(["legacy", "report"]);
    expect(progress.summary).toBeUndefined();
  });

  it("uses only active children of this parent in the dock when even the follow-up has paged out", () => {
    const children = [child("code", "running"), child("qa", "awaiting-answer"), child("finished", "idle"),
      { ...child("other", "running"), startedBy: "elsewhere" }, { ...child("archived", "running"), archivedAt: time }];
    const progress = delegationProgress([], parent, children);
    expect(progress.summary?.label).toBe("1 个需要你 · 1 个运行中 · 等待回传");
    expect(progress.summary?.rows.map(r => [r.item.childSessionId, r.status])).toEqual([["code", "运行中"], ["qa", "待你回答"]]);
    expect(delegationProgress([], parent, [child("code", "idle")]).summary).toBeUndefined();
  });
});
