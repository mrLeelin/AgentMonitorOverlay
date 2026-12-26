import { BrowserWindow, desktopCapturer, globalShortcut, ipcMain, nativeImage, screen, type Point } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { open } from "node:fs/promises";
import { inspectOutside } from "./outside-target.js";
import { beside, outsideClip, regionArea, regionClip, regionOutline, releaseFrame, reviewPoint, type DragFace, type OutsideDelivery, type OutsideDrop, type ReviewMaterial } from "./outside-view.js";
import { outsideGhost } from "./outside-ghost.js";
import { reviewDrag } from "./review-drag.js";
import type { DesktopAccess, DesktopPlan } from "./bot-desktop.js";

const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>body{margin:0;overflow:hidden;user-select:none}body.picking{background:#101d3210;height:100vh;cursor:crosshair}
div{position:absolute;display:flex;align-items:center;font:600 14px "Microsoft YaHei";color:white;filter:drop-shadow(0 5px 8px #0004)}
[hidden],.picking strong{display:none}img,i{width:45px;height:45px;border-radius:50%;text-align:center;font:30px/45px sans-serif}
.picking div{gap:9px;border-radius:32px;background:#202845f5;padding:6px 15px 6px 6px;border:2px solid #879bff}
body:not(.picking) div{width:100%;top:13px;flex-direction:column;gap:3px}
body:not(.picking).above div{top:auto;bottom:13px;flex-direction:column-reverse}
body:not(.picking) :is(img,i){background:#f5f7ff;outline:2px solid #7186fa;box-shadow:0 0 0 6px #7186fa55}
body:not(.picking) :is(strong,span){max-width:258px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;border-radius:16px;padding:0 10px;line-height:22px}
strong{margin-top:5px;background:#202845f5;border:1px solid #879bff}.above strong{margin:0 0 5px}
body:not(.picking) span{font-size:12px;background:#485bca}
.cancel-bar{display:none;position:fixed;top:18px;left:50%;transform:translateX(-50%);gap:12px;align-items:center;padding:8px 14px;border-radius:999px;background:#111624f5;border:1px solid #879bff88;color:#e8eeff;font:500 13px "Microsoft YaHei";cursor:default;z-index:10;box-shadow:0 12px 32px #0009}
body.picking .cancel-bar{display:flex}
.cancel-bar button{border:1px solid #f26d8577;background:#f26d8528;color:#ffb8c6;border-radius:999px;padding:4px 12px;font:600 12px "Microsoft YaHei";cursor:pointer}
.cancel-bar button:hover{background:#f26d8548;color:#fff}</style>
<section class="cancel-bar"><span>点击桌面任意窗口取景 · 右键或按 Esc 取消</span><button type="button" id="cancelPick">取消取景</button></section>
<div><img alt="" hidden><i hidden>🤖</i><strong></strong><span>松手取景预览 · 不自动发送</span></div>`;

const regionHtml = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body{margin:0;height:100vh;overflow:hidden;background:transparent;cursor:crosshair;user-select:none;color:white;font:500 13px/20px "Microsoft YaHei",sans-serif;opacity:0}
body.active{opacity:1;animation:enter 200ms cubic-bezier(.22,.65,.32,1)}
@keyframes enter{from{opacity:0}to{opacity:1}}
@media(prefers-reduced-motion:reduce){body.active{animation:none}}
div,output,section{pointer-events:none}div{position:fixed;box-sizing:border-box;outline:1px solid #fff;box-shadow:0 0 0 2px #8253ed,0 0 0 150vmax rgba(94,47,178,.26)}
div.empty{inset:0;background:rgba(94,47,178,.26);outline:none;box-shadow:none}
div:not(.empty):after{content:"";position:absolute;inset:-3px;--corner:linear-gradient(white,white);background:var(--corner) top left,var(--corner) top right,var(--corner) bottom left,var(--corner) bottom right;background-size:6px 6px;background-repeat:no-repeat}
output,section{position:fixed;background:#281943ed;border:1px solid #c9afff80;white-space:nowrap}
output{padding:2px 8px;border-radius:5px;font:600 12px/18px "Segoe UI",sans-serif}
section{left:50%;transform:translateX(-50%);top:18px;border-radius:24px;padding:7px 16px;box-shadow:0 4px 16px #17073522}
section.bottom{top:auto;bottom:18px}b{color:#d7c2ff;margin-right:12px}small{margin-left:14px;color:#d9cfea;font-size:12px}
</style><div class="empty"></div><output hidden></output><section><b>框选截图</b><span>按住左键拖动选择区域</span><small>Esc 或右键取消</small></section>`;

function captureSize({bounds,scaleFactor}:Electron.Display) {
  const scale = Math.min(scaleFactor,4096/Math.max(bounds.width,bounds.height));
  return {width:Math.round(bounds.width*scale),height:Math.round(bounds.height*scale)};
}

async function captureDisplay(display:Electron.Display) {
  const sources = await desktopCapturer.getSources({types:["screen"],thumbnailSize:captureSize(display)});
  const source = sources.find(s=>s.display_id===String(display.id)) ?? (sources.length===1 && screen.getAllDisplays().length===1 ? sources[0] : undefined);
  if (source && !source.thumbnail.isEmpty()) return source.thumbnail;
}

function isPoint(p:unknown): p is Point {
  return !!p && typeof p==="object" && "x" in p && "y" in p && Number.isFinite(p.x) && Number.isFinite(p.y);
}

async function capturePreview(point: Point) {
  try {
    const display = screen.getDisplayNearestPoint(point);
    const {bounds} = display;
    const image = await captureDisplay(display);
    if (image) {
      const crop = image.crop(outsideClip(point,bounds,image.getSize()));
      if (!crop.isEmpty()) return "data:image/png;base64,"+crop.toPNG().toString("base64");
    }
  } catch { /* Metadata and a manual file drop are still available on protected desktops. */ }
}

async function scene(point: Point, preview?: Promise<string | undefined>): Promise<OutsideDrop> {
  const target = await inspectOutside(screen.dipToScreenPoint(point)).catch(()=>({kind:"window" as const,title:"窗外取景"}));
  return { ...target, token:randomUUID(), preview: await preview };
}

export function installOutside(main: BrowserWindow, preload:string, testing:boolean, openAssistant:(id:string,version:number)=>Promise<BrowserWindow>, owns:(win:BrowserWindow)=>boolean, access: DesktopAccess) {
  const pending = new WeakMap<BrowserWindow,OutsideDelivery>();
  const active = new WeakMap<BrowserWindow,OutsideDrop>();
  const pickers = new Set<BrowserWindow>();
  const reviews = reviewDrag(main, testing);
  const ghost = outsideGhost(bounds => overlay(bounds), testing);
  let timer: NodeJS.Timeout | undefined, idle:NodeJS.Timeout | undefined;
  let selecting: ((at?: Point) => void) | undefined;
  type RegionChoice = { display?: Electron.Display; area: ReturnType<typeof regionArea>; at:Point };
  let region: { screens:Map<BrowserWindow,Electron.Display | undefined>; finish:(choice?:RegionChoice)=>void } | undefined;
  let working: symbol | undefined;
  let hidden = false, escRegistered = false;
  const owner = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => !main.isDestroyed() && event.sender===main.webContents && event.senderFrame===event.sender.mainFrame;
  const desk = (event: Electron.IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !owns(win) || event.senderFrame!==win.webContents.mainFrame) throw new Error("请在桌面助手预览。");
    return win;
  };
  const point = () => testing ? (globalThis as {__amoOutsidePoint?:Point}).__amoOutsidePoint ?? {x:240,y:180} : screen.getCursorScreenPoint();
  function clearGhost(releasing = false) {
    clearInterval(timer); clearTimeout(idle);
    timer = undefined;
    if (!releasing) reviews.clear();
    ghost.stop();
  }
  function restore() {
    if (hidden && !main.isDestroyed()) main.showInactive();
    hidden = false;
  }
  function clearPickers() {
    selecting = undefined;
    region = undefined;
    clearTimeout(idle);
    if (escRegistered) {
      try { globalShortcut.unregister("Escape"); } catch { /* ignore */ }
      escRegistered = false;
    }
    for (const win of pickers) if (!win.isDestroyed()) win.destroy();
    pickers.clear();
  }
  function cancel() { working=undefined; clearGhost(); ghost.destroy(); selecting?.(); region?.finish(); clearPickers(); restore(); }
  function overlay(bounds:Electron.Rectangle, icon?:string, outline = false) {
    const picking = icon !== undefined || outline;
    const win = new BrowserWindow({ ...bounds, ...(testing ? { x:-32000,y:-32000 } : {}), frame:false, transparent:true, hasShadow:false, show:false,
      skipTaskbar:true, alwaysOnTop:true, resizable:false, movable:false, focusable:picking && !testing, fullscreenable:false,
      webPreferences:{preload:join(dirname(preload),"outside-preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:!outline} });
    if (!picking) win.setIgnoreMouseEvents(true);
    win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
    win.webContents.on("will-navigate",e=>e.preventDefault());
    if (picking) {
      const loadGuard = setTimeout(() => { if (!win.isDestroyed() && pickers.has(win)) cancel(); }, 1800);
      win.once("closed", () => {
        clearTimeout(loadGuard);
        if (pickers.delete(win) && (selecting || region)) cancel();
      });
      win.webContents.once("did-finish-load",()=>{
        clearTimeout(loadGuard);
        if (win.isDestroyed()) return;
        win.webContents.setZoomFactor(1);
        const p=point();
        if (outline) win.webContents.send("outside:region-init");
        else win.webContents.send("outside:paint",icon,picking,{clientX:p.x-bounds.x,clientY:p.y-bounds.y});
        if (!testing) {
          if (screen.getDisplayNearestPoint(p).id===screen.getDisplayMatching(bounds).id) win.show();
          else win.showInactive();
        }
      });
    }
    void win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(outline ? regionHtml : html)).catch(()=>{ if (!win.isDestroyed()) cancel(); });
    return win;
  }
  async function showDraft(id:string, at:Point, clip:OutsideDelivery, plan:DesktopPlan, current:()=>boolean) {
    if (!current()) return;
    restore();
    const win = await openAssistant(id,plan.version);
    if (!current() || !owns(win)) return;
    if (!testing) {
      const pos = beside(at,screen.getDisplayNearestPoint(at).workArea,win.getBounds());
      win.setPosition(pos.x,pos.y);
    }
    pending.set(win,clip);
    win.webContents.send("outside:available");
  }
  async function deliver(id:string, at:Point, plan:DesktopPlan, current:()=>boolean): Promise<ReviewMaterial | undefined> {
    if (!current()) return;
    const shot = !testing && plan.capture ? async () => current() ? capturePreview(at) : undefined : undefined;
    const { item, preview } = await releaseFrame(reviews.covered(at), identified => reviews.drop(at, identified), shot);
    if (!current()) return;
    if (item) return item;
    // The test renderer must never read the user's real screen or inspect other apps.
    const fixture = (globalThis as {__amoOutside?:OutsideDrop}).__amoOutside;
    const clip = testing ? { ...(fixture ?? {kind:"window" as const,title:"窗外取景"}), preview:plan.capture ? fixture?.preview : undefined, token:randomUUID() } :
      await Promise.race([scene(at,preview),new Promise<OutsideDrop>(resolve=>setTimeout(async()=>{
        resolve({ kind:"window", title:"窗外取景", token:randomUUID(), preview: await preview?.catch(()=>undefined) });
      },plan.timeoutMs).unref())]);
    await showDraft(id,at,clip,plan,current);
  }
  ipcMain.on("outside:ghost",(event,icon:unknown,name:unknown,style:unknown)=>{
    if (!owner(event) || selecting || region || working) return;
    if (typeof icon!=="string") { clearGhost(); return; }
    if (timer || icon.length>60000 || (icon && !icon.startsWith("data:image/png;base64,"))) return;
    const face: DragFace = { icon, name: typeof name === "string" ? name.slice(0,120) : "", style: typeof style === "string" ? style.slice(0,24) : undefined };
    const zoom = main.webContents.getZoomFactor();
    const workbench = main.getContentBounds();
    let last: Point | undefined, overReview = false;
    reviews.start();
    const follow = () => {
      const at = point();
      const moved = !last || last.x !== at.x || last.y !== at.y;
      if (!moved && !reviews.tracking()) return;
      last = at;
      // The native cursor can re-enter before the renderer's pointermove reaches the bridge.
      if (!testing && reviewPoint(at,workbench,1)) { reviews.leave(); ghost.hide(); overReview = false; return; }
      const inside = reviews.move(at,face);
      if (inside || !access.enabled()) ghost.hide();
      else if (moved || overReview) ghost.move(at,face,zoom);
      overReview = inside;
    };
    follow();
    timer=setInterval(follow,16);
    idle=setTimeout(clearGhost,60000);
  });
  // Like the point picker, the region picker owns a fresh mouse gesture. Each
  // sandboxed window reports local coordinates only for its own display.
  async function selectRegion(id:string, plan:DesktopPlan, current:()=>boolean) {
    const screens = new Map<BrowserWindow,Electron.Display | undefined>();
    const selection = new Promise<RegionChoice | undefined>(resolve=>{ region = {screens,finish:resolve}; });
    try {
      for (const display of testing ? [undefined] : screen.getAllDisplays()) {
        const win = overlay(display?.bounds ?? {x:0,y:0,width:860,height:520},undefined,true);
        screens.set(win,display);
        pickers.add(win);
      }
      if (!testing && plan.hide && main.isVisible()) { hidden=true;main.hide(); }
      if (!testing) {
        try { escRegistered = globalShortcut.register("Escape", cancel); } catch { escRegistered = false; }
      }
      idle = setTimeout(cancel,plan.timeoutMs);
      const choice = await selection;
      if (!choice || region?.screens !== screens) return;
      const {display,at,area} = choice;
      // Remove every tint before asking for the current frame, including on mirrored screens.
      clearPickers();
      if (!testing) await delay(32);
      if (!current()) return;
      const image = display ? await captureDisplay(display) :
        nativeImage.createFromDataURL((globalThis as {__amoOutside?:OutsideDrop}).__amoOutside?.preview ?? "");
      if (!current()) return;
      if (!image || image.isEmpty()) throw new Error("无法截取屏幕，请重试或粘贴截图。");
      const rect = regionClip(area,image.getSize());
      if (!rect) throw new Error("选区太小，请重新框选。");
      await showDraft(id,at,{screenshot:image.crop(rect).toPNG()},plan,current);
    } finally {
      if (region?.screens === screens) cancel();
    }
  }
  ipcMain.on("outside:region-update",(event,start:unknown,end:unknown,finish:unknown)=>{
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !region?.screens.has(win) || event.senderFrame !== event.sender.mainFrame) return;
    if (start === null) { cancel(); return; }
    if (!isPoint(start) || !isPoint(end)) return;
    const display = region.screens.get(win);
    const {width,height} = win.getContentBounds();
    const bounds = {x:0,y:0,width,height};
    const outline = regionOutline(start,end,bounds,display ? captureSize(display) : bounds);
    if (finish === true && outline) {
      region.finish({display,at:point(),area:regionArea(start,end,bounds)});
    } else {
      win.webContents.send("outside:region",outline?.box,outline?.label,finish === true);
    }
  });
  ipcMain.handle("outside:drop",async(event,id:unknown,pick:unknown,icon:unknown,allowCapture:unknown)=>{
    if (!owner(event) || typeof id!=="string" || !/^[\w-]{1,80}$/.test(id) || typeof icon!=="string" || icon.length>60000 || (icon && !icon.startsWith("data:image/png;base64,"))) throw new Error("无法识别机器人。");
    if (working || selecting || region) throw new Error("请先完成上一次取景。");
    if (typeof pick !== "boolean" && (allowCapture !== true || (pick !== "region" && pick !== "region-hidden"))) throw new Error("无法开始框选截图。");
    // Record the pointer on release, before the plugin's cold handshake. No capture or inspection is allowed until it returns.
    const at = point();
    if (!pick && !testing && reviewPoint(at,main.getContentBounds(),1)) { clearGhost(); return; }
    clearGhost(!pick);
    if (pick) ghost.destroy();
    const request = working = Symbol();
    try {
      // Transfers between Studio windows belong to Git Review. An unrecognized target must never fall back to screen capture here.
      if (!pick && !access.enabled()) {
        const item = await reviews.drop(at);
        return working === request ? item : undefined;
      }
      const action = typeof pick === "boolean" ? pick ? "point" : "drop" : pick;
      const plan = await access.plan(action,allowCapture === true);
      const current = () => working === request && owner(event) && access.current(plan.version);
      if (!current()) return;
      if (plan.capture && allowCapture !== true) throw new Error("未授权截图。");
      if (typeof pick !== "boolean") {
        if (!plan.capture || (plan.hide && pick !== "region-hidden")) throw new Error("无法开始框选截图。");
        return await selectRegion(id,plan,current);
      }
      if (!pick) return await deliver(id,at,plan,current);
      for(const display of screen.getAllDisplays()) pickers.add(overlay(display.bounds,icon));
      if (!testing && plan.hide && main.isVisible()) { hidden=true;main.hide(); }
      if (!testing) {
        try { escRegistered = globalShortcut.register("Escape", cancel); } catch { escRegistered = false; }
      }
      idle=setTimeout(cancel,plan.timeoutMs);
      const chosen = await new Promise<Point | undefined>(resolve => { selecting = resolve; });
      if (chosen && current()) return await deliver(id,chosen,plan,current);
    } finally {
      // Cancellation can already have admitted a new picker while an older capture was finishing.
      if (working === request) {
        working = undefined;
        clearPickers();
        reviews.clear();
        restore();
      }
    }
  });
  ipcMain.on("outside:choose",(event,ok:unknown)=>{
    const win=BrowserWindow.fromWebContents(event.sender);
    if (!win || !pickers.has(win) || !selecting || event.senderFrame!==win.webContents.mainFrame) return;
    const choose=selecting,at=point();
    clearPickers();
    if (ok!==true) restore();
    choose(ok===true ? at : undefined);
  });
  ipcMain.handle("outside:take",event=>{
    const win=desk(event), clip=pending.get(win);
    if (clip) {
      pending.delete(win);
      if ("screenshot" in clip) return clip;
      const {preview:_,...metadata}=clip;
      active.set(win,metadata);
    }
    return clip;
  });
  // The renderer can request only the last file positively identified beneath this drop,
  // never a renderer-supplied path. Large videos stay available through the native file picker.
  ipcMain.handle("outside:media",async(event,token:unknown)=>{
    const win=desk(event), entry=active.get(win);
    if (!entry || token!==entry.token || !entry.path || !/^[a-z]:[\\/]/i.test(entry.path) ||
      !/\.(png|jpe?g|webp|gif|mp4|webm|mov|m4v|mkv)$/i.test(entry.path)) throw new Error("请使用添加文件选择本机图片或视频。");
    const plan = await access.plan("media",false);
    const verify = () => {
      if (!access.current(plan.version) || !owns(win) || active.get(win)!==entry) throw new Error("桌面助手或取材内容已变化。");
    };
    verify();
    const file=await open(entry.path,"r");
    try {
      const stat=await file.stat();
      verify();
      if (!stat.isFile() || !Number.isSafeInteger(plan.maxBytes) || stat.size>Math.min(plan.maxBytes,64*1024*1024)) throw new Error("请用添加文件选择大视频，支持直接在本机预览。");
      const bytes = await file.readFile();
      verify();
      if (bytes.length > stat.size) throw new Error("文件已变化，请重新取材。");
      return bytes;
    } finally { await file.close(); }
  });
  main.webContents.on("render-process-gone",cancel);
  main.webContents.on("did-start-loading",cancel);
  return cancel;
}
