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
  return { input, model:vi.spyOn(runtime,"replyOnly"), host, store, body, file, image, owner, recipient, workspace };
}

it.each(["home","new"])("delivers material to %s without a separate decision or duplicate and checks the recipient scope",async destination=>{
  const {input,model,host,store,recipient,owner,workspace}=setup();
  const sourceSessionId=(await host.bots.home(owner.id)).id;
  const material={id:"letter",text:input.text,sourceSessionId,attachments:input.attachments,destination};
  const request=await host.bots.request(recipient.id,material);
  expect(request.sessionId).toBeTruthy();
  expect(store.getItem("bot-request:"+request.id)).toMatchObject({sessionId:request.sessionId,images:[{id:input.attachments[0]}]});
  await host.bots.request(recipient.id,material);
  expect(store.findItems(request.sessionId!,"user")).toHaveLength(1);
  await expect(host.bots.request(recipient.id,{...material,attachments:[]})).rejects.toMatchObject({code:"conflict"});
  setWorkspaceAllowedBots(store,workspace.id,[owner.id]);
  expect(await host.bots.request(recipient.id,{...material,id:"revoked"})).toMatchObject({status:"failed"});
  expect(model).not.toHaveBeenCalled();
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
