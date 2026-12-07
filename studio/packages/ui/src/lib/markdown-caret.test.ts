import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./markdown.js";

// 「生成中」的光点跟着文字走（2026-11-28，用户：回复还在写时，这个点掉到文字下面单独一行，像个没有内容的项目符号）。
// 光点由 Transcript 交给 Markdown 的 trailing，落在最后一个块自己的行内位置。
const CARET = '<span class="stream-caret" aria-label="生成中"></span>';
const caret = createElement("span", { className: "stream-caret", "aria-label": "生成中" });
const draw = (source: string) => renderToStaticMarkup(createElement(Markdown, { source, trailing: caret }));

describe("Markdown trailing", () => {
  it("sits after the last character of the last paragraph", () => {
    expect(draw("第一段\n\n尾段")).toContain(`尾段${CARET}</p>`);
  });

  it("sits in the last list item, after its text", () => {
    const html = draw("- 第一条\n- 第二条");
    expect(html).toContain(`第二条${CARET}</span></li>`);
    expect(html.match(/stream-caret/g)).toHaveLength(1);
  });

  it("sits at the end of the last item's own list", () => {
    expect(draw("- 第一条\n  - 子项\n  - 另一个子项")).toContain(`另一个子项${CARET}</span></li>`);
  });

  it("sits after a quote's last line", () => {
    expect(draw("> 引用\n> 第二行")).toContain(`第二行${CARET}</blockquote>`);
  });

  it("is left out when the reply ends in a code block or a table", () => {
    expect(draw("说明\n\n```ts\nlet x = 1;\n```")).not.toContain("stream-caret");
    expect(draw("| a | b |\n| --- | --- |\n| 1 | 2 |")).not.toContain("stream-caret");
  });

  it("draws nothing extra when there is no caret", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { source: "尾段" }));
    expect(html).toContain(">尾段</p>");
    expect(html).not.toContain("stream-caret");
  });
});
