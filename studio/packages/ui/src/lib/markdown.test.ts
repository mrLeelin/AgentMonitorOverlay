import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseBlocks, renderInline, type Block } from "./markdown.js";

it("renders embedded raster images and links without exposing a data URI as a navigation target",()=>{
  const src="data:image/webp;base64,UklGRg==";
  const render=(text:string)=>renderToStaticMarkup(renderInline(text));
  expect(render("![首页]("+src+")")).toContain('alt="首页"');
  expect(render("![首页]("+src+")")).toContain('src="'+src+'"');
  expect(render("[放大](<"+src+">)")).toContain("查看大图 · 放大");
  expect(render("[放大]("+src+")")).not.toContain("href=");
  for(const target of ["data:text/html;base64,Zm9v","data:image/svg+xml;base64,Zm9v","data:image/webp;base64,%%%"]){
    expect(render("![坏图]("+target+")")).not.toMatch(/<img|<a |data:/);
  }
});

it("keeps authorization links clickable inside emphasis and preserves query parameters", () => {
  for (const marker of ["", "*", "**"]) {
    const html = renderToStaticMarkup(renderInline(`${marker}点击[只读授权](https://example.org/verify?flow_id=test&user_code=DEMO)，授权后告诉我。${marker}`));
    expect(html).toContain('href="https://example.org/verify?flow_id=test&amp;user_code=DEMO"');
    expect(html).toContain("</svg>只读授权</a>，授权后告诉我。");
  }
});

const kinds = (blocks: Block[]) => blocks.map((b) => b.kind);
/** The source slice a block covers must be exactly its markdown, so annotations can anchor to it. */
const slice = (src: string, b: Block) => src.slice(b.start, b.end);

describe("parseBlocks", () => {
  it("only treats exported tables as blocks in documents and outside fences", () => {
    const table = "<table>\n<tr><td>A</td></tr>\n</table>";
    const src = `<!-- Source: a.docx -->\n${table}\n\n\`\`\`html\n${table}\n\`\`\``;
    expect(kinds(parseBlocks(src))).toEqual(["paragraph", "code"]);
    const blocks = parseBlocks(src, true);
    expect(kinds(blocks)).toEqual(["htmlTable", "code"]);
    expect(src.slice(blocks[0]!.start, blocks[0]!.end)).toBe(table);
    expect(kinds(parseBlocks("<table>\n# Next", true))).toEqual(["paragraph", "heading"]);
  });

  it("splits fenced code, headings, lists, quotes and paragraphs with source ranges", () => {
    const src = ["# 标题", "", "第一段", "继续", "", "- a", "- b", "", "> 引用", "> 第二行", "", "```ts", "const x = 1;", "```", "尾段"].join("\n");
    const blocks = parseBlocks(src);
    expect(kinds(blocks)).toEqual(["heading", "paragraph", "list", "quote", "code", "paragraph"]);
    expect(blocks.map((b) => slice(src, b))).toEqual(["# 标题", "第一段\n继续", "- a\n- b", "> 引用\n> 第二行", "```ts\nconst x = 1;\n```", "尾段"]);
    expect(blocks[3]).toMatchObject({ kind: "quote", text: "引用\n第二行" });
    expect(blocks[4]).toMatchObject({ kind: "code", lang: "ts", text: "const x = 1;" });
  });

  it("nests indented list items", () => {
    const blocks = parseBlocks(["1. 准备", "   - 读配置", "   - 读表", "2. 执行", "- 另一个列表"].join("\n"));
    expect(blocks).toHaveLength(1);
    const list = (blocks[0] as Extract<Block, { kind: "list" }>).list;
    expect(list.ordered).toBe(true);
    expect(list.items.map((i) => i.text)).toEqual(["准备", "执行", "另一个列表"]);
    expect(list.items[0]!.children).toEqual({ ordered: false, items: [{ text: "读配置", children: null }, { text: "读表", children: null }] });
  });

  it("keeps one list across blank lines, sub-lists and indented paragraphs (2026-10-30: it showed 1, 1, 1 2)", () => {
    const src = ["## 先定", "", "1. **目录**。两种做法：", "   - **A 原地**", "   - **B 复制**", "", "   我倾向于 A。", "", "2. **显示**。", "   - 第一阶段", "", "3. **渠道**。", "", "4. **批量**。", "", "## 想请你定的", "", "- 第 1 点"].join("\n");
    const blocks = parseBlocks(src);
    expect(kinds(blocks)).toEqual(["heading", "list", "heading", "list"]);
    const list = (blocks[1] as Extract<Block, { kind: "list" }>).list;
    expect(list.items.map((i) => i.text)).toEqual(["**目录**。两种做法：", "**显示**。", "**渠道**。", "**批量**。"]);
    expect(list.items[0]!.children!.items.map((i) => i.text)).toEqual(["**A 原地**", "**B 复制**"]);
    expect(list.items[0]!.after).toEqual(["我倾向于 A。"]);
    expect(src.slice(blocks[1]!.start, blocks[1]!.end).endsWith("4. **批量**。")).toBe(true);
    // A paragraph before any sub-list stays with the item's text; a list after a plain paragraph is a new one.
    const [one] = parseBlocks("1. 第一\n\n   接着说\n2. 第二");
    expect((one as Extract<Block, { kind: "list" }>).list.items.map((i) => i.text)).toEqual(["第一\n\n接着说", "第二"]);
    expect(kinds(parseBlocks("- a\n\n段落\n\n- b"))).toEqual(["list", "paragraph", "list"]);
    expect(kinds(parseBlocks("1. a\n\n- b"))).toEqual(["list", "list"]);
  });

  it("an ordered list that starts later keeps its number", () => {
    expect((parseBlocks("3. 第三\n4. 第四")[0] as Extract<Block, { kind: "list" }>).list.start).toBe(3);
    expect((parseBlocks("1. 第一")[0] as Extract<Block, { kind: "list" }>).list.start).toBeUndefined();
  });

  it("parses pipe tables and pads short rows", () => {
    const src = ["| 表 | 概率和 |", "| --- | ---: |", "| Boss_Lv20 | 0.97 |", "| Chest_Rare |"].join("\n");
    const [table] = parseBlocks(src);
    expect(table).toMatchObject({ kind: "table", header: ["表", "概率和"], rows: [["Boss_Lv20", "0.97"], ["Chest_Rare", ""]] });
    expect(slice(src, table!)).toBe(src);
  });

  it("does not treat a lone pipe line as a table", () => {
    expect(kinds(parseBlocks("a | b\nnext line"))).toEqual(["paragraph"]);
  });

  it("keeps an unterminated fence as code (streaming replies)", () => {
    expect(parseBlocks("```\npartial")).toMatchObject([{ kind: "code", lang: "", text: "partial" }]);
  });

  it("treats html as plain text", () => {
    expect(parseBlocks("<script>alert(1)</script>")).toMatchObject([{ kind: "paragraph", text: "<script>alert(1)</script>" }]);
  });

  it("reports ranges against the LF-normalised text", () => {
    const blocks = parseBlocks("a\r\n\r\nb");
    expect(blocks.map((b) => [b.start, b.end])).toEqual([
      [0, 1],
      [3, 4],
    ]);
  });
});

it("keeps shorter and opposite fences inside a longer block and preserves offsets", () => {
  for (const fence of ["````", "~~~~"]) {
    const src = fence + "text\n```ts\nconst x = 1\n```\n~~~\n" + fence + fence[0] + "\n# End";
    const blocks = parseBlocks(src);
    expect(kinds(blocks)).toEqual(["code", "heading"]);
    expect(blocks[0]).toMatchObject({ lang: "text", text: "```ts\nconst x = 1\n```\n~~~" });
    expect(slice(src, blocks[0]!)).toBe(src.split("\n# End")[0]);
  }
});
