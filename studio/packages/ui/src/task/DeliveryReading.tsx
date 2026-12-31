import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { BookOpen, GitCompareArrows, List, Minus, Plus } from "lucide-react";
import type { TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import { compareDeliveryText, deliveryText } from "./deliveryComparison.js";
import { copyText } from "../host/client.js";
import { showToast } from "../lib/toast.js";

interface Heading { node: HTMLElement; label: string; sub: boolean }

export function DeliveryReading({ source, children }: { source: string; children: ReactNode }) {
  const article = useRef<HTMLDivElement>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState(0);
  const [size, setSize] = useState(15);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const content = article.current!;
    const scroller = content.closest<HTMLElement>(".plane-bot-review-body");
    if (!scroller) return;
    // 用渲染后的区块定位，匹配正文中的真实标题和段首加粗小标题，跳过围栏代码和折叠摘要。
    const nodes = [...content.querySelectorAll<HTMLElement>(".delivery-document .md > .md-h, .delivery-document .md > .md-p > strong:first-child")];
    const items: Heading[] = [];
    for (const node of nodes) {
      const label = node.innerText.trim();
      if (!label || (node.tagName === "STRONG" && (label.length > 38 || node.parentElement?.firstChild !== node))) continue;
      items.push({ node, label, sub: node.classList.contains("md-h3") });
    }
    if (items[0]?.node.matches(".md-h1:first-child")) items.shift();
    // 旧交付可能只存了一段摘要。用现成的分区补齐目录，正文没有标题时也能跳转、调字号。
    for (const node of content.querySelectorAll<HTMLElement>("[data-delivery-section], :scope > .dispatch-round")) {
      if (node.classList.contains("root-review-body") && items.length) continue;
      if (node.matches(".root-review-card:has(> h3:only-child)")) continue;
      items.push({ node, label: node.dataset.deliverySection ?? "派工要求", sub: false });
    }
    setHeadings(items);
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!items.length || !content.offsetHeight) return;
      const top = scroller.getBoundingClientRect().top + (scroller.clientWidth <= 780 ? 82 : 40);
      let index = 0;
      if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) index = items.length - 1;
      else for (let i = 1; i < items.length && items[i]!.node.getBoundingClientRect().top <= top; i++) index = i;
      setActive(index);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const resize = new ResizeObserver(schedule);
    resize.observe(content);
    resize.observe(scroller);
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => { resize.disconnect(); cancelAnimationFrame(frame); scroller.removeEventListener("scroll", schedule); };
  }, [source, children]);

  function jump({ node }: Heading, i: number) {
    const scroller = node.closest<HTMLElement>(".plane-bot-review-body");
    if (!scroller) return;
    setOpen(false);
    if (node instanceof HTMLDetailsElement) node.open = true;
    const inset = scroller.clientWidth <= 780 ? 70 : 18;
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) node.animate([
      { backgroundColor: "var(--tint-strong)" }, { backgroundColor: getComputedStyle(node).backgroundColor },
    ], { duration: 800 });
    setActive(i);
  }
  return <div className="delivery-reader" style={{ "--delivery-size": `${size}px` } as CSSProperties}>
    <aside className="delivery-outline" data-open={open}>
      <strong><BookOpen size={17} aria-hidden="true" />交付目录</strong>
      <button type="button" className="btn-ghost small delivery-outline-toggle" aria-expanded={open} onClick={() => setOpen(!open)}><List size={15}/> 目录</button>
      <nav aria-label="交付章节">{headings.map((entry, i) => <button type="button" key={i} title={entry.label}
        aria-current={i === active ? "location" : undefined} data-sub={entry.sub} onClick={() => jump(entry, i)}>
        <span>{String(i + 1).padStart(2, "0")}</span><span>{entry.label}</span></button>)}</nav>
      <div className="delivery-size"><span>正文字号</span><button type="button" aria-label="减小字号" disabled={size <= 12} onClick={() => setSize(size - 1)}><Minus size={14}/></button>
        <output>{size}</output><button type="button" aria-label="增大字号" disabled={size >= 22} onClick={() => setSize(size + 1)}><Plus size={14}/></button></div>
    </aside>
    <div ref={article} className="delivery-article">{children}</div>
  </div>;
}

export function CopyDelivery({ text }: { text: string }) {
  return <button className="link-btn" type="button" onClick={() => void copyText(text).then(() => showToast({ text: "已复制交付正文" }),
    () => showToast({ text: "复制失败，请选中正文后复制", error: true }))}>复制正文</button>;
}

export function DeliveryComparison({ results, shown, workflow, onOpen, busy }: {
  results: readonly TaskResult[]; shown: TaskResult; workflow: TaskWorkflow; onOpen(id: string): void; busy: boolean;
}) {
  const index = results.findIndex(r => r.id === shown.id);
  const [otherId, setOther] = useState(() => results[index - 1]?.id ?? results[index + 1]?.id);
  const [only, setOnly] = useState(false);
  const other = results.find(r => r.id === otherId && r.id !== shown.id) ?? results.find(r => r.id !== shown.id);
  const left = other ? deliveryText(other, workflow) : null;
  const right = deliveryText(shown, workflow);
  const rows = useMemo(() => left ? compareDeliveryText(left.source, right.source) : null, [left?.source, right.source]);
  if (!other || !left) return null;
  const changed = rows?.filter(row => row.changed);
  return <section data-review-pane="compare" className="delivery-compare" aria-label="版本对照">
    <div className="delivery-compare-tools">
      <GitCompareArrows size={17} aria-hidden="true" />
      <label>对照版本 <select className="field" value={other.id} onChange={e => setOther(e.target.value)}>
        {results.map((r, i) => r.id !== shown.id && <option key={r.id} value={r.id}>第 {i + 1} 版</option>)}
      </select></label>
      <button className="link-btn" type="button" disabled={busy} onClick={() => onOpen(other.id)}>单独查看</button>
      <label><input type="checkbox" checked={only && !!changed?.length} disabled={!changed?.length} onChange={e => setOnly(e.target.checked)} />仅看差异</label>
    </div>
    <div className="delivery-compare-row delivery-compare-labels">
      {[other, shown].map((r, i) => <div key={r.id}><strong>第 {results.indexOf(r) + 1} 版 · {i ? right.label : left.label}</strong>
        <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleString("zh-CN")}</time>{i === 1 && <span>当前查看</span>}</div>)}
    </div>
    {!rows && <p className="side-note">内容较长或差异过多，已并排展示两版原文。</p>}
    {changed?.length === 0 && <p className="side-note">这两版的正文内容相同。</p>}
    {(only && changed?.length ? changed : rows ?? [{ before: left.source, after: right.source, changed: false }]).map((row,i) =>
      <div key={i} className="delivery-compare-row" data-change={row.changed}>
        <div data-side="before">{row.before && <>{row.changed && <b aria-label="对照版">−</b>}{row.before}</>}</div>
        <div data-side="after">{row.after && <>{row.changed && <b aria-label="当前版">+</b>}{row.after}</>}</div>
      </div>)}
  </section>;
}
