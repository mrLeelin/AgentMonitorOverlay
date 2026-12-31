import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Maximize2, X } from "lucide-react";
import { Modal } from "../../lib/Modal.js";
import { Markdown, parseBlocks, renderInline } from "../../lib/markdown.js";

export function OfficePurpose({source}:{source:string}) {
  const blocks=useMemo(()=>parseBlocks(source),[source]);
  const heading=blocks[0]?.kind==="heading"?blocks[0]:undefined;
  const first=blocks[heading?1:0];
  const intro=first?.kind==="paragraph"?first:undefined;
  const more=blocks.length>(heading?1:0)+(intro?1:0);
  const preview=useRef<HTMLDivElement>(null);
  const [clipped,setClipped]=useState(false);
  const [reading,read]=useState(false);
  // 单段职责也可能很长，按实际排版判断是否需要阅读全文。
  useLayoutEffect(()=>{
    const box=preview.current!;
    const measure=()=>setClipped(Array.from(box.children).some(el=>el.scrollHeight>el.clientHeight+1));
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(box);
    return ()=>observer.disconnect();
  },[source]);
  return <>
    <div className="ro-purpose" ref={preview}>
      <div>{heading?renderInline(heading.text):"职责说明"}</div>
      {intro?<p>{renderInline(intro.text)}</p>:!blocks.length&&<p>暂无职责说明</p>}
    </div>
    {(more||clipped)&&<button className="ro-read" onClick={()=>read(true)}><BookOpen/>阅读完整职责<Maximize2/></button>}
    {reading&&<Modal portal label="职责说明" className="ro-reader" backdropClassName="ro-reader-layer" onClose={()=>read(false)}>
      <header><strong>职责说明</strong><button aria-label="关闭职责说明" onClick={()=>read(false)}><X/></button></header>
      <article tabIndex={0}><Markdown source={source}/></article>
    </Modal>}
  </>;
}
