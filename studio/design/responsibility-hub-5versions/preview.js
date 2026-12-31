"use strict";

// 原型只保留当前窗口的演示状态，不调用 Host。
const $ = sel => document.querySelector(sel);
const root = document.documentElement;
const panel = $("#panel"), overlay = $("#overlay"), controls = $("#controls");
const views = [
  ["分工树", "ListTree", "左侧切换工作，右侧查看要求和交付。"],
  ["关系图", "Network", "一眼看清谁在负责哪些工作。"],
  ["交付速览", "BookOpen", "对照原始要求，直接阅读交付内容。"],
  ["工作清单", "Rows3", "按状态筛选，展开一行就能补充要求。"],
  ["时间线", "Waypoints", "回看交办、执行、交付和重开记录。"],
  ["合并版", "Layers3", "关系图、交付速览和时间线，可拖动调大小。"]
];
const makeTasks = () => ([
  { id: "cards", title: "卡牌系统功能清单", start: "10:18", begin: "10:19", time: "10:26",
    requirement: "在 SuperCards 项目里，整理一份卡牌系统的功能清单，仅读取文件。",
    report: "正在梳理卡牌获取、组牌和对战中的功能入口。", updates: [], done: false },
  { id: "files", title: "项目目录结构说明", start: "09:32", begin: "09:34", time: "09:48",
    requirement: "在 SuperCards 项目里，整理一份项目目录结构说明，仅读取文件。",
    report: "已整理项目目录树、各目录用途和代码入口。", updates: [], done: true }
]);
let tasks = makeTasks(), current = tasks[1];
let view = Number(location.hash.slice(1)) || 6;
if (!views[view - 1]) view = 6;
let folded = false, filter = "all", expanded = true, drafts = {}, previousFocus, timer;
const html = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const icon = (name, size = 16) => `<svg aria-hidden="true" width="${size}" height="${size}" class="icon"><use href="#i-${name}"></use></svg>`;
const button = (act, content, cls = "", attrs = "") => `<button type="button" data-act="${act}" class="${cls}" ${attrs}>${content}</button>`;
const ib = (act, name, label, attrs = "") => button(act, icon(name,18), "ib", `aria-label="${label}" title="${label}" ${attrs}`);
const avatar = $("#avatar").innerHTML;
const bot = (size = 24) => `<span class="bot" style="--size:${size}px">${avatar}<b>公司Codex</b></span>`;
const model = () => `<span class="model"><span>${$("#mark").innerHTML}Dxx_Codex</span><strong>gpt-6.3-astra</strong><span>思考 高</span><span title="快速模式使用默认设置">${icon("Zap",13)}默认</span></span>`;
const chosen = t => `aria-pressed="${current === t}"`;
const title = t => `整理${t.title}`;
const state = (t, cls = "") => `<span class="state ${t.done ? "done" : "busy"} ${cls}">${icon(t.done ? "CircleCheck" : "Clock3",15)}${t.done ? "已交付" : "进行中"}</span>`;
const type = `<span class="meta">${icon("ListChecks")}独立执行卡</span>`;
const read = `<span class="meta">${icon("Eye")}仅读取文件</span>`;
const meta = `<div class="meta-line">${type}<i></i>${read}</div>`;
const route = "回到原执行卡，由当前执行人继续处理";
const chat = (cls="outline") => button("chat", icon("MessageSquareText") + "打开任务会话" + icon("ArrowUpRight",14),cls);
const historyButton = (cls="subtle") => button("history", icon("History") + "审批与答复记录",cls);
const followLabel = t => t.done ? "重开并追加要求" : "追加要求";
const follow = (t, cls="outline") => button("follow", icon(t.done ? "RotateCcw" : "Plus") + followLabel(t), cls);
const hasPast = t => !t.done && t.id === "files";
const delivery = (t,cls="primary") => button("delivery", (t.done ? "查看交付" : "查看历史交付") + icon("ArrowUpRight"), cls);
const updates = t => t.updates.length ? `<div class="updates"><b>最新追加要求</b><p>${html(t.updates.at(-1))}</p></div>` : "";
const progress = t => t.updates.length ? "已在原执行卡继续处理追加要求。" : t.report;
const heading = (extra = `<span class="faint">2 项工作</span>`) => `<header class="bar">
  <div class="heading">${icon("GitFork",20)}<h1>责任链</h1><i></i><span class="project">${icon("Folder",16)}SuperCards</span></div>
  <div class="spacer"></div>${extra}<span class="closer">${ib("close","X","关闭责任链")}</span>
</header>`;
const info = () => `<dl class="info"><dt>交办入口</dt><dd>${bot(21)}</dd><dt>退回去向</dt><dd>${route}</dd></dl>`;
const receipt = () => button("history",`${icon("History",17)}审批与答复记录<span class="spacer"></span><span class="faint">暂无记录</span>${icon("ChevronRight")}`, "receipt");
const group = (t, label, content) => button("pick-"+t.id, content,"job "+label,chosen(t));
const taskIcon = t => icon(t.id === "files" ? "FolderTree" : "ListChecks",20);
const person = () => `<div class="person">${bot()}${model()}</div>`;

// 交付文件夹和目录页使用同一个插图，颜色随预览主题变化。
function folderArt() {
  return `<svg viewBox="0 0 96 80" class="folder-art" aria-hidden="true">
    <path d="m12 60 49-17 28 15-48 18Z" fill="currentColor" opacity=".1"/>
    <g stroke-linejoin="round" stroke-linecap="round" stroke-width="1.6">
      <path d="M11 18q0-5 5-4l18 3 7 8 30 6q5 1 5 6v25q0 6-6 5l-53-9q-6-1-6-6Z" fill="var(--art-dark)" stroke="currentColor"/>
      <g transform="rotate(10 54 35)">
        <path d="M28 16h40v42H28Z" fill="var(--art-mid)" stroke="currentColor"/>
        <path d="M34 9h30l10 10v40H34Z" fill="var(--paper)" stroke="var(--art-mid)"/>
        <path d="M64 10v10h9m-32 2h15m-15 6h25m-25 6h18" fill="none" stroke="var(--art-dark)" stroke-width="2"/>
      </g>
      <path d="M13 55 22 33q1-3 5-2l54 10q5 1 3 6L74 66q-1 2-5 1l-52-9q-3 0-4-3Z" stroke="currentColor" fill="var(--art-mid)"/>
      <path d="m24 40 14 2.6" stroke="var(--paper)" stroke-width="2.5"/>
      <circle cx="74" cy="59" r="12" fill="var(--art-dark)" stroke="currentColor"/>
      <path d="m69 59 3.5 3.5 6.5-7" fill="none" stroke="var(--paper)" stroke-width="2.3"/>
    </g></svg>`;
}
function resultCard(t) {
  return `<section class="result ${t.done ? "" : "working"}">
    ${t.done ? folderArt() : `<span class="progress-icon">${icon("Clock3",26)}</span>`}
    <div class="result-text"><h3>${t.done ? "项目目录结构说明" : "最新进展"}</h3><p>${t.done ? "目录树、目录用途与代码入口" : progress(t)}</p></div>
    ${t.done ? delivery(t) : hasPast(t) ? delivery(t,"outline") : chat("primary")}
  </section>`;
}
function treeView(t) {
  return `${heading()}<div class="split">
    <nav class="tree" aria-label="负责与分工">
      <div class="line"><h3>负责与分工</h3><span class="spacer"></span>${ib("fold",folded?"ChevronsUpDown":"ChevronsDownUp",folded?"全部展开":"全部收起",`aria-expanded="${!folded}"`)}</div>
      ${button("fold-bot",icon(folded?"ChevronRight":"ChevronDown")+bot(30)+`<span class="spacer"></span><span class="count">2</span>`,"tree-root",`aria-expanded="${!folded}"`)}
      ${folded ? "" : `<div class="twigs">${tasks.map(j=>group(j,"twig",`<span>${j.title}</span><span class="tree-status">${state(j)}<i></i>独立执行卡</span>`)).join("")}</div>`}
    </nav>
    <article class="detail">
      <div class="line">${meta}<span class="spacer"></span>${state(t,"tag")}</div>
      <h2>${title(t)}</h2>${person()}
      <div class="requirement"><h3>交办要求</h3><p>${t.requirement}</p></div>
      ${updates(t)}${resultCard(t)}${info()}${receipt()}
      <div class="footer">${t.done || hasPast(t) ? chat() : ""}<span class="spacer"></span>${follow(t,"quiet")}</div>
    </article>
  </div>`;
}
function graph(t) {
  return `<div class="map">
    <div class="map-owner">${bot(32)}<i></i>负责人</div>
    <div class="branches">
      <svg class="wires" width="100%" height="48" aria-hidden="true" viewBox="0 0 800 48" preserveAspectRatio="none">
        <path d="M400 0V13Q400 23 390 23H210Q200 23 200 33V48" class="${t===tasks[0]?"active":""}"/>
        <path d="M400 0V13Q400 23 410 23H590Q600 23 600 33V48" class="${t===tasks[1]?"active":""}"/>
      </svg>
      ${tasks.map(j=>`<div class="node">${group(j,"node-body",`<span class="node-icon">${taskIcon(j)}</span><span class="node-name"><b>${j.title}</b><small>独立执行卡</small></span>${state(j)}`)}</div>`).join("")}
    </div>
  </div>`;
}
function graphView(t) {
  return `${heading()}${graph(t)}<article class="inspector">
    <div class="line"><h2>${title(t)}</h2><span class="spacer"></span>${t.done || hasPast(t) ? delivery(t) : chat("primary")}</div>
    ${person()}
    <div class="graph-spec">
      <div><h3>交办要求</h3><p>${t.requirement}</p>${updates(t)}</div>
      ${info()}
    </div>
    <div class="footer">${historyButton()}<span class="spacer"></span>${t.done || hasPast(t)?chat():""}${follow(t)}</div>
  </article>`;
}
const folders = [
  ["src/", "项目源码", "从 main.ts 进入，查看初始化和场景切换。"],
  ["assets/", "静态资源", "按用途存放图片、字体和音频。"],
  ["docs/", "项目文档", "收录玩法说明和开发约定。"],
  ["tests/", "测试用例", "查找核心逻辑和交互流程的测试。"]
];
function outline(full = false) {
  return `<div class="outline-doc">
    <div class="folder-root">${icon("FolderOpen",18)}<b>SuperCards</b></div>
    ${folders.map(([path,label,desc])=>`<div class="directory">${icon("Folder",17)}<code>${path}</code><div><strong>${label}</strong>${full?`<p>${desc}</p>`:""}</div></div>`).join("")}
  </div>`;
}
function previewContent(t, note = "") {
  return t.done ? `<div class="doc-name">${folderArt()}<div><div class="meta-line">${state(t)}<i></i>今天 ${t.time}</div><h2>${t.title}</h2></div></div>
    <p class="summary">从 <code>src/main.ts</code> 开始阅读，可以跟踪应用初始化和场景切换。项目的主要目录如下。</p>
    ${outline()}${note}<div class="doc-foot">${delivery(t)}${chat("subtle")}</div>` :
    `<div class="doc-name"><div>${state(t)}<h2>${t.title}</h2></div></div><h3>最新进展</h3><p class="summary">${progress(t)}</p>${updates(t)}
    <div class="pending">${icon("Inbox",32)}<h3>等待新交付</h3>${hasPast(t)?delivery(t,"outline"):"交付后可在这里预览内容。"}</div><div class="doc-foot">${chat("primary")}</div>`;
}
function documentView(t) {
  const pager = `<div class="pager">${ib("prev","ChevronLeft","上一项工作")}<span>${tasks.indexOf(t)+1} / 2</span>${ib("next","ChevronRight","下一项工作")}</div>`;
  return `${heading(pager)}<div class="reader">
    <article class="page">${previewContent(t)}</article>
    <aside class="metadata"><h3>${icon("ClipboardList",17)}交办信息</h3><div>${type}<p>${t.requirement}</p></div>
    <div class="assignee"><small>负责人</small>${bot(26)}${model()}</div>
    <div class="origin"><small>交办入口</small>${bot(20)}</div>
    <div><small>退回去向</small><p>${route}</p></div>
    <div class="aside-bottom">${historyButton()}${follow(t)}</div></aside>
  </div>`;
}

function composer(t, popup = false) {
  const draft = drafts[t.id] ?? "";
  const text = t.done ? "重开后由当前执行人继续处理，原交付保留在历史记录中。" : "要求将发给原执行卡的当前负责人。";
  return `<form class="composer">
    <label for="draft">${popup ? "补充内容" : t.done?"重新开工并追加要求":"追加要求"}</label>
    <p class="hint" id="hint">${text}</p>
    <div class="write"><textarea id="draft" maxlength="6000" rows="2" placeholder="填写需要继续处理的内容" aria-describedby="hint">${html(draft)}</textarea>
      <div class="line"><small class="counter">${draft.length} / 6000</small><span class="spacer"></span>
      <button class="primary send" type="submit" ${draft.trim()?"":"disabled"}>${icon("Send",15)}${t.done?"确认重开并发送":"发给负责人"}</button></div>
    </div>
  </form>`;
}
const filters = [["all","全部"],["busy","进行中"],["done","已交付"]];
const visible = () => tasks.filter(j => filter === "all" || j.done === (filter === "done"));
function listView(t) {
  return `${heading()}<div class="ledger">
    <div class="filters" role="group" aria-label="筛选工作">${filters.map(([key,label]) => {
      const n = tasks.filter(j=>key==="all" || j.done === (key==="done")).length;
      return button("filter-"+key,`${label}<span>${n}</span>`,"filter",`aria-pressed="${key===filter}"`);
    }).join("")}</div>
    <div class="grid-row columns"><span>工作内容</span><span>负责人</span><span>状态</span><span>最近更新</span><span></span></div>
    ${visible().map(j=>{
      const open = t===j && expanded;
      return `<section class="record">${button("expand-"+j.id,`<span class="job-name">${taskIcon(j)}<b>${j.title}</b></span>${bot(23)}${state(j)}<time>${j.updates.length ? "刚刚" : "今天 "+j.time}</time>${icon(open?"ChevronDown":"ChevronRight")}`,"grid-row entry",`aria-expanded="${open}"`)}
      ${open ? `<div class="record-detail">
        <div class="spec"><div class="meta-line">${type}</div><p>${t.requirement}</p>${model()}${info()}${updates(t)}
        <div class="line actions">${t.done || hasPast(t)?delivery(t,"outline"):""}${chat("outline")}${ib("history","History","审批与答复记录")}</div></div>
        ${composer(t)}
      </div>` : ""}</section>`;
    }).join("") || `<div class="empty">${icon("Inbox",30)}<p>暂无${filters.find(a=>a[0]===filter)[1]}的工作</p>${button("filter-all","查看全部工作","outline")}</div>`}
  </div>`;
}
function event(time, symbol, label, content, extra="") {
  return `<div class="event ${extra}"><time>${time}</time><span class="event-icon">${icon(symbol,17)}</span><div class="event-body"><h3>${label}</h3>${content}</div></div>`;
}
function timeline(t) {
  return `${heading()}<nav class="tracks" aria-label="工作时间线">${tasks.map(j=>group(j,"track",`<b>${j.title}</b>${state(j)}`)).join("")}</nav>
    <div class="feed">
      ${event(t.start,"ClipboardList","收到交办",`<p>${t.requirement}</p><div class="line origin-line"><small>交办入口</small>${bot(21)}</div>`)}
      ${event(t.begin,"Play","开始执行",`${person()}<p>独立执行卡，退回后由当前执行人继续处理。</p>`)}
      ${t.id==="files" ? event(t.time,"Check", t.done?"已交付":"已交付旧版",`<div class="feed-result">${icon("FileCheck2",22)}<b>${t.title}</b><span class="spacer"></span>${delivery(t,"quiet")}</div>`, t.done?"latest":"") :
        event(t.time,"Clock3","工作进行中",`<p>${t.report}</p>`,"running")}
      ${t.updates.map((s,i)=>event("刚刚","MessageSquareText",i===0&&hasPast(t)?"重开并追加要求":"已追加要求",`<p>${html(s)}</p>`,"running")).join("")}
    </div>
    <div class="footer">${historyButton()}<span class="spacer"></span>${chat()}${follow(t,"primary")}</div>`;
}
const screens = [treeView,graphView,documentView,listView,timeline,fusion.layout];
const versionLabel = i => i === 5 ? "合并版" : "0"+(i+1)+"　"+views[i][0];
function renderControls() {
  controls.innerHTML = `<span class="preview-mark">${icon("PanelsTopLeft",19)}<b>设计预览</b></span>
    <nav aria-label="选择设计版本">${views.map(([name,symbol,desc],i)=>button("view-"+(i+1),`${i===5?icon(symbol):`<span class="num">0${i+1}</span>`}${name}`, "mode", `aria-pressed="${view===i+1}" title="${desc} 快捷键 ${i+1}"`)).join("")}</nav>
    <div class="tools">${ib("overview","LayoutGrid","设计总览")}${ib("reset","RotateCcw","还原示例")}${root.dataset.theme==="dark"?ib("theme","Sun","切换到浅色"):ib("theme","Moon","切换到深色")}</div>`;
}
function draw(focus) {
  root.dataset.view = view;
  renderControls();
  panel.className = "v"+view;
  panel.innerHTML = screens[view-1](current);
  if(view===6) fusion.fit();
  panel.scrollTop = 0;
  if(focus) Array.from(document.querySelectorAll(`[data-act="${focus}"]`)).find(el=>el.getClientRects().length)?.focus();
}
function setView(n) {
  view = n;
  filter = "all"; expanded = true; folded = false;
  history.replaceState(null,"","#"+n);
  draw("view-"+n);
}
function notify(message) {
  clearTimeout(timer);
  $("#notice").textContent = message;
  timer = setTimeout(()=>$("#notice").textContent="",2600);
}
function dismiss() {
  overlay.close();
  overlay.replaceChildren();
  if(previousFocus?.isConnected) previousFocus.focus();
}
overlay.addEventListener("cancel",e=>{ e.preventDefault(); dismiss(); });
function openDialog(kind, name, body) {
  if(!overlay.open) previousFocus = document.activeElement;
  overlay.className = kind;
  overlay.innerHTML = `<header class="bar"><h2 id="dialog-title">${name}</h2><div class="spacer"></div>${ib("back","X","关闭")}</header><div class="dialog-body">${body}</div>`;
  if(!overlay.open) overlay.showModal();
  overlay.scrollTop = 0;
  (overlay.querySelector(".dialog-body>.composer textarea") ?? overlay.querySelector("button")).focus({preventScroll:true});
}
function show(kind) {
  const t=current;
  if(kind==="overview") {
    openDialog(kind,"设计总览",`<p class="overview-help">按 1–5 查看原方案，按 6 回到合并版。所有操作只影响本页的演示数据。</p>
      <div class="overview-list">${views.map(([name,symbol,desc],i)=>`<div class="choice" data-view="${i+1}">
        <div class="mini" aria-hidden="true" inert><div class="canvas"><div class="sample v${i+1}">${screens[i](t)}</div></div></div>
        ${button("view-"+(i+1),`${icon(symbol,22)}<span><b>${versionLabel(i)}</b><small>${desc}</small></span><span class="spacer"></span>${icon(view===i+1?"Check":"ChevronRight")}`,"option",`aria-pressed="${view===i+1}"`)}
      </div>`).join("")}</div>`);
    overlay.querySelectorAll(".sample [id],.sample [for],.sample [aria-describedby]").forEach(el=>{
      el.removeAttribute("id"); el.removeAttribute("for"); el.removeAttribute("aria-describedby");
    });
    return;
  }
  const caption = `<div class="dialog-title"><b>${t.title}</b>${state(t)}</div>`;
  if(kind==="delivery") openDialog(kind,hasPast(t)?"历史交付":"查看交付",`<div class="line">${bot()}<span class="spacer"></span><small>今天 ${t.time} · ${hasPast(t)?"旧版":"已交付"}</small></div>
    <h2>${t.title}</h2><p>从 <code>src/main.ts</code> 开始阅读，沿着场景的加载顺序找到各个模块。</p>${outline(true)}
    <div class="preview-info">${icon("Eye")}本次仅查看了项目文件，没有改动内容。</div>`);
  if(kind==="history") openDialog(kind,"审批与答复记录",`${caption}<div class="empty">${icon("History",34)}<h3>暂无记录</h3><p>这项工作还没有已处理的申请或问题。</p></div>`);
  if(kind==="chat") openDialog(kind,"任务会话",`${caption}<div class="bubble user">${t.requirement}</div>${person()}
    <div class="bubble">${t.report}${t.id==="files" ? delivery(t,"quiet"):""}</div>
    ${t.updates.map(s=>`<div class="bubble user">${html(s)}</div>`).join("")}<div class="actions line">${follow(t)}</div>`);
  if(kind==="follow") openDialog(kind,followLabel(t),`${caption}<div class="line">${bot()}<small>原执行卡 · SuperCards</small></div>${composer(t,true)}`);
}
function choose(id) {
  current=tasks.find(j=>j.id===id);
  draw("pick-"+id);
  if(view===1 && matchMedia("(max-width:760px)").matches) $(".detail").scrollIntoView({block:"nearest"});
}
document.addEventListener("error",e=>{
  if(e.target.matches?.(".bot-avatar img")) e.target.parentElement.innerHTML='<span class="bot-avatar-face"></span>';
},true);
document.addEventListener("click", e=>{
  const act=e.target.closest("button")?.dataset.act;
  if(!act) return;
  if(act==="back") return dismiss();
  if(act.startsWith("layout-")) return fusion.action(act);
  if(act.startsWith("view-")) {
    if(overlay.open) dismiss();
    return setView(+act.slice(5));
  }
  if(act.startsWith("pick-")) return choose(act.slice(5));
  if(act.startsWith("filter-")) {
    filter=act.slice(7);
    if(visible().length && !visible().includes(current)) current=visible()[0];
    expanded=true;return draw(act);
  }
  if(act.startsWith("expand-")) {
    const t = tasks.find(j=>j.id===act.slice(7));
    expanded = current!==t || !expanded;
    current=t;return draw(act);
  }
  switch(act) {
    case "theme":
      root.dataset.theme=root.dataset.theme==="dark"?"light":"dark";
      renderControls();return $('[data-act="theme"]').focus({preventScroll:true});
    case "reset":
      tasks=makeTasks();current=tasks[1];drafts={};
      setView(view);return notify("已还原两项示例工作");
    case "fold": case "fold-bot": folded=!folded;return draw(act);
    case "prev": case "next": current=tasks.find(t=>t!==current);return draw(act);
    case "open":return draw("close");
    case "close":
      panel.className="closed";
      panel.innerHTML=button("open",icon("GitFork")+"打开责任链","primary");
      return panel.querySelector("button").focus();
    default:show(act);
  }
});
document.addEventListener("keydown",e=>{
  if(e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.target.matches("textarea")) return;
  if(overlay.open && overlay.className!=="overview") return;
  if(/^[1-6]$/.test(e.key)) {
    if(overlay.open) dismiss();
    setView(+e.key);
  }
  if(e.key==="Escape" && !overlay.open) panel.querySelector('[data-act="close"]')?.click();
});
document.addEventListener("input",e=>{
  if(e.target.id!=="draft") return;
  const value = drafts[current.id] = e.target.value;
  const form = e.target.form;
  form.querySelector(".send").disabled=!value.trim();
  form.querySelector(".counter").textContent=value.length+" / 6000";
});
document.addEventListener("submit",e=>{
  e.preventDefault();
  const text = e.target.querySelector("textarea").value.trim();
  if(!text) return;
  if(overlay.open) dismiss();
  const reopen=current.done;
  current.updates.push(text); current.done=false;
  delete drafts[current.id];
  if(filter==="done") filter="all";
  draw(view===4?"expand-"+current.id:"follow");
  notify(reopen?"已模拟重开，原交付已保留":"已在演示会话中追加要求");
});
window.addEventListener("hashchange",()=>{
  const n=Number(location.hash.slice(1));
  if(!views[n-1]) return;
  if(overlay.open) dismiss();
  setView(n);
});
function background() {
  const lines = [70,82,55,69,89,49,90,70,86,48].map(n=>`<i style="width:${n}%"></i>`).join("");
  $("#underlay").innerHTML = `<aside><b>AMO Studio</b>${lines}${lines}</aside><div><b>SuperCards</b><div class="ghost">${lines}</div><div class="ghost">${lines}</div></div><aside>${bot(30)}${lines}</aside>`;
}
background();
fusion.init();
draw();
