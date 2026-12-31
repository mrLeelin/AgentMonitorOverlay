"use strict";

const fusion = (()=>{
  const key = "amo.design.responsibility.235.size.v1";
  const edges = ["n","ne","e","se","s","sw","w","nw"];
  const clamp = (value,low,high) => Math.round(Math.max(low,Math.min(high,value)));
  let saved={}, box, active, full=false, hideMap=false, tab="preview";
  // 只保存窗口尺寸和分栏比例，不保存示例工作、草稿或会话。
  try {
    const previous=JSON.parse(localStorage.getItem(key));
    for(const k of ["w","h","dx","dy","map","ratio"]) if(Number.isFinite(previous?.[k])) saved[k]=previous[k];
  } catch {}
  function save() {
    try { localStorage.setItem(key,JSON.stringify(saved)); } catch {}
  }
  function bounds() {
    const stage=$("#stage");
    const W=stage.clientWidth, H=stage.clientHeight, inset=W<600?5:9;
    const maxW=W-2*inset, maxH=H-2*inset, minW=Math.min(430,maxW), minH=Math.min(395,maxH);
    const w=full?maxW:clamp(saved.w??1080,minW,maxW), h=full?maxH:clamp(saved.h??Math.min(752,maxH-(maxH>720?24:0)),minH,maxH);
    const x=full?inset:clamp((W-w)/2+(saved.dx??0),inset,W-inset-w);
    const y=full?inset:clamp((H-h)/2+(saved.dy??0),inset,H-inset-h);
    const compact=w<735;
    const minMap=104, maxMap=Math.max(minMap,h-(compact?288:253));
    const map=clamp(saved.map??Math.min(compact?154:194,h*.247),minMap,maxMap);
    const minSide=294, maxSide=Math.max(minSide,w-368);
    const side=clamp(w*(saved.ratio??.375),minSide,maxSide);
    return {w,h,x,y,W,H,inset,minW,minH,maxW,maxH,compact,minMap,maxMap,map,minSide,maxSide,side};
  }
  function fit() {
    if(!panel.classList.contains("v6")) return;
    box=bounds();
    const {x,y,w,h,side,map,compact}=box;
    for(const [k,value] of Object.entries({x,y,w,h,side,map})) panel.style.setProperty("--fusion-"+k,value+"px");
    panel.dataset.compact=compact;
    panel.dataset.map=hideMap?"off":"on";
    panel.dataset.tab=tab;
    panel.dataset.full=full;
    const mapBtn=panel.querySelector('[data-act="layout-map"]');
    const fullBtn=panel.querySelector('[data-act="layout-full"]');
    mapBtn.setAttribute("aria-expanded",String(!hideMap));
    mapBtn.title=mapBtn.ariaLabel=hideMap?"展开关系图":"收起关系图";
    fullBtn.title=fullBtn.ariaLabel=full?"还原窗口":"最大化";
    for(const which of ["preview","events"]) panel.querySelector(`[data-act="layout-${which}"]`).setAttribute("aria-pressed",String(tab===which));
    for(const prop of ["map","side"]) {
      const bar=panel.querySelector(`[data-resize="${prop}"]`);
      const field=prop==="map"?"Map":"Side";
      bar.setAttribute("aria-valuemin",box["min"+field]);
      bar.setAttribute("aria-valuemax",box["max"+field]);
      bar.setAttribute("aria-valuenow",box[prop]);
      bar.setAttribute("aria-valuetext",box[prop]+" 像素");
    }
  }
  function split(which, title) {
    return `<div role="separator" aria-orientation="${which==="map"?"horizontal":"vertical"}" aria-label="${title}" tabindex="0" data-resize="${which}" class="separator" title="拖动或按方向键调整${title}，双击恢复默认"></div>`;
  }
  function eventLine(time, symbol, label, body, cls="") {
    return `<div class="moment ${cls}"><div class="pin">${icon(symbol,15)}</div><div class="moment-text"><div class="line"><b>${label}</b><time>${time}</time></div>${body}</div></div>`;
  }
  function record(t) {
    return `<aside class="journey" aria-label="流转时间线">
      <div class="journey-top"><h3>${icon("Waypoints",17)}流转时间线</h3>${button("history",icon("History",15)+"审批与答复","subtle",'aria-label="审批与答复记录"')}</div>
      <div class="moments">
        ${eventLine(t.start,"ClipboardList","收到交办",`<p>${t.requirement}</p>`)}
        ${eventLine(t.begin,"Play","开始执行",`<div class="line who">${bot(23)}<i></i><small>独立执行卡</small></div>${model()}`)}
        ${t.id==="files"?eventLine(t.time,"Check",t.done?"已交付":"已交付旧版",`<p>${t.report}</p>`,"complete"):
          eventLine(t.time,"Clock3","工作进行中",`<p>${t.report}</p>`,"underway")}
        ${t.updates.map((s,i)=>eventLine("刚刚","MessageSquareText",i===0&&hasPast(t)?"重开并追加要求":"已追加要求",`<p>${html(s)}</p>`,"underway")).join("")}
      </div>
      <div class="journey-foot"><div class="entry-info"><small>交办入口</small>${bot(20)}</div><div class="entry-info"><small>退回去向</small><span>${route}</span></div>${follow(t,"quiet")}</div>
    </aside>`;
  }
  function layout(t) {
    const toolbar=`<span class="faint">2 项工作</span><i></i>
      ${button("layout-map",icon("Network",16)+'<span class="shut">收起关系图</span><span class="unfold">展开关系图</span>',"map-toggle",'aria-expanded="true"')}
      ${ib("layout-config","SlidersHorizontal","调整布局")}
      ${button("layout-full",icon("Maximize2")+icon("Minimize2"),"ib",'aria-label="最大化" title="最大化"')}`;
    return `${heading(toolbar)}
      <div class="diagram">${graph(t)}</div>
      ${split("map","关系图高度")}
      <nav class="short-nav" aria-label="选择工作">${tasks.map(j=>group(j,"quick-pick",j.title)).join("")}</nav>
      <nav class="fusion-tabs" aria-label="工作详情">${button("layout-preview",icon("BookOpen")+"交付速览")}${button("layout-events",icon("Waypoints")+"流转时间线")}</nav>
      <div class="bottom-split">
        <article class="page" aria-label="交付速览">${previewContent(t,t.done?`<div class="scope-note">${icon("Eye",16)}仅读取文件，未修改项目内容。</div>`:"")}</article>
        ${split("side","时间线宽度")}
        ${record(t)}
      </div>
      ${edges.map(edge=>`<div class="border-grip" data-resize="${edge}" title="拖动调整窗口大小，双击恢复默认" ${edge==="se"?'role="button" aria-label="调整窗口大小" tabindex="0"':""}></div>`).join("")}`;
  }
  function geometry(b,x,y,w,h) {
    Object.assign(saved,{w,h,dx:x-(b.W-w)/2,dy:y-(b.H-h)/2});
  }
  // 外框的对边保持不动。时间线按比例保存，屏幕收窄时只限制当前显示值。
  function resize(operation,b,dx,dy) {
    const {W,H,w,h,x,y,inset,minW,minH}=b;
    if(operation==="map") saved.map=clamp(b.map+dy,b.minMap,b.maxMap);
    else if(operation==="side") saved.ratio=clamp(b.side-dx,b.minSide,b.maxSide)/w;
    else if(operation==="move") geometry(b,clamp(x+dx,inset,W-inset-w),clamp(y+dy,inset,H-inset-h),w,h);
    else {
      const x1=operation.includes("w")?clamp(x+dx,inset,x+w-minW):x;
      const x2=operation.includes("e")?clamp(x+w+dx,x+minW,W-inset):x+w;
      const y1=operation.includes("n")?clamp(y+dy,inset,y+h-minH):y;
      const y2=operation.includes("s")?clamp(y+h+dy,y+minH,H-inset):y+h;
      geometry(b,x1,y1,x2-x1,y2-y1);
    }
    fit();
  }

  function dragStart(e) {
    if(!panel.classList.contains("v6") || active || e.button!==0 || !e.isPrimary) return;
    const grip=e.target.closest("[data-resize]");
    const header=e.target.closest(".bar");
    if(!grip && (!header || e.target.closest("button"))) return;
    if(full && !grip?.classList.contains("separator")) return;
    const target=grip??header;
    e.preventDefault();
    target.setPointerCapture(e.pointerId);
    active={id:e.pointerId,x:e.clientX,y:e.clientY,operation:grip?.dataset.resize??"move",start:box};
    panel.dataset.drag=active.operation;
    target.dataset.active="true";
  }
  function dragMove(e) {
    if(active?.id!==e.pointerId) return;
    resize(active.operation,active.start,e.clientX-active.x,e.clientY-active.y);
  }
  function endDrag(e) {
    if(!active || e?.pointerId!=null && e.pointerId!==active.id) return;
    active=null;
    delete panel.dataset.drag;
    panel.querySelector("[data-active]")?.removeAttribute("data-active");
    save();
  }
  function reset(part) {
    if(part==="map") delete saved.map;
    else if(part==="side") delete saved.ratio;
    else {saved={};hideMap=false;full=false;}
    fit();save();
  }
  function resizeKey(e) {
    const op=e.target.dataset.resize;
    if(!op) return;
    if(e.key==="Enter" || e.key===" ") { e.preventDefault();reset(op);return; }
    const d=e.shiftKey?44:12;
    const delta={ArrowLeft:[-d,0],ArrowRight:[d,0],ArrowUp:[0,-d],ArrowDown:[0,d]}[e.key];
    if(!delta) return;
    e.preventDefault();resize(op,box,...delta);save();
  }
  const settings = [["w","窗口宽度","W"],["h","窗口高度","H"],["map","关系图高度","Map"],["side","时间线宽度","Side"]];
  function updateRanges() {
    for(const [name,label,suffix] of settings) {
      const r=overlay.querySelector(`[name="${name}"]`);
      r.min=box["min"+suffix];r.max=box["max"+suffix];r.value=box[name];
      r.disabled=r.max===r.min || name==="side" && box.compact || name==="map" && hideMap;
      r.nextElementSibling.textContent = name==="side" && box.compact?"页签模式":name==="map" && hideMap?"已收起":r.value+" px";
    }
  }
  function configure() {
    openDialog("configure","调整布局",`
      <p>拖动弹窗边缘或四角改变大小，拖动标题栏移动窗口。双击分隔线可恢复默认比例。</p>
      ${settings.map(([name,label])=>`<label><span>${label}</span><input type="range" name="${name}" aria-label="${label}"><output></output></label>`).join("")}
      <div class="line">${button("layout-reset",icon("RotateCcw")+"恢复默认布局","outline")}<span class="spacer"></span>${button("back","完成","primary")}</div>`);
    updateRanges();
  }
  function changeRange(e) {
    if(e.target.type!=="range")return;
    const {name,valueAsNumber:n}=e.target;
    if(name==="w"||name==="h") {
      full=false;saved[name]=n;
      if(name==="w") saved.dx=0; else saved.dy=0;
    } else if(name==="map") saved.map=n;
    else saved.ratio=n/box.w;
    fit();save();updateRanges();
  }
  function action(act) {
    switch(act){
      case "layout-map": hideMap=!hideMap; break;
      case "layout-full": full=!full;break;
      case "layout-preview":tab="preview";break;
      case "layout-events":tab="events";break;
      case "layout-config":return configure();
      case "layout-reset": reset();return updateRanges();
    }
    fit();
  }
  function init() {
    panel.addEventListener("pointerdown",dragStart);
    panel.addEventListener("pointermove",dragMove);
    panel.addEventListener("lostpointercapture",endDrag);
    panel.addEventListener("pointercancel",endDrag);
    panel.addEventListener("keydown",resizeKey);
    panel.addEventListener("dblclick",e=>{
      if(!panel.classList.contains("v6") || e.target.closest("button")) return;
      if(e.target.dataset.resize) reset(e.target.dataset.resize);
      else if(e.target.closest(".bar")) action("layout-full");
    });
    overlay.addEventListener("input",changeRange);
    new ResizeObserver(()=>{
      fit();
      if(overlay.open && overlay.classList.contains("configure")) updateRanges();
    }).observe($("#stage"));
  }
  return {layout,fit,action,init};
})();
