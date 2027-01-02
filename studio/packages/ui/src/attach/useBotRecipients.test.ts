import { it, expect, vi, afterEach } from "vitest";
import { call } from "../host/client.js";
import { recipientSendKey, recipientSettings, requestText, sendBotRequests } from "./useBotRecipients.js";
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

it("sends the selected person's original message and materials in one request",async()=>{
  const post=vi.mocked(call);
  post.mockResolvedValueOnce({id:"direct-0",sessionId:"home",botId:"a",status:"running"} as never);
  await sendBotRequests({} as never,"direct",[{botId:"a",destination:"home"}],"请解释这张图",undefined,["pic"]);
  expect(post).toHaveBeenCalledExactlyOnceWith({},"POST /api/bots/:id/requests",{id:"a"},
    {id:"direct-0",destination:"home",attachments:["pic"],text:"请解释这张图"});
});
