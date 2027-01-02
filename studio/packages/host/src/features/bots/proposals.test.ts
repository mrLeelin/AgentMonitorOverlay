import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BOT_TOPIC_PROPOSAL_OPEN_LIMIT, BOT_TOPIC_PROPOSAL_TTL_MS } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { BotTopicProposals } from "./proposals.js";

const workspace = { id: "w-1", name: "游戏工程" };
const raw = (operationId: string, extra: Record<string, unknown> = {}) => ({ operationId, workspaceId: workspace.id, topicTitle: "登录流程重做", goal: "登录页换成新流程。", split: "界面一张卡，接口一张卡。", readOnly: false, ...extra });

it("files a proposal once per operationId, keeps it fixed, and lets the person settle an open one only", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-bot-proposals-"));
  const store = new Store(join(root, "studio.db"));
  let changes = 0;
  const proposals = new BotTopicProposals(store, () => { changes++; });
  try {
    const now = Date.parse("2026-12-11T08:00:00.000Z");
    const fields = proposals.fields(raw("login"), workspace);
    expect(fields).toMatchObject({ workspaceName: "游戏工程", useWorktree: true });
    const first = proposals.add("bot-a", "s-1", "turn-1", fields, now);
    expect(first).toMatchObject({ repeated: false, proposal: { status: "open", sessionId: "s-1", turnItemId: "turn-1", topicTitle: "登录流程重做" } });
    // A retry with the same content returns the record; other content under the same operationId is refused.
    expect(proposals.add("bot-a", "s-1", undefined, fields, now + 1000)).toMatchObject({ repeated: true, proposal: { id: first.proposal.id } });
    expect(() => proposals.add("bot-a", "s-2", undefined, fields, now + 1000)).toThrow(/换一个 operationId/);
    expect(() => proposals.add("bot-a", "s-1", undefined, proposals.fields(raw("login", { goal: "别的目标" }), workspace), now)).toThrow(/换一个 operationId/);
    expect(() => proposals.add("bot-a", "s-1", undefined, proposals.fields(raw("login", { readOnly: true, useWorktree: true }), workspace), now)).toThrow(/换一个 operationId/);
    expect(() => proposals.fields(raw("folder", { useWorktree: false }), workspace)).toThrow(/独立工作树/);
    expect(proposals.fields(raw("audit", { readOnly: true, useWorktree: true }), workspace)).toMatchObject({ readOnly: true, useWorktree: true });
    expect(proposals.fields(raw("current", { readOnly: true }), workspace)).toMatchObject({ readOnly: true, useWorktree: false });
    expect(proposals.fields(raw("legacy", { readOnly: undefined }), workspace).readOnly).toBe(true);
    expect(proposals.fields(raw("feature", { goal: "增加只读检查登录流程的入口" }), workspace)).toMatchObject({ readOnly: false, useWorktree: true });
    expect(() => proposals.fields(raw("invalid", { readOnly: "false" }), workspace)).toThrow(/readOnly/);
    expect(() => proposals.fields(raw("bad id!"), workspace)).toThrow(/operationId/);
    expect(() => proposals.fields(raw("multi", { topicTitle: "两行\n标题" }), workspace)).toThrow(/专题名/);
    expect(() => proposals.fields(raw("empty", { split: " " }), workspace)).toThrow(/拆分思路/);
    expect(() => proposals.fields(raw("flag", { useWorktree: "yes" }), workspace)).toThrow(/useWorktree/);

    // Only the chat it was filed in shows it.
    expect(proposals.forSession("bot-a", "s-1", now).map((entry) => entry.id)).toEqual([first.proposal.id]);
    expect(proposals.forSession("bot-a", "s-2", now)).toEqual([]);

    // Agreed: the built topic is recorded, a second record keeps the first, and it can no longer be declined.
    const accepted = proposals.accepted("bot-a", first.proposal.id, { taskId: "t-1", topicId: "topic-1" }, now + 2000);
    expect(accepted).toMatchObject({ status: "accepted", taskId: "t-1", topicId: "topic-1" });
    expect(proposals.accepted("bot-a", first.proposal.id, { taskId: "t-2", topicId: "topic-2" }, now + 3000)).toMatchObject({ taskId: "t-1", topicId: "topic-1" });
    expect(() => proposals.decline("bot-a", first.proposal.id, now)).toThrow(/已经开过专题/);

    // Declined and expired ones are closed too.
    const other = proposals.add("bot-a", "s-1", undefined, proposals.fields(raw("other"), workspace), now).proposal;
    expect(proposals.decline("bot-a", other.id, now).status).toBe("declined");
    expect(() => proposals.assertOpen(proposals.get("bot-a", other.id, now))).toThrow(/已经拒绝/);
    const late = proposals.add("bot-a", "s-1", undefined, proposals.fields(raw("late"), workspace), now).proposal;
    const expired = proposals.get("bot-a", late.id, now + BOT_TOPIC_PROPOSAL_TTL_MS);
    expect(expired.status).toBe("expired");
    expect(() => proposals.assertOpen(expired)).toThrow(/已过期/);
    expect(() => proposals.decline("bot-a", late.id, now + BOT_TOPIC_PROPOSAL_TTL_MS)).toThrow(/已过期/);
    expect(() => proposals.get("bot-a", "missing")).toThrow(/不存在/);
    expect(proposals.find(["bot-b", "bot-a"], late.id, now).id).toBe(late.id);

    // At most BOT_TOPIC_PROPOSAL_OPEN_LIMIT open at once.
    for (let index = 0; index < BOT_TOPIC_PROPOSAL_OPEN_LIMIT; index++) proposals.add("bot-b", "s-9", undefined, proposals.fields(raw(`p-${index}`), workspace), now);
    expect(() => proposals.add("bot-b", "s-9", undefined, proposals.fields(raw("one-more"), workspace), now)).toThrow(/等用户决定/);
    expect(changes).toBeGreaterThan(0);

    // A damaged record is not overwritten; clearing removes a Bot's proposals.
    store.setKv("bots.topicProposals:bot-x", "{damaged");
    expect(proposals.forSession("bot-x", "s-1")).toEqual([]);
    expect(() => proposals.add("bot-x", "s-1", undefined, fields, now)).toThrow(/损坏/);
    expect(store.getKv("bots.topicProposals:bot-x")?.value).toBe("{damaged");
    proposals.clear("bot-b");
    expect(proposals.forSession("bot-b", "s-9")).toEqual([]);
  } finally {
    store.close();
    removeTempDir(root);
  }
});
