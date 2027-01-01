import { createContext, Fragment, memo, useContext, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { embeddedRaster, MARKDOWN_LINK } from "@amo-studio/protocol";
import { copyText } from "../host/client.js";
import { languageForFence } from "./highlight.js";
import { IconGlobe } from "../chat/icons.js";
import { CodeTokens } from "./CodeTokens.js";
import { useWorkerHighlight } from "./useWorkerHighlight.js";
import { Modal } from "./Modal.js";

// Safe markdown for agent replies: fenced code, headings, nested lists, tables, quotes, paragraphs, and inline
// code / bold / italic / links. Everything is rendered as React text, never as HTML. Every block carries its
// [start, end) range in the source so annotations can anchor to it (stage 2).

export interface ListItem {
  text: string;
  children: ListNode | null;
  /** Indented paragraphs that came after its child list (shown below it). */
  after?: string[];
}
export interface ListNode {
  ordered: boolean;
  items: ListItem[];
  /** An ordered list's first number when it is not 1. */
  start?: number;
}

/** A list's lines: its items, and paragraphs indented under an item after a blank line. */
type ListLine = { indent: number; ordered: boolean; num: number; text: string; para?: true };

export type Block = { start: number; end: number } & (
  | { kind: "code"; lang: string; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; list: ListNode }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "htmlTable"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "paragraph"; text: string }
);

const LIST_ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map((c) => c.trim());
}

/** Builds nested lists from indented item lines (2+ spaces of extra indent opens a child list). */
function newList(l: ListLine): ListNode {
  return { ordered: l.ordered, items: [], ...(l.ordered && l.num !== 1 ? { start: l.num } : {}) };
}

function buildList(lines: ListLine[]): ListNode {
  const root = newList(lines[0]!);
  const stack: Array<{ node: ListNode; indent: number }> = [{ node: root, indent: lines[0]!.indent }];
  for (const l of lines) {
    if (l.para) {
      // The item it is indented under: the deepest one whose own marker sits left of it.
      while (stack.length > 1 && l.indent <= stack.at(-1)!.indent) stack.pop();
      const owner = stack.at(-1)!.node.items.at(-1);
      if (!owner) continue;
      if (owner.children) (owner.after ??= []).push(l.text);
      else owner.text += `\n\n${l.text}`;
      continue;
    }
    while (stack.length > 1 && l.indent < stack.at(-1)!.indent) stack.pop();
    let top = stack.at(-1)!;
    if (l.indent >= top.indent + 2 && top.node.items.length) {
      const parent = top.node.items.at(-1)!;
      parent.children ??= newList(l);
      stack.push({ node: parent.children, indent: l.indent });
      top = stack.at(-1)!;
    }
    top.node.items.push({ text: l.text, children: null });
  }
  return root;
}

export function parseBlocks(source: string, documentMode = false): Block[] {
  const src = source.replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const offsets: number[] = [];
  let pos = 0;
  for (const line of lines) {
    offsets.push(pos);
    pos += line.length + 1;
  }
  const lineEnd = (i: number) => Math.min(src.length, offsets[i]! + lines[i]!.length);

  const blocks: Block[] = [];
  let para: number[] = [];
  const flush = () => {
    if (!para.length) return;
    blocks.push({ kind: "paragraph", text: para.map((i) => lines[i]).join("\n"), start: offsets[para[0]!]!, end: lineEnd(para.at(-1)!) });
    para = [];
  };

  scan: for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const first = i;
      const body: string[] = [];
      i++;
      const closing = new RegExp("^\\s*" + fence[1]![0] + "{" + fence[1]!.length + ",}\\s*$");
      while (i < lines.length && !closing.test(lines[i]!)) body.push(lines[i++]!);
      const last = Math.min(i, lines.length - 1);
      blocks.push({ kind: "code", lang: fence[2] ?? "", text: body.join("\n"), start: offsets[first]!, end: lineEnd(last) });
      continue;
    }
    if (documentMode && /^\s*<!--.*-->\s*$/.test(line)) {
      flush();
      continue;
    }
    if (documentMode && /^\s*<table[\s>]/i.test(line)) {
      let last = i;
      while (last < lines.length) {
        if (last !== i && /^\s*(?:```|~~~|<table[\s>])/i.test(lines[last]!)) break;
        if (/<\/table>\s*$/i.test(lines[last]!)) {
          flush();
          blocks.push({ kind: "htmlTable", text: src.slice(offsets[i], lineEnd(last)), start: offsets[i]!, end: lineEnd(last) });
          i = last;
          continue scan;
        }
        last++;
      }
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]!, start: offsets[i]!, end: lineEnd(i) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      flush();
      const first = i;
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(splitRow(lines[i++]!));
      i--;
      blocks.push({ kind: "table", header, rows: rows.map((r) => header.map((_, c) => r[c] ?? "")), start: offsets[first]!, end: lineEnd(i) });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flush();
      const first = i;
      const items: ListLine[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]!);
        if (m) {
          items.push({ indent: m[1]!.length, ordered: !!m[3], num: m[3] ? Number(m[3]) : 0, text: m[4]! });
          i++;
        } else if (items.length && /^\s{2,}\S/.test(lines[i]!)) {
          // Lazy continuation line of the previous item (or paragraph).
          items.at(-1)!.text += `\n${lines[i]!.trim()}`;
          i++;
        } else if (!lines[i]!.trim()) {
          // Blank lines inside a list (2026-10-30: 「1.」 with a sub-list and an indented paragraph, then 「2.」, came out
          // as three lists each numbered from 1): the list goes on when the next line is an item of it (or deeper), or
          // a paragraph indented under an item; anything else ends it, the blank lines after it.
          let j = i;
          while (j < lines.length && !lines[j]!.trim()) j++;
          const next = j < lines.length ? lines[j]! : "";
          const n = LIST_ITEM.exec(next);
          if (n ? n[1]!.length > items[0]!.indent || !!n[3] === items[0]!.ordered : /^\s{2,}\S/.test(next) && !/^\s*(?:```|~~~)/.test(next)) {
            i = j;
            if (!n) items.push({ indent: /^\s*/.exec(next)![0].length, ordered: false, num: 0, text: lines[i++]!.trim(), para: true });
          } else break;
        } else break;
      }
      i--;
      while (i > first && !lines[i]!.trim()) i--;
      blocks.push({ kind: "list", list: buildList(items), start: offsets[first]!, end: lineEnd(i) });
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const last = blocks.at(-1);
      if (last?.kind === "quote" && last.end === offsets[i]! - 1) {
        last.text += `\n${quote[1]}`;
        last.end = lineEnd(i);
      } else blocks.push({ kind: "quote", text: quote[1]!, start: offsets[i]!, end: lineEnd(i) });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    para.push(i);
  }
  flush();
  return blocks;
}

const INLINE = new RegExp([
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)/.source,
  MARKDOWN_LINK.source,
  /(https?:\/\/[^\s<>()（）【】，。；！？、]+[^\s<>()（）【】，。；！？、.,;:!?'"])/.source,
].join("|"), "g");

/**
 * Where an image of the Markdown loads from (2026-10-29: the viewer gives one, for pictures beside the file — a remote
 * task's fetched from its computer); null shows it as a link. Without a provider (a conversation) `![a](b)` stays a link.
 */
export const MarkdownImages = createContext<((src: string) => string | null) | null>(null);

// Word exports embed HTML tables. Parse in an inert template; never mount its nodes or copy arbitrary attributes.
function DocumentTable({ text }: { text: string }) {
  const template = document.createElement("template");
  template.innerHTML = text;
  const table = template.content.querySelector("table");
  if (!table?.rows.length) return <>{text}</>;
  function content(node: Node): ReactNode {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (!(node instanceof Element)) return null;
    switch (node.localName) {
      case "br": return <br />;
      case "img": return <InlineImage src={node.getAttribute("src") ?? ""} alt={node.getAttribute("alt") ?? ""} />;
      case "script": case "style": case "iframe": return null;
      default: return Array.from(node.childNodes, (child, i) => <Fragment key={i}>{content(child)}</Fragment>);
    }
  }
  return (
    <table className="md-table"><tbody>
      {Array.from(table.rows, (row, r) => (
        <tr key={r}>{Array.from(row.cells, (cell, c) => {
          const Cell = cell.localName === "th" ? "th" : "td";
          return <Cell key={c} colSpan={cell.colSpan} rowSpan={cell.rowSpan}>{content(cell)}</Cell>;
        })}</tr>
      ))}
    </tbody></table>
  );
}

function EmbeddedImage({src,alt,linkOnly=false}:{src:string;alt:string;linkOnly?:boolean}) {
  const [open,setOpen]=useState(false);
  const [broken,setBroken]=useState(false);
  const label=alt || "图片";
  if (!embeddedRaster(src) || broken) return <span className="side-note">{label}（图片无法显示）</span>;
  return <>
    <button className={linkOnly?"link-btn":"md-embedded-image"} type="button" aria-label={"查看大图 · "+label} aria-haspopup="dialog"
      onClick={e=>{e.stopPropagation();setOpen(true);}}>
      {linkOnly ? label : <img src={src} alt={label} loading="lazy" data-testid="md-image" onError={()=>setBroken(true)}/>}
    </button>
    {open && <Modal portal movable={false} label={"查看图片 · "+label} testId="md-image-preview" className="md-image-preview"
      backdropClassName="md-image-layer" onClose={()=>setOpen(false)}>
      <button type="button" aria-label="关闭图片" onClick={e=>{e.stopPropagation();setOpen(false);}}>
        <img src={src} alt={label} onError={()=>{setOpen(false);setBroken(true);}}/>
      </button>
    </Modal>}
  </>;
}

export function InlineImage({ alt, src }: { alt: string; src: string }) {
  const resolve = useContext(MarkdownImages);
  const FileLink = useContext(MarkdownFileLinks);
  const [broken, setBroken] = useState(false);
  if (/^data:/i.test(src)) return <EmbeddedImage key={src} src={src} alt={alt}/>;
  const url = resolve?.(src) ?? null;
  if (!resolve && FileLink) return <FileLink kind="image" target={src} fallback={<ExternalLink href={src}>{alt || src}</ExternalLink>}>{alt}</FileLink>;
  if (!url || broken)
    return (
      <>
        {"!"}
        <ExternalLink href={src}>{alt || src}</ExternalLink>
      </>
    );
  // data-src: the address as written, for the viewer's 看大图 (2026-11-06) to know which file it is.
  return <img className="md-img" src={url} alt={alt} title={alt || src} onError={() => setBroken(true)} data-src={src} data-testid="md-image" />;
}

/**
 * Turns paths in the conversation into file links. `fallback` is what shows when the target names no file.
 */
export interface MarkdownFileLinkProps {
  kind: "code" | "link" | "path" | "image";
  target: string;
  children: ReactNode;
  fallback: ReactNode;
}

export const MarkdownFileLinks = createContext<ComponentType<MarkdownFileLinkProps> | null>(null);

const PARENTHESIZED_DRIVE_PATH = /\((\/?[a-z]:[\\/][^()\r\n]+)\)/gi;

function PlainFilePath({ target }: { target: string }) {
  const FileLink = useContext(MarkdownFileLinks);
  return FileLink ? <FileLink kind="path" target={target} fallback={target}>{target}</FileLink> : <>{target}</>;
}

// Preserve parentheses around drive paths containing spaces. Verify each candidate in FileLinks before making it clickable.
const plainMention = /(?<![\w.\\/-])(?:[a-z]:[\\/][^\s"'<>|*?，。！？、；：（）()]+|(?:[\w.-]+[\\/])+[\w.-]+\.[a-z]\w*(?::\d+(?:-\d+)?)?|(?:[\w.-]+[\\/]){2,}|[a-f0-9]{7,64})(?![\w\\/-])/gi;
function plainParts(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const m of text.matchAll(plainMention)) {
    const target = m[0].replace(/[.,;:]+$/, "");
    if (/^[a-f0-9]+$/i.test(target) && (!/[a-f]/i.test(target) || !/\d/.test(target))) continue;
    parts.push(text.slice(end, m.index), <PlainFilePath key={m.index} target={target} />);
    end = m.index + target.length;
  }
  return end ? [...parts, text.slice(end)] : text;
}

export function renderPlainFilePaths(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(PARENTHESIZED_DRIVE_PATH)) {
    parts.push(<Fragment key={"prefix" + match.index}>{plainParts(text.slice(last, match.index))}</Fragment>, <Fragment key={match.index}>(<PlainFilePath target={match[1]!} />)</Fragment>);
    last = match.index + match[0].length;
  }
  return last ? [...parts, <Fragment key="tail">{plainParts(text.slice(last))}</Fragment>] : plainParts(text);
}

function InlineCode({ text }: { text: string }) {
  const FileLink = useContext(MarkdownFileLinks);
  const code = <code className="md-code">{text}</code>;
  return FileLink ? (
    <FileLink kind="code" target={text} fallback={code}>
      {code}
    </FileLink>
  ) : (
    code
  );
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = /^https?:\/\//i.test(href);
  const FileLink = useContext(MarkdownFileLinks);
  if (/^data:/i.test(href)) return <EmbeddedImage key={href} src={href} alt={typeof children==="string" ? children : ""} linkOnly/>;
  const link = (
    <a
      href={safe ? href : undefined}
      className={safe ? "md-link amo-ref" : "md-link"}
      data-ref-kind={safe ? "url" : undefined}
      data-ref-tag={safe ? "网页" : undefined}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        if (safe) void window.amo?.openExternal?.(href);
      }}
    >
      {safe && <IconGlobe />}
      {children}
    </a>
  );
  return FileLink && !safe ? (
    <FileLink kind="link" target={href} fallback={link}>
      {children}
    </FileLink>
  ) : (
    link
  );
}

export function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(renderPlainFilePaths(text.slice(last, m.index)));
    const token = m[0];
    if (m[1]) out.push(<InlineCode key={key++} text={token.slice(1, -1)} />);
    else if (m[2]) out.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>);
    else if (m[3]) out.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    else if (m[4]) {
      const src = m.groups!.angleTarget ?? m.groups!.linkTarget!;
      out.push(<InlineImage key={key++} alt={m.groups!.linkLabel!} src={src} />);
    } else if (m.groups?.linkLabel !== undefined) {
      out.push(
        <ExternalLink key={key++} href={m.groups.angleTarget ?? m.groups.linkTarget!}>
          {m.groups.linkLabel}
        </ExternalLink>,
      );
    } else {
      out.push(
        <ExternalLink key={key++} href={token}>
          {token}
        </ExternalLink>,
      );
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(renderPlainFilePaths(text.slice(last)));
  return out;
}

function ListView({ list, trailing }: { list: ListNode; trailing?: ReactNode }) {
  const Tag = list.ordered ? "ol" : "ul";
  const lastItem = list.items.length - 1;
  return (
    <Tag className="md-list" {...(list.start !== undefined ? { start: list.start } : {})}>
      {list.items.map((it, j) => {
        // The caret follows the last inline text of the last item: its own line, or the paragraph hanging under it.
        const tail = j === lastItem ? trailing : undefined;
        const after = it.after ?? [];
        const childTail = after.length ? undefined : tail;
        return (
          <li key={j}>
            <span className="md-li-text">{renderInline(it.text)}{!it.children && !after.length ? tail : null}</span>
            {it.children && <ListView list={it.children} trailing={childTail} />}
            {after.map((p, k) => (
              <span key={k} className="md-li-text md-li-after">
                {renderInline(p)}{k === after.length - 1 ? tail : null}
              </span>
            ))}
          </li>
        );
      })}
    </Tag>
  );
}

const CodeBlock = memo(function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  // Syntax colours (stage 12), from the highlight worker once the text rests (2026-10-20: on the window's thread, and
  // again on every streamed token); plain until then, or when too long.
  const lines = useWorkerHighlight(text, languageForFence(lang));
  return (
    <div className="md-codeblock">
      <div className="md-code-head">
        <span>{lang || "代码"}</span>
        <button
          type="button"
          className="md-copy"
          onClick={() => {
            void copyText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="md-pre" data-lang={lines ? (languageForFence(lang) ?? undefined) : undefined}>
        {lines
          ? text.replace(/\r\n?/g, "\n").split("\n").map((line, i, all) => (
              <Fragment key={i}>
                <CodeTokens tokens={lines[i]} text={line} />
                {i < all.length - 1 ? "\n" : null}
              </Fragment>
            ))
          : text}
      </pre>
    </div>
  );
});

/** Ranges in the source to mark as annotated (blocks overlapping any of them get `md-annotated`). */
export type Highlight = { start: number; end: number };

const NO_HIGHLIGHTS: readonly Highlight[] = [];
const sameHighlights = (a: readonly Highlight[], b: readonly Highlight[]) => a.length === b.length && a.every((h, i) => h.start === b[i]!.start && h.end === b[i]!.end);

/**
 * A reply as Markdown. Drawn again only when its source or its marked ranges change, and parsed once a source
 * (2026-10-20: every reply was parsed again on every key typed in the composer and every streamed token).
 */
export const Markdown = memo(
  function Markdown({ source, highlights = NO_HIGHLIGHTS, trailing, documentMode }: { source: string; highlights?: readonly Highlight[]; trailing?: ReactNode; documentMode?: boolean }) {
    const blocks = useMemo(() => parseBlocks(source, documentMode), [source, documentMode]);
    return <MarkdownBlocks blocks={blocks} highlights={highlights} trailing={trailing} />;
  },
  (a, b) => a.source === b.source && a.documentMode === b.documentMode && a.trailing === b.trailing && sameHighlights(a.highlights ?? NO_HIGHLIGHTS, b.highlights ?? NO_HIGHLIGHTS),
);

/**
 * `trailing` goes at the end of the last text (2026-11-28, the user: a reply still arriving showed its 「生成中」 dot on
 * a line of its own under the text, reading like a bullet with nothing after it). It is drawn inside the last block's
 * own inline flow, so it looks like a caret after the last character; a reply ending in a code block or a table has
 * nowhere inline to put it and leaves it out — the 「正在工作」 line under the conversation says it is still writing.
 */
function MarkdownBlocks({ blocks, highlights, trailing }: { blocks: readonly Block[]; highlights: readonly Highlight[]; trailing?: ReactNode }) {
  const lastBlock = blocks.length - 1;
  return (
    <div className="md">
      {blocks.map((b, index) => {
        const tail = index === lastBlock ? trailing : undefined;
        const marked = highlights.some((h) => h.start < b.end && h.end > b.start);
        const range = { "data-src-start": b.start, "data-src-end": b.end, ...(marked ? { "data-annotated": "" } : {}) };
        const key = `${b.start}-${b.kind}`;
        switch (b.kind) {
          case "code":
            return (
              <div key={key} {...range} className="md-block">
                <CodeBlock lang={b.lang} text={b.text} />
              </div>
            );
          case "heading":
            return (
              <div key={key} {...range} className={`md-block md-h md-h${Math.min(b.level, 3)}`}>
                {renderInline(b.text)}{tail}
              </div>
            );
          case "list":
            return (
              <div key={key} {...range} className="md-block">
                <ListView list={b.list} trailing={tail} />
              </div>
            );
          case "htmlTable":
            return <div key={key} {...range} className="md-block md-table-wrap"><DocumentTable text={b.text} /></div>;
          case "table":
            return (
              <div key={key} {...range} className="md-block md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {b.header.map((h, c) => (
                        <th key={c}>{renderInline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{renderInline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "quote":
            return (
              <blockquote key={key} {...range} className="md-block md-quote">
                {renderInline(b.text)}{tail}
              </blockquote>
            );
          default:
            return (
              <p key={key} {...range} className="md-block md-p">
                {renderInline(b.text)}{tail}
              </p>
            );
        }
      })}
    </div>
  );
}
