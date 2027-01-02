import { it, expect, vi, afterEach } from "vitest";
import { call } from "../host/client.js";
import { recipientSendKey, recipientSettings, requestText, resolveBotMentions, sendBotRequests } from "./useBotRecipients.js";
vi.mock("../host/client.js",()=>({call:vi.fn()}));
afterEach(()=>{vi.unstubAllGlobals();vi.resetAllMocks();});
it("keeps individual receipts after a partial send, retrying only unconfirmed recipients",async()=>{
  const storage=new Map<string,string>();
  vi.stubGlobal("localStorage",{setItem:(k:string,v:string)=>storage.set(k,v),getItem:(k:string)=>storage.get(k),removeItem:(k:string)=>storage.delete(k)});
  const post=vi.mocked(call);
  const recipients=[{botId:"a",destination:"home" as const},{botId:"b",destination:"home" as const}];
  post.mockResolvedValueOnce({id:"batch-0",botId:"a",status:"queued"} as never).mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValueOnce({id:"batch-1",botId:"b",status:"running"} as never);
  const send=()=>sendBotRequests({} as never,"batch",recipients,"test","source",["pic"]);
  await expect(send()).rejects.toThrow("1/2");
  await send();
  expect(post.mock.calls.map(c=>c[2])).toEqual([{id:"a"},{id:"b"},{id:"b"}]);
  for (const [, , , body] of post.mock.calls) expect(body).toMatchObject({ attachments: ["pic"], text: "test" });
  expect(storage.size).toBe(0);
});

it("strips just the selected address and keeps unselected copies and longer names intact", () => {
  const a = { id: "a", name: "甲", binding: { key: "picked", at: 0 } };
  expect(requestText("@甲 问问“@甲方”和“@甲”", [a])).toBe("问问“@甲方”和“@甲”");
  expect(requestText("@甲方 内容", [a])).toBe("@甲方 内容");
  expect(requestText("@甲 内容", [{ ...a, binding: { ...a.binding, recalled: true } }])).toBe("@甲 内容");
});

it("binds direct routing, destination and retry identity to this selection and its attachments", () => {
  const picked = [{ id: "a", name: "甲", binding: { key: "first", at: 0 } }];
  const replaced = [{ id: "a", name: "甲", binding: { key: "next", at: 0 } }];
  const recipients = [{ botId: "a", destination: { sessionId: "selected" } }];
  const scope = recipientSettings(picked, recipients, false);
  expect(Object.values(scope.destinations)).toEqual(["selected"]);
  expect(recipientSettings(replaced, recipients, false).selection).not.toBe(scope.selection);
  const key = recipientSendKey("s", "@甲 提问", ["pic"], picked, recipients, false);
  expect(recipientSendKey("s", "@甲 提问", ["pic"], replaced, recipients, false)).not.toBe(key);
  expect(recipientSendKey("s", "@甲 提问", ["other"], picked, recipients, false)).not.toBe(key);
  expect(recipientSendKey("s", "@甲 提问", ["pic"], picked, recipients, true)).not.toBe(key);
});

it("only accepts a model decision without modifying the existing recipients or sending a message", async () => {
  const input = { id: "a", sourceSessionId: "s", text: "@甲 咨询", attachments: ["pic"], delegated: false,
    recipients: [{ botId: "a", destination: "home" as const }] };
  const resolve = () => resolveBotMentions({} as never, input);
  const post = vi.mocked(call);
  const clarification = { action: "clarify", question: "请指出截图的位置", clarificationId: "source-bound" };
  post.mockResolvedValueOnce({action:"message"} as never).mockResolvedValueOnce({action:"preview"} as never)
    .mockResolvedValueOnce(clarification as never).mockResolvedValueOnce({action:"invalid"} as never);
  await expect(resolve()).resolves.toEqual({ action: "message" });
  await expect(resolve()).resolves.toEqual({ action: "preview" });
  await expect(resolve()).resolves.toEqual(clarification);
  await expect(resolve()).rejects.toThrow("草稿已保留");
  for (const [, path, , body] of post.mock.calls) {
    expect(path).toBe("POST /api/bot-mentions/resolve");
    expect(body).toEqual(input);
  }
});
