import type { GorillaChatPolicy, StudioBot } from "@amo-studio/protocol";
import { expect, it, vi } from "vitest";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { consultBots } from "./chat-consult.js";

const policy: GorillaChatPolicy = { botId: "lead", description: "汇总", capabilities: ["评审"], audience: "owner", projects: [], rules: "仅作建议" };

function fixture() {
  const bot = (id: string): StudioBot => ({ id, name: id, profileId: id, enabled: true, purpose: `评审${id}`, memory: "private-memory", model: `${id}-model`,
    workspaceId: null, taskId: null, homeSessionId: "private-session", permission: "full-access" });
  const members: Record<string, StudioBot> = { lead: bot("lead"), a: bot("a"), b: bot("b") };
  const replyOnly = vi.fn(async ({ profileId }: ReplyOnlyInput) => `意见${profileId}`);
  const host = { store: { getKv: () => undefined }, bots: { bot: (id: string) => members[id] }, runtime: { replyOnly }, commonWorkspace: () => ({ path: "common" }),
    profiles: [{ id: "lead", runtime: "codex" }, { id: "a", runtime: "codex" }, { id: "b", runtime: "claude" }] };
  const controller = new AbortController();
  const consult = (ids: string[]) => consultBots(host as unknown as Parameters<typeof consultBots>[0], policy, ids, "文档正文", controller.signal);
  return { members, replyOnly, controller, consult };
}

it("asks each reviewer once in isolation and gives the lead only this request and the reviews", async () => {
  const { consult, replyOnly } = fixture();
  expect(await consult(["a", "b"])).toBe("意见lead");
  const calls = replyOnly.mock.calls.map(([input]) => input);
  expect(calls.map(({ profileId }) => profileId)).toEqual(["a", "b", "lead"]);
  for (const input of calls) {
    expect(input.cwd).toBe("common");
    expect(input.options.model).toBe(`${input.profileId}-model`);
    expect(input.instructions).toContain(policy.rules);
    expect(input.instructions.startsWith("## amo_whoami")).toBe(true);
    expect(input.instructions).toContain("在猩球办公接住对话");
    expect(JSON.parse(input.instructions.split("\n")[1]!).当前情况.联网搜索).toEqual({ authorized: false, available: false });
    expect(input.instructions).toContain('"名字":"' + input.profileId + '"');
    expect(JSON.stringify(input)).not.toMatch(/private-memory|private-session|full-access/);
  }
  expect(calls[0]!.text).toBe("文档正文");
  expect(calls[1]!.text).toBe("文档正文");
  expect(JSON.parse(calls[2]!.text)).toEqual({ question: "文档正文", reviews: [{ name: "a", answer: "意见a" }, { name: "b", answer: "意见b" }] });
});

it("validates every recipient before sending any data", async () => {
  const { consult, members, replyOnly } = fixture();
  for (const ids of [[], ["lead"], ["a", "a"], ["a", "b", "c", "d"]]) await expect(consult(ids)).rejects.toThrow(/请选择/);
  members.b!.enabled = false;
  await expect(consult(["a", "b"])).rejects.toThrow(/不可用/);
  members.b!.enabled = true;
  members.b!.preferences = { allowGroupAsk: false, inactiveDays: 5, notifications: { approval: false, completed: false, failed: false } };
  await expect(consult(["a", "b"])).rejects.toThrow(/不可用/);
  expect(replyOnly).not.toHaveBeenCalled();
});

it("reports partial failures without disclosing errors and skips summary when nobody replies", async () => {
  const { consult, replyOnly } = fixture();
  replyOnly.mockRejectedValueOnce(new Error("secret"));
  expect(await consult(["a", "b"])).toBe("未收到回复：a。\n\n意见lead");
  expect(replyOnly.mock.calls[2]![0].text).not.toContain("secret");
  replyOnly.mockResolvedValueOnce(" ");
  await expect(consult(["a"])).rejects.toThrow(/没有收到/);
  expect(replyOnly).toHaveBeenCalledTimes(4);
});

it("propagates cancellation to peers and never starts a summary after cancellation", async () => {
  const { consult, controller, replyOnly } = fixture();
  const pending = consult(["a"]);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(replyOnly.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(replyOnly).toHaveBeenCalledTimes(1);
});
