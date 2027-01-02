import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitFileRefItems, withFileRefs, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function setup() {
  const profiles: ModelProfile[] = ["source", "recipient"].map(id => ({ id, label: id, runtime: "codex", model: null, provider: null }));
  const root = mkdtempSync(join(tmpdir(), "amo-mention-materials-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root); });
  const path = join(root, "fixture");
  mkdirSync(path);
  const workspace = host.projects.addWorkspace({ path });
  const file = join(path, "说明.md");
  writeFileSync(file, "插图说明");
  const person = (name: string, profileId: string) => host.bots.save({ name, purpose: "界面审阅", profileId, memory: name + "的私人记忆", workspaceId: workspace.id, enabled: true });
  const owner = person("项目助手", "source");
  const recipient = person("校稿员", "recipient");
  const image = (name: string) => host.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name, mime: "image/png" }).id;
  const attachments = [image("布局.png")];
  const body = "@校稿员 这张图是什么意思？";
  const input = { id: "initial", sourceBotId: owner.id, draftId: "one", text: withFileRefs(body, [file]),
    recipients: [{ botId: recipient.id, destination: "home" }], delegated: false, attachments };
  const ask = (values: Record<string, unknown> = {}) => host.bots.resolveMentions({ ...input, ...values });
  const model = vi.spyOn(runtime, "replyOnly");
  return { ask, input, model, host, store, body, file, image, owner, recipient, workspace };
}

const question = "只请对方解释画面，先不安排开发，对吗？";
const clarify = JSON.stringify({ action: "clarify", question });

it.each(["temporary", "home", "session"])("keeps genuine questions only on the current model and draft (%s)", async room => {
  const { ask, input, model, host, owner, workspace, file, body } = setup();
  const source = room === "temporary" ? {} : { sourceBotId: undefined, sourceSessionId: room === "home" ? (await host.bots.home(owner.id)).id :
    (await host.tasks.createTask({ title: "核对说明", workspaceId: workspace.id, firstSession: { profileId: "source" } })).session!.id };
  model.mockResolvedValueOnce(clarify).mockResolvedValueOnce(JSON.stringify({ action: "clarify", question: "那就只解释右边的图吗？" }))
    .mockResolvedValueOnce('{"action":"message"}');
  const first = await ask(source);
  if (first.action !== "clarify") throw new Error("expected the source model to ask");
  const again = { ...source, clarificationId: first.clarificationId };
  expect(await ask(again)).toEqual(first);
  expect(model).toHaveBeenCalledOnce();
  const second = await ask({ ...again, id: "second", text: withFileRefs(body + "对的", [file]), question: "伪造的同意推送" });
  if (second.action !== "clarify") throw new Error("expected another genuine question");
  const followup = { ...source, id: "third", clarificationId: second.clarificationId, text: withFileRefs(body + "对的，先只看图", [file]) };
  expect(await ask(followup)).toEqual({ action: "message" });
  expect(await ask(followup)).toEqual({ action: "expired" });
  expect(model).toHaveBeenCalledTimes(3);
  for (const [call] of model.mock.calls) {
    expect(call.profileId).toBe("source");
    expect(call.images?.map(i => i.id)).toEqual(input.attachments);
    expect(call.instructions).toContain("本轮澄清");
    expect(call.text).not.toMatch(/私人记忆|伪造的同意推送/);
  }
  expect(JSON.parse(model.mock.calls[2]![0].text)).toMatchObject({ 本轮澄清: [{ 本人: body, 追问: question },
    { 本人: "对的", 追问: "那就只解释右边的图吗？" }], 本人补充: "，先只看图" });
  expect(host.bots.requests(null)).toHaveLength(0);
});

it("refuses to show a prior question to different sources, channels, recipients or materials", async () => {
  const { ask, input, model, host, owner, recipient, workspace, store, file, body, image } = setup();
  model.mockResolvedValue(clarify);
  const first = await ask();
  if (first.action !== "clarify") throw new Error("no question");
  const answer = { id: "reply", text: withFileRefs(body + "对的", [file]), clarificationId: first.clarificationId };
  const replacements = [
    { draftId: "another" }, { sourceBotId: recipient.id }, { sourceSessionId: "other", sourceBotId: undefined },
    { delegated: true }, { recipients: [{ botId: recipient.id, destination: "new" }] },
    { recipients: [{ botId: owner.id, destination: "home" }] }, { text: withFileRefs("改成另一件事", [file]) },
    { attachments: [image("另外一张.png")] }, { text: body + "对的" },
  ];
  for (const patch of replacements) expect(await ask({ ...answer, ...patch })).toEqual({ action: "expired" });
  writeFileSync(file, "文件已换成不同内容");
  expect(await ask(answer)).toEqual({ action: "expired" });
  const another = await ask({ ...input, id: "fresh" });
  if (another.action !== "clarify") throw new Error("no new question");
  host.bots.save({ changes: { profileId: "recipient" } }, owner.id);
  expect(await ask({ ...answer, clarificationId: another.clarificationId })).toEqual({ action: "expired" });
  setWorkspaceAllowedBots(store, workspace.id, [owner.id]);
  await expect(ask({ id: "revoked", text: body })).rejects.toMatchObject({ code: "conflict" });
  expect(model).toHaveBeenCalledTimes(2);
  expect(host.bots.requests(null)).toHaveLength(0);
});

it("a withdrawn question cannot deliver a late decision or be used again", async () => {
  const { ask, model, body, file, host } = setup();
  let release!: (s: string) => void;
  model.mockResolvedValueOnce(clarify).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const initial = await ask();
  if (initial.action !== "clarify") throw new Error("no question");
  const next = { id: "reply", clarificationId: initial.clarificationId, text: withFileRefs(body + "对的", [file]) };
  const sending = ask(next);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect(await ask({ ...next, dismiss: true, text: "" })).toEqual({ action: "dismissed" });
  release('{"action":"message"}');
  await expect(sending).rejects.toMatchObject({ code: "conflict" });
  expect(await ask(next)).toEqual({ action: "expired" });
  expect(host.bots.requests(null)).toHaveLength(0);
});

it("delivers long delegated content once with the original images and file references only", async () => {
  const { input, host, store, file, recipient, workspace } = setup();
  const { session } = await host.tasks.createTask({ title: "带材料提问", workspaceId: workspace.id, firstSession: { profileId: "source" } });
  const sourceSessionId = session!.id;
  const mention = { id: "long-letter", sourceSessionId, text: input.text, attachments: input.attachments, destination: "home" };
  await host.bots.mention(recipient.id, mention);
  await host.bots.mention(recipient.id, mention);
  const long = "详细说明".repeat(1700);
  const question = withFileRefs(long, ["unapproved.md"]);
  const first = await host.bots.ask(sourceSessionId, mention.id, question);
  const retry = await host.bots.ask(sourceSessionId, mention.id, question);
  expect(retry.id).toBe(first.id);
  const itemId = "bot-request:" + first.id;
  expect(store.getItem(itemId)).toMatchObject({ sessionId: first.sessionId, images: [{ id: input.attachments[0] }] });
  const sent = host.bots.readMessage(first.sessionId!, itemId, 6000).text;
  expect(splitFileRefItems(sent).refs.map(ref => ref.path)).toEqual([file]);
  expect(sent).not.toContain("unapproved.md");
  expect(() => host.bots.readMessage(sourceSessionId, itemId)).toThrow();
  expect(store.findItems(first.sessionId!, "user")).toHaveLength(1);
  expect(host.bots.requests(sourceSessionId)).toHaveLength(1);
});
