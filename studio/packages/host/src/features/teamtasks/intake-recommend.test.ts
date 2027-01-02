import { existsSync, readdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { FeatureHost } from "../../core/feature.js";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { recommendLead } from "./intake-recommend.js";

const answer = '{"leadBotId":"lead"}';
function setup() {
  const dispatcher = { id: "dispatcher", name:"分派助手",purpose:"分析工单",enabled: true, profileId: "local", model: "model", effort: "high", permission: "full" };
  const lead = { id: "lead", name: "UI", purpose: "a".repeat(600), enabled: true, memory: "private" };
  const profile = { id: "local", runtime: "codex", hidden: false, unavailable: "" };
  const replyOnly = vi.fn(async (_: ReplyOnlyInput) => answer);
  const getKv = vi.fn(() => ({ value: "1" }));
  const host = { store: { getKv }, profiles: [profile], runtime: { replyOnly }, bots: { list: () => [dispatcher, lead, { ...lead, id: "disabled", enabled: false }] } } as unknown as FeatureHost<"bots">;
  const run = () => recommendLead(host, dispatcher.id, [lead.id, "disabled"], "UI fix");
  return { dispatcher, lead, profile, replyOnly, getKv, run };
}

it.each(["codex", "claude", "deepseek"])("isolates the %s dispatcher and limits its input", async (runtime) => {
  const { run, profile, replyOnly } = setup();
  profile.runtime = runtime;
  let files: string[] | undefined;
  replyOnly.mockImplementation(async ({ cwd }) => { files = readdirSync(cwd); return answer; });
  expect(await run()).toBe("lead");
  const [input] = replyOnly.mock.calls[0]!;
  expect(files).toEqual([]);
  expect(existsSync(input.cwd)).toBe(false);
  expect(input.profileId).toBe("local");
  expect(input.instructions).toMatch(/^## amo_whoami/);
  expect(input.instructions).toContain("分派助手");
  expect(input.instructions).toContain("提供配置草案和人选建议");
  expect(input.instructions).not.toContain("private");
  expect(input.options).toEqual({ model: "model", effort: "high" });
  expect(JSON.parse(input.text)).toEqual({ title: "UI fix", candidates: [{ id: "lead", name: "UI", purpose: "a".repeat(500) }] });
});

it.each(['{"leadBotId":null}', '{"leadBotId":"dispatcher"}', '{"leadBotId":"disabled"}', '{"leadBotId":"lead","extra":1}', 'bad json', '{}'])("rejects %s", async (reply) => {
  const { run, replyOnly } = setup();
  replyOnly.mockResolvedValue(reply);
  expect(await run()).toBeNull();
  expect(replyOnly).toHaveBeenCalledOnce();
});

it.each(["global", "dispatcher", "lead", "hidden", "unavailable", "remote", "unsupported"])("skips dispatch: %s", async (reason) => {
  const { run, replyOnly, profile, dispatcher, lead, getKv } = setup();
  if (reason === "global") getKv.mockReturnValue({ value: "0" });
  if (reason === "dispatcher") dispatcher.enabled = false;
  if (reason === "lead") lead.enabled = false;
  if (reason === "hidden") profile.hidden = true;
  if (reason === "unavailable") profile.unavailable = "offline";
  if (reason === "remote") profile.id = dispatcher.profileId = "remote:device:local";
  if (reason === "unsupported") profile.runtime = "dsh";
  expect(await run()).toBeNull();
  expect(replyOnly).not.toHaveBeenCalled();
});

it.each(["error", "late"])("discards %s replies and removes the temporary directory", async (reason) => {
  const { run, replyOnly } = setup();
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  try {
    replyOnly.mockImplementation(async () => {
      if (reason === "error") throw new Error("offline");
      controller.abort();
      return answer;
    });
    expect(await run()).toBeNull();
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(existsSync(replyOnly.mock.calls[0]![0].cwd)).toBe(false);
  } finally { timeout.mockRestore(); }
});
