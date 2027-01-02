import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { expect, it } from "vitest";
import { historyWindow } from "./history.js";

const request = (content: string): MessageParam => ({ role: "user", content });
const response = (text: string): MessageParam => ({ role: "assistant", content: [{ type: "text", text }] });
function pair(number: number, outputs: string[]): MessageParam[] {
  const ids = outputs.map((_, i) => "tool-" + number + "-" + i);
  return [
    { role: "assistant", content: [
      { type: "thinking", thinking: "private reasoning " + number, signature: "sig-" + number },
      ...ids.map(id => ({ type: "tool_use" as const, id, name: "read", input: { path: "untrusted-private-path" } })),
    ] },
    { role: "user", content: outputs.map((content, i) => ({ type: "tool_result" as const, tool_use_id: ids[i]!, content, is_error: i === 1 })) },
  ];
}
const media: MessageParam = { role: "user", content: [
  { type: "text", text: "附件 item-abc#1" },
  { type: "image", source: { type: "base64", media_type: "image/png", data: "AAABBBBCCCC" } },
] };
const read = async (window: ReturnType<ReturnType<typeof historyWindow>>, args: Record<string, unknown>) =>
  JSON.parse(await window.tool!.run(args, new AbortController().signal));

it("uses a bounded prompt across hundreds of turns and keeps a same-session pointer to omitted decisions", async () => {
  const rows = [request("最初的约定"), response("目标已记录")];
  for (let i = 1; i <= 750; i++) rows.push(request("第 " + i + " 轮 " + "旧要求".repeat(70)), response("本轮答复 " + i));
  rows.push(request("第二个方案还有个条件"), response("第二个方案仅限桌面端，不发布。"), request("可以。"));
  const original = JSON.stringify(rows);
  Object.defineProperty(rows[36]!, "toJSON", { value: () => { throw Error("re-encoded an omitted middle turn"); }, configurable: true });
  const project = historyWindow(rows);
  const small = project(50_000, "原系统身份", []);
  const large = project(150_000, "原系统身份", []);
  expect(small.messages[0]).toEqual(request("最初的约定"));
  expect(small.messages.slice(-5)).toEqual(rows.slice(-5));
  expect(small.messages.length).toBeLessThan(large.messages.length);
  expect(Buffer.byteLength(JSON.stringify(small.messages))).toBeLessThan(100_000);
  expect(small.system).toContain("原系统身份");
  expect(small.system).toContain("history_read");
  expect(JSON.stringify(small.messages)).not.toContain("第 18 轮 ");
  expect(await read(small, { message: 37 })).toMatchObject({ role: "user", text: (rows[36] as MessageParam).content });
  const index = await read(small, { offset: 36 });
  expect(index.page[0]).toMatchObject({ message: 37, role: "user" });
  expect(index.next).toBe(52);
  Reflect.deleteProperty(rows[36]!, "toJSON");
  expect(JSON.stringify(rows)).toBe(original);
  expect(project(null, "", []).messages).toEqual(project(272_000, "", []).messages);
  expect(project(50_000, "人".repeat(15_000), []).messages.length).toBeLessThan(small.messages.length);
});

it("keeps full original messages on disk and omits historical media, thinking, tool input and long outputs on the wire", async () => {
  const log = "工具日志".repeat(5000) + "最终状态";
  const history = [media, ...pair(1, [log]), response("最后的答复。"), request("再核对一次")];
  const before = JSON.stringify(history);
  const copy = historyWindow(history)(50_000, "", []);
  expect(JSON.stringify(copy.messages)).toContain("附件 item-abc#1");
  expect(JSON.stringify(copy.messages)).toContain("最后的答复。");
  expect(JSON.stringify(copy.messages)).not.toMatch(/AAABBBBCCCC|private reasoning|sig-1|untrusted-private-path|工具日志/);
  expect(JSON.stringify(await read(copy, {}))).not.toMatch(/AAABBBBCCCC|private reasoning|sig-1|untrusted-private-path/);
  const result = await read(copy, { message: 3 });
  expect(result.role).toBe("tool");
  expect(result.text).toContain("工具日志");
  expect(result.next).toBe(4000);
  expect((await read(copy, { message: 3, offset: 20_000 })).text).toContain("最终状态");
  expect(before).toBe(JSON.stringify(history));
  await expect(read(copy, { message: 6 })).rejects.toThrow();
  await expect(read(copy, { message: 2, sessionId: "another-chat" })).rejects.toThrow();
  await expect(read(copy, { offset: -1 })).rejects.toThrow();
  history.push(response("尚未产生时就列入的答复"));
  await expect(read(copy, { message: 6 })).rejects.toThrow();
});

it("keeps the last signed tool call and all parallel result ids together under pressure", async () => {
  const history = [request("最早的约定"), response("已经记录。"), request("不要发布"), response("只在本地执行。"), media];
  const render = historyWindow(history);
  for (let i = 0; i < 80; i++) history.push(...pair(i, ["大".repeat(36_000), "第一次报错".repeat(4500)]));
  const output = render(50_000, "当前权限", [{ name: "read" }]);
  const current = output.messages.indexOf(media);
  expect(current).toBe(4);
  expect(output.messages.slice(0, current)).toEqual(history.slice(0, current));
  expect(output.messages.at(-2)).toEqual(history.at(-2));
  expect(Buffer.byteLength(JSON.stringify(output.messages))).toBeLessThan(100_000);
  expect(output.messages.at(-1)).toMatchObject({ role: "user", content: [
    { type: "tool_result", tool_use_id: "tool-79-0", content: expect.stringContaining("history_read"), is_error: false },
    { type: "tool_result", tool_use_id: "tool-79-1", content: expect.stringContaining("history_read"), is_error: true },
  ] });
  expect((output.messages.length - current) % 2).toBe(1);
  for (let i = current + 1; i < output.messages.length; i += 2) {
    const [a, b] = output.messages.slice(i, i + 2).map(m => Array.isArray(m.content) ? m.content : []);
    expect(a!.flatMap(block => block.type === "tool_use" ? [block.id] : []))
      .toEqual(b!.flatMap(block => block.type === "tool_result" ? [block.tool_use_id] : []));
  }
  expect(await read(output, { message: 7 })).toMatchObject({ text: expect.stringContaining("大") });
});

it("never clips a live goal, system instructions or the last signed call even when they exceed the replay estimate", () => {
  const goal = request("开头" + "目标".repeat(25_000) + "结尾");
  const history = [request("较早的消息"), response("先前的回复"), goal];
  const render = historyWindow(history);
  const instructions = "指令".repeat(22_000);
  const initial = render(50_000, instructions, []);
  expect(initial.system).toContain(instructions);
  expect(initial.messages).toEqual([goal]);
  history.push(...pair(1, ["success"]));
  const later = render(50_000, instructions, []);
  expect(later.messages[0]).toEqual(goal);
  expect(later.messages[1]).toEqual(history.at(-2));
  expect(later.messages[2]).toEqual(history.at(-1));
});

it("preserves an opening goal and the latest correction even when their own answers are too large", async () => {
  const long = "很长的历史答复".repeat(20_000);
  const rows = [request("保留原来的资源"), response(long), request("只调整位置"), response(long), request("继续")];
  const view = historyWindow(rows)(50_000, "", []);
  expect(view.messages.filter(row => row.role === "user")).toEqual([rows[0], rows[2], rows[4]]);
  expect(JSON.stringify(view.messages)).not.toContain("很长的历史答复");
  expect((await read(view, { message: 4 })).text).toContain("很长的历史答复");
});

it("sends a long tool report once, keeps the actionable tail, then exposes the original page on demand", async () => {
  const log = "a".repeat(30500) + "end";
  const rows = [request("核对计划")];
  const project = historyWindow(rows);
  rows.push(...pair(1, [log]));
  expect(project(null, "", []).messages).toEqual(rows);
  rows.push(...pair(2, ["done"]));
  const view = project(null, "", []);
  expect(view.messages.at(-2)).toEqual(rows.at(-2));
  expect(JSON.stringify(view.messages[2])).toContain("end");
  expect(JSON.stringify(view.messages[2])).toContain("history_read");
  expect(JSON.stringify(view.messages[2])).not.toContain(log);
  expect((await read(view, { message: 3, offset: 30000 })).text).toContain("end");
  expect(JSON.stringify(rows[2])).toContain(log);
});

it("keeps short conversation and completed tool turns unchanged", () => {
  const rows = [request("hello"), ...pair(2, ["ok"]), response("yes"), request("continue")];
  const input = historyWindow(rows)(50_000, "identity", []);
  expect(input).toEqual({ system: "identity", messages: rows, tool: undefined });
});
