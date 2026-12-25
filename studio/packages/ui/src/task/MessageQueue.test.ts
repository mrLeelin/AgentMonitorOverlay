import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { SessionItem } from "@amo-studio/protocol";
import { MessageQueue } from "./MessageQueue.js";
import { NewSessionCard, todoOpening } from "./NewSessionCard.js";

vi.mock("../settings/useSettings.js", () => ({ useSettings: () => null }));
vi.mock("../chat/inputPrefs.js", () => ({ useNewlineShortcut: () => ["shift"], useTaskEnter: () => ({}) }));

it("shows the filed instruction separately from the optional shared input", () => {
  for (const [firstMessage, value, variant] of [["核对标题", "", "stage"], ["查看截图", "只检查第二张", "stage"], ["查看截图", "只检查第二张", "popover"]] as const) {
    const html = renderToStaticMarkup(createElement(NewSessionCard, {
      link: { url: "", token: "" }, task: {} as never, profiles: [], variant, busy: false, onStart() {},
      firstMessage, supplement: { value, change() {} },
    }));
    expect(html).toContain(`class="new-session-brief">${firstMessage}</div>`);
    expect(html).toContain('class="resource-input"');
    expect(html).toContain('aria-label="补充指令"');
    expect(html).toContain(`data-empty="${!value}"`);
  }
});

it("keeps the original instruction and puts additions before hidden references", () => {
  const refs = "\n\n提到的任务：\n- @记录：原单";
  expect(todoOpening("核对标题", "  先列问题 ", true)).toEqual({ text: "核对标题\n\n先列问题", todoStart: "context" });
  expect(todoOpening("查看截图" + refs, "只检查第二张", false)).toEqual({ text: "查看截图\n\n只检查第二张" + refs, todoStart: { insertAt: 4 } });
  expect(todoOpening("查看截图" + refs, " ", false).text).toBe("查看截图" + refs);
  const onlyFiles = "引用文件：\n- notes.md";
  expect(todoOpening(onlyFiles, "核对", false)).toEqual({ text: "核对\n\n" + onlyFiles, todoStart: { insertAt: 0 } });
});

it("binds queue text, image counts, order and actions to the current rows", () => {
  const render = (items: SessionItem[]) => renderToStaticMarkup(createElement(MessageQueue, {
    items, link: { url: "", token: "" }, sessionId: "test", remote: false, async onSend() { return true; },
  }));
  for (const [text, count, reverse] of [["首条", 1, false], ["已修改", 3, true]] as const) {
    const row = { type: "user", delivery: "held", fromPerson: true, afterTurn: true };
    const html = render([
      { ...row, id: "a", seq: 1, queueOrder: reverse ? 2 : 1, text },
      { ...row, id: "b", seq: 2, queueOrder: reverse ? 1 : 2, text: "", images: Array(count).fill({}) },
      { ...row, id: "c", seq: 3, text: "已删除", delivery: "expired" },
    ] as SessionItem[]);
    const rows = html.split('data-testid="queued-message"').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[reverse ? 1 : 0]).toContain(">" + text + "</span>");
    expect(rows[reverse ? 0 : 1]).toContain(">图片 " + count + " 张</span>");
    expect(rows[reverse ? 0 : 1]).toContain("含附件、引用或远程消息暂不支持编辑");
    expect(html).not.toContain("已删除");
    for (const markup of rows) {
      expect(markup.match(/<circle /g)).toHaveLength(6);
      expect(markup.match(/<svg /g)).toHaveLength(4);
      expect([...markup.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])).toEqual(["调整排队顺序", "立即发送", "编辑消息", "删除排队消息"]);
    }
  }
  expect(render([])).toBe("");
});
