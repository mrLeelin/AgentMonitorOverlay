import { useContext, useEffect, useRef, useState } from "react";
import { AttachLink } from "../attach/MessageAttachments.js";
import { call } from "../host/client.js";
import { desktopAccess } from "../modules/desktopAccess.js";
import { useSettings } from "../settings/useSettings.js";

// Offer a jump rather than moving a live transcript under the reader.
export function ReadingRelay({session,reveal}:{session:string;reveal:string}){
  const link=useContext(AttachLink),anchor=useRef<HTMLSpanElement>(null);
  const enabled=desktopAccess(useSettings(link ?? {url:"", token:""})).remote;
  const [item,show]=useState("");
  useEffect(()=>{
    show("");
    if(!enabled||!link||!anchor.current)return;
    const container=anchor.current.parentElement;
    let el=container;
    while(el&&!["scroll","auto"].includes(getComputedStyle(el).overflowY))el=el.parentElement;
    if(!container||!el)return;
    const scroll=el;
    let active=true,timer:number|undefined;
    const update=(id?:string)=>call(link,"POST /api/devices/reading",{},{session,item:id});
    function remember(){
      clearTimeout(timer);
      timer=window.setTimeout(()=>{
        if(!active||document.hidden)return;
        const box=scroll.getBoundingClientRect();
        const row=[...container!.querySelectorAll<HTMLElement>(".msg-agent[data-item-id],.msg-user[data-item-id]")].find(n=>{
          const r=n.getBoundingClientRect();return r.height&&r.bottom>box.top&&r.top<box.bottom;
        });
        if(row?.dataset.itemId)void update(row.dataset.itemId).catch(()=>{});
      },800);
    }
    void update().then(r=>{
      if(!active||!r.enabled)return;
      if(r.spot?.origin==="phone")show(r.spot.item);
      scroll.addEventListener("scroll",remember);
    }).catch(()=>{});
    return ()=>{active=false;clearTimeout(timer);scroll.removeEventListener("scroll",remember);};
  },[link,session,enabled]);
  function jump(){
    show("");window.dispatchEvent(new CustomEvent(reveal,{detail:item}));
    let attempts=0;
    const seek=()=>{
      const row=anchor.current?.parentElement?.querySelector<HTMLElement>('[data-item-id="'+CSS.escape(item)+'"]');
      if(row)row.scrollIntoView({block:"center"});
      else if(anchor.current&&++attempts<30)window.setTimeout(seek,100);
    };
    requestAnimationFrame(seek);
  }
  return <span ref={anchor} style={{display:"contents"}}>{item&&<button type="button" className="turn-earlier" onClick={jump}>接着看手机上的消息</button>}</span>;
}
