import type { PointerEvent as ReactPointerEvent } from "react";
import type { OutsidePick } from "../../../app/src/outside-view.js";
import { bagFull, beginBotIntent, collect, insideLoop, materialKey, openBotAction, readSurface, shakeDetector, surfaceNumbers, type BotMaterial, type Point } from "./botSurface.js";
import { flightEffects, targetFrame } from "./botFlight.js";
import { dragToys } from "./botToys.js";
import { createBotWheel, type WheelItem } from "./botWheel.js";
import { labEnabled } from "./labFlags.js";
import { showError } from "../lib/toast.js";
import "./botDrag.css";

type Source = { id: string; chip?: HTMLElement; sortable?: boolean };
export type BotDrop = (source: Source, event: PointerEvent, hit: Element, drop: boolean) => void;
const targets = new WeakMap<HTMLElement, { handler: BotDrop; accepts?: (id: string) => boolean }>();
let directBot: string | undefined;
function markDirect(el: HTMLElement) {
  const target = targets.get(el);
  el.toggleAttribute("data-bot-direct", !!directBot && !!target && (target.accepts?.(directBot) ?? true));
}
function directTargets(id?: string) {
  if (directBot === id) return;
  directBot = id;
  document.querySelectorAll<HTMLElement>("[data-bot-input], [data-bot-join], .draft-bot-drop").forEach(markDirect);
}
const dropTimers = new WeakMap<HTMLElement, number>();

// 通讯录沿用同一套指针捕获和结束路径。命中通讯录自己的落点才接管拖动。
type ContactDrag = {
  move(event: PointerEvent): void;
  target(hit: Element, event: PointerEvent, drop: boolean): { hint: string; blocked?: boolean } | undefined;
  end(): void;
};
type ContactHandler = (origin: Element, id: string, team: boolean) => ContactDrag | undefined;
let contactHandler: ContactHandler | undefined;
export function registerContactDrag(handler: ContactHandler) {
  contactHandler = handler;
  return () => { if (contactHandler === handler) contactHandler = undefined; };
}

function flashDropped(el: HTMLElement, mode: string) {
  if (!mode) return;
  const prev = dropTimers.get(el);
  if (prev !== undefined) window.clearTimeout(prev);
  delete el.dataset.botDropped;
  void el.offsetWidth;
  el.dataset.botDropped = mode;
  dropTimers.set(el, window.setTimeout(() => {
    delete el.dataset.botDropped;
    dropTimers.delete(el);
  }, 560));
}

export function botTarget(handler: BotDrop, accepts?: (id: string) => boolean) {
  return (el: HTMLElement | null) => {
    if (!el) return;
    targets.set(el, { handler, accepts });
    if (directBot) markDirect(el);
    return () => { targets.delete(el); el.removeAttribute("data-bot-direct"); };
  };
}

function position(preview: HTMLElement, x: number, y: number) {
  preview.style.translate = `${x}px ${y}px`;
  preview.classList.toggle("labels-above", y > innerHeight - 112);
  const edge = Math.min(145, innerWidth / 2);
  preview.style.setProperty("--label-shift", `${Math.max(edge - x, Math.min(0, innerWidth - edge - x))}px`);
}

function makePreview(origin: Element, name: string, paused: boolean, canSnip: boolean) {
  const preview = document.createElement("div");
  preview.className = "bot-drag-preview";
  preview.setAttribute("aria-hidden", "true");
  const face = document.createElement("div");
  const avatar = origin.querySelector(".bot-group-faces, .bot-avatar");
  if (avatar) face.append(avatar.cloneNode(true));
  const label = document.createElement("strong");
  label.textContent = name;
  const labels = document.createElement("span");
  labels.append(label, document.createElement("small"));
  if (!paused) {
    const keys = document.createElement("span");
    keys.className = "bot-flight-keys";
    const inCanvas = !!document.querySelector(".canvas-page");
    keys.textContent = ["Shift 停留收集", inCanvas && "Ctrl 圈选", canSnip ? "右键轮盘 · 截图" : "右键轮盘"].filter(Boolean).join(" · ");
    labels.append(keys);
  }
  preview.append(face, labels);
  document.body.append(preview);
  return preview;
}

export function startBotDrag(event: ReactPointerEvent, id: string, name: string, chip?: HTMLElement, sortable = false) {
  if (event.button !== 0 || !event.isPrimary || document.documentElement.hasAttribute("data-drag-bot")) return;
  const button = (event.target as Element).closest("button");
  if (button?.closest(".tbp-member") && !button.matches(".tbp-member-open")) return;
  const origin = chip ?? event.currentTarget;
  const source = { id, chip, sortable };
  const { pointerId, clientX, clientY } = event;
  const root = document.documentElement;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let preview: HTMLElement | undefined;
  let contacts: ContactDrag | undefined;
  const team = origin.getAttribute("data-bot-team");
  const ids: string[] = team ? JSON.parse(team) : [id];
  const paused = !!origin.closest('[data-paused="true"]');
  const assistant = () => root.hasAttribute("data-desktop-assistant");
  const canSnip = () => assistant() && !team && !paused && !!window.amo?.outsideDrop && labEnabled(94) && labEnabled(96);
  const selection = document.getSelection();
  const selected = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null;
  const excerpt = selected?.toString().trim();
  const bag: BotMaterial[] = [];
  const loop: Point[] = [];
  const shaken = shakeDetector();
  const frame = targetFrame();
  let toys: ReturnType<typeof dragToys> | undefined;
  let wheel: ReturnType<typeof createBotWheel> | undefined;
  let blackHole = false;
  let rightDown = false;
  let lastPoint: Point = { x: clientX, y: clientY };
  let effects: ReturnType<typeof flightEffects> | undefined;
  let pocket = false, landed = false, timer = 0, waiting = "", idle = 0;
  let previous: HTMLElement | undefined;
  let lastEvent: PointerEvent | undefined;
  let outside = false;
  function excerptRange(target: Element, item: BotMaterial | null | undefined) {
    return selected && excerpt && !selected.collapsed && target.contains(selected.commonAncestorContainer)
      && (item?.kind === "reply" || item?.kind === "text") ? selected : undefined;
  }
  let choices = "";
  function updateChoices(shift: boolean, beyond = false) {
    const next = beyond ? "outside" : pocket || loop.length ? "cancel" : bag.length ? (shift ? "collect" : "bag") : "all";
    if (choices === next) return;
    choices = next;
    directTargets(!team && !paused && next === "all" ? id : undefined);
    frame.refresh();
  }
  function candidate(target: HTMLElement) {
    if (choices === "outside") return null;
    const pad = target.dataset.flightPad;
    if (pad) return pad === "32" || choices === "all" ? { kind: pad } : null;
    if (paused || choices === "cancel" || choices === "bag") return null;
    const item = readSurface(target, target);
    if (!item || item.disabled || (team && item.onDrop) || (choices === "collect" && (item.memberIds || item.onDrop))) return null;
    return { kind: item.kind, range: excerptRange(target, item) };
  }
  let cachedIcon: string | undefined;
  function icon() {
    if (cachedIcon) return cachedIcon;
    const image = preview?.querySelector("img");
    if (!image?.naturalWidth) return "";
    try {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 56;
      canvas.getContext("2d")!.drawImage(image,0,0,56,56);
      cachedIcon = canvas.toDataURL();
      return cachedIcon;
    } catch { return ""; }
  }
  function takeOutside(pick:OutsidePick) {
    // A plain release can still land in Git Review when the assistant is off.
    if (pick && !assistant()) return;
    landed = true;
    const current = beginBotIntent();
    void window.amo?.outsideDrop?.(id, pick, icon(), assistant() && labEnabled(96)).then(item => {
      if (item && current()) openBotAction({ ids: [id], number: "07", items: [item] });
    }).catch(error => {
      if (current()) showError(String(error).replace(/^Error: Error invoking remote method 'outside:drop': Error: /,""));
    });
  }
  function resetTarget() {
    if (!previous) return;
    delete previous.dataset.botOver;
    previous.closest(".bot-nav-item")?.removeAttribute("data-drop");
    previous = undefined;
  }
  function label(number: string, text: string, mode = "message") {
    if (!preview) return;
    preview.dataset.mode = mode;
    const note = preview.querySelector("small")!;
    note.dataset.number = number;
    if (note.textContent !== text) note.textContent = text;
    preview.querySelector("strong")!.textContent = name + (bag.length ? " · 背包 " + bag.length : "");
  }
  function stopCollecting() {
    clearTimeout(timer);
    waiting = "";
  }
  function action(number: string, items: BotMaterial[], partnerIds?: string[]) {
    landed = true;
    openBotAction({ ids, number, items, partnerIds });
  }
  function wheelItems(): WheelItem[] {
    if (bag.length) {
      return [
        { id: "bag", label: "核对背包", short: "背包", sub: `${bag.length} 份资料` },
        { id: "cancel", label: "黑洞取消", short: "取消", sub: "取消本次拖拽", tone: "danger" },
      ];
    }
    const items: WheelItem[] = [];
    if (assistant() && !team && !paused && window.amo?.openBotDesktop) {
      items.push({ id: "desktop", label: "桌面助手", short: "桌宠", sub: "打开独立小窗" });
    }
    if (assistant() && !team && !paused && window.amo?.outsideDrop && labEnabled(94)) {
      items.push({ id: "outside", label: "窗外取材", short: "取材", sub: "取景其他窗口", tone: "violet" });
    }
    if (!loop.length && canSnip()) items.push({ id: "snip", label: "框选截图", short: "截图", sub: "移入后框选", tone: "violet" });
    items.push({ id: "cancel", label: "黑洞取消", short: "取消", sub: "取消本次拖拽", tone: "danger" });
    if (!team && !paused) {
      items.push({ id: "pocket", label: "打开工位", short: "工位", sub: "工单、成长与资料" });
    }
    return items;
  }
  function runWheelChoice(picked: WheelItem, shift: boolean) {
    if (picked.id === "snip" && canSnip()) {
      // The next left press belongs to the picker. Never reuse the robot drag.
      // Suppress the original right release if it beats the picker window.
      const release = new AbortController();
      const untilRelease = { capture:true, signal:release.signal };
      window.addEventListener("contextmenu", e=>{
        e.preventDefault();
        e.stopPropagation();
        release.abort();
      },untilRelease);
      window.addEventListener("blur",()=>release.abort(),{signal:release.signal});
      window.addEventListener("pointerdown",()=>release.abort(),untilRelease);
      effects?.outside(true);
      takeOutside(shift ? "region-hidden" : "region");
    } else if (picked.id === "desktop" && assistant()) action("30", []);
    else if (picked.id === "outside") takeOutside(true);
    else if (picked.id === "pocket") action("03", []);
    else if (picked.id === "bag") action("14", bag);
    else if (picked.id === "cancel") { blackHole = landed = true; }
    end(false);
  }
  function onRightPress() {
    if (!preview || !wheel || rightDown || outside) return;
    rightDown = true;
    stopCollecting();
    resetTarget();
    frame.clear();
    frame.point(null);
    preview.classList.add("wheel-open");
    wheel.open(lastPoint, wheelItems());
  }
  function onRightRelease(shift:boolean) {
    if (!rightDown) return;
    rightDown = false;
    if (!wheel?.isOpen) return;
    preview?.classList.remove("wheel-open");
    const picked = wheel.close(true);
    if (picked) runWheelChoice(picked,shift);
  }
  function update(e: PointerEvent, drop: boolean, shift = e.shiftKey, ctrl = e.ctrlKey) {
    if (!preview) return;
    const point = { x: e.clientX, y: e.clientY };
    lastPoint = point;
    const rBit = (e.buttons & 2) !== 0;
    if (!drop && rBit && !rightDown) onRightPress();
    else if (!drop && !rBit && rightDown) {
      onRightRelease(shift);
      if (controller.signal.aborted) return;
    }
    if (wheel?.isOpen) {
      if (drop) {
        preview.classList.remove("wheel-open");
        const picked = wheel.close(true);
        if (picked) { runWheelChoice(picked,shift); return; }
        return;
      }
      const hovered = wheel.move(point);
      if (hovered?.id === "snip" && e.button !== 2) runWheelChoice(hovered,shift);
      return;
    }
    position(preview, point.x, point.y);
    contacts?.move(e);
    const hit = document.elementFromPoint(point.x, point.y);
    let target = hit instanceof HTMLElement ? hit : hit?.parentElement;
    while (target && !targets.has(target) && !target.hasAttribute("data-bot-surface")) target = target.parentElement;
    resetTarget();
    clearTimeout(idle);
    const pad = hit?.closest<HTMLElement>("[data-flight-pad]");
    const beyond = point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight;
    frame.point(beyond ? null : point);
    effects?.outside(beyond);
    if (beyond) toys?.approach(null);
    updateChoices(shift, beyond);
    if (beyond && !team && !paused && !pocket && !bag.length && !loop.length && window.amo?.outsideDrop && labEnabled(94)) {
      stopCollecting(); frame.clear();
      if (!outside && !drop) window.amo.outsideGhost?.(icon(), name, root.dataset.botDragStyle);
      outside = true;
      if (assistant()) label("94","松手取景预览 · 不自动发送");
      else label("07","拖到 Git Review 窗口可引用文件");
      if (drop) takeOutside(false);
      return;
    }
    if (outside) { outside = false; window.amo?.outsideGhost?.(null); }
    if (pad) {
      if (!drop) effects?.move(point, loop);
      stopCollecting();
      const desktop = pad.dataset.flightPad === "30";
      const pick = pad.dataset.flightPad === "94";
      const blocked = (desktop || pick) && (!assistant() || pocket || !!bag.length || !!loop.length);
      frame.show(pad, blocked ? "blocked" : "message", drop);
      label(pick ? "94" : desktop ? "30" : "32", blocked ? (!assistant() ? "桌面助手插件不可用" : "先松手核对资料") : pick ? "松手隐藏工作台，再点目标取景" : desktop ? "松手打开桌面助手" : "松手取消 · 不暂停工作", blocked ? "blocked" : "message");
      if (drop && !blocked) {
        if (pick) takeOutside(true);
        else if (desktop) action("30", []);
        else { blackHole = landed = true; }
      } else if (drop && bag.length) action("14", bag);
      return;
    }
    if (ctrl && !paused && (loop.length || hit?.closest(".canvas-page"))) {
      const last = loop.at(-1);
      if (!last || Math.hypot(point.x - last.x, point.y - last.y) >= 4) loop.push(point);
    }
    if (!drop && !beyond) effects?.move(point, loop);
    if (loop.length) {
      updateChoices(shift, beyond);
      stopCollecting(); frame.clear();
      const picks = [...bag];
      let full = false;
      for (const card of document.querySelectorAll<HTMLElement>("[data-bot-lasso][data-bot-surface]")) {
        const rect = card.getBoundingClientRect();
        if (!rect.width || !insideLoop(loop, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })) continue;
        const material = readSurface(card, card);
        if (material && collect(picks, material) === bagFull) full = true;
      }
      label("15", full ? "超过上限 · 仅核对前 20 份" : picks.length ? "松手核对圈选 · " + picks.length + " 份" : "请圈住卡片中心", picks.length ? "join" : "");
      if (drop && picks.length) action("15", picks);
      return;
    }
    const contact = !bag.length && !pocket && hit && contacts?.target(hit, e, drop);
    if (contact) {
      // 窄栏只有一个头像宽，预览贴着指针会完全盖住排序线。
      if (hit.closest(".bot-contact-rail")) position(preview, point.x + 64, point.y);
      stopCollecting();
      frame.clear();
      label("R3", contact.hint, contact.blocked ? "blocked" : "join");
      if (drop) landed = !contact.blocked;
      return;
    }
    if (!paused && !team && !bag.length && !shift && !drop && shaken(point, performance.now())) pocket = true;
    if (pocket) {
      updateChoices(shift, beyond);
      stopCollecting(); frame.clear();
      label("03", "摇到了！松手打开工位", "join");
      preview.dataset.pocket = "";
      if (drop) action("03", []);
      return;
    }
    let item = hit && target ? readSurface(target, hit) : null;
    const range = target ? excerptRange(target, item) : undefined;
    if (range && excerpt) {
      item = { kind: "text", title: "选中文字", text: excerpt, hint: "松手只讨论选中内容" };
    }
    toys?.approach(item?.memberIds && target ? target : null);
    const gather = item && !item.disabled && !item.onDrop && !item.memberIds && !paused;
    if (!shift || !gather || drop) stopCollecting();
    // Releasing during the dwell must not silently switch to a single-object action.
    if (drop && shift && gather && !bag.length) return;
    if (shift && gather && target && item && !drop) {
      const key = materialKey(item);
      const known = bag.some(entry => materialKey(entry) === key);
      frame.show(target, known ? "join" : "message", false, range);
      if (waiting !== key) {
        stopCollecting();
        waiting = key;
        label("14", known ? "已收集 · 继续拖动" : "停留片刻收集「" + item.title + "」", known ? "join" : "message");
        if (!known) timer = window.setTimeout(() => {
          if (!target?.isConnected || !hit || !target.contains(document.elementFromPoint(point.x, point.y))) { waiting = ""; return; }
          label("14", collect(bag, item) + " · 继续拖动", "join");
          updateChoices(true);
          toys?.pack(bag);
          frame.show(target, "join", false, range);
        }, 420);
      }
      return;
    }
    if (bag.length) {
      frame.clear();
      label("14", "松手核对背包 · " + bag.length + " 份", "join");
      if (drop) action("14", bag);
      return;
    }
    if (item && target && hit) {
      previous = target;
      const number = surfaceNumbers[item.kind];
      if (item.reorder && sortable && target.hasAttribute("data-bot-sort") && id !== item.key) {
        const rect = target.getBoundingClientRect();
        const fraction = (point.y - rect.top) / rect.height;
        if (fraction <= .25 || fraction >= .75) {
          const after = fraction >= .75;
          target.closest(".bot-nav-item")?.setAttribute("data-drop", after ? "after" : "before");
          frame.clear();
          label("R3", after ? "松手排到下方" : "松手排到上方");
          if (drop) { landed = true; item.reorder(id, after); }
          return;
        }
      }
      const self = item.key === id && item.memberIds;
      const blocked = paused || item.disabled || (team && item.onDrop);
      frame.show(target, blocked ? "blocked" : "message", drop, range);
      if (blocked) label(number, team && item.onDrop ? "请使用单个机器人" : "已暂停，无法协作", "blocked");
      else if (self) {
        label(team ? "21" : "03", team ? "松手使用这个团队" : "松手打开工位");
        if (drop) action(team ? "21" : "03", [], team ? ids : undefined);
      } else {
        label(number, item.hint);
        if (drop) {
          if (item.onDrop) { landed = true; item.onDrop(id, e); }
          else action(number, item.memberIds ? [] : [item], item.memberIds);
        }
      }
      return;
    }
    frame.clear();
    if (hit && target && targets.has(target)) {
      previous = target;
      if (!team && !paused) targets.get(target)?.handler(source, e, hit, drop);
      const mode = target.dataset.botOver || "blocked";
      target.dataset.botOver = mode;
      if (drop) {
        landed = mode !== "blocked";
        // The new-task pad disappears as soon as pointer capture ends.
        if (target.matches(".draft-bot-drop")) frame.show(target, mode, true);
        else flashDropped(target, mode);
      }
      const input = target.hasAttribute("data-bot-input");
      label(input ? "R2" : "R1", mode === "join" ? "松手添加协作" : mode === "message" ? (chip && target.contains(chip) ? "松手移动标签" : "松手插入标签") : team ? "请使用单个机器人" : input ? "当前无法插入标签" : "已加入或不可用", mode);
      return;
    }
    label("01", paused ? "已暂停 · 可拖动排序" : team ? "拖到任务或资料上" : "摇一摇打开工位", "");
    idle = window.setTimeout(() => label(toys?.mood ? "33" : "02", toys?.mood || "要带我去哪？Esc 飞回去", ""), 1600);
  }

  function end(thrown = false) {
    if (controller.signal.aborted) return;
    controller.abort();
    if (outside) window.amo?.outsideGhost?.(null);
    stopCollecting(); clearTimeout(idle); frame.point(null); frame.clear();
    wheel?.destroy(); wheel = undefined; rightDown = false;
    if (!preview) return;
    resetTarget();
    directTargets();
    delete root.dataset.dragBot;
    contacts?.end();
    if (root.hasPointerCapture(pointerId)) root.releasePointerCapture(pointerId);
    toys?.end(blackHole);
    effects?.finish(landed, thrown);
  }

  window.addEventListener("pointermove", e => {
    if (e.pointerId !== pointerId) return;
    if (!preview) {
      if (Math.hypot(e.clientX - clientX, e.clientY - clientY) < 5) return;
      // Capture on the document so releasing over a button never triggers its normal click.
      root.setPointerCapture(pointerId);
      beginBotIntent();
      root.dataset.dragBot = "";
      preview = makePreview(origin, name, paused, canSnip());
      contacts = contactHandler?.(origin, id, !!team);
      toys = dragToys(preview, origin, !paused && !team);
      wheel = createBotWheel(origin);
      effects = flightEffects(preview, { x: clientX, y: clientY });
      frame.watch(controller.signal, candidate);
      root.addEventListener("lostpointercapture", e => {
        if (e.target === root && e.pointerId === pointerId) end();
      }, options);
    }
    e.preventDefault();
    lastEvent = e;
    update(e, false);
  }, options);
  window.addEventListener("pointerup", e => {
    if (e.pointerId !== pointerId) return;
    try { update(e, true); } finally { end(true); }
  }, options);
  window.addEventListener("mousedown", e => {
    if (e.button !== 2 || !preview) return;
    e.preventDefault();
    lastPoint = { x: e.clientX, y: e.clientY };
    onRightPress();
  }, options);
  window.addEventListener("mouseup", e => {
    if (e.button === 2) onRightRelease(e.shiftKey);
  }, options);
  window.addEventListener("contextmenu", e => {
    if (!preview) return;
    e.preventDefault();
    e.stopPropagation();
  }, options);
  window.addEventListener("pointercancel", e => { if (e.pointerId === pointerId) end(); }, options);
  window.addEventListener("blur", () => end(), { signal: controller.signal });
  const modifiers = (event: KeyboardEvent) => {
    if (!lastEvent || event.repeat || !["Shift", "Control"].includes(event.key)) return;
    update(lastEvent, false, event.shiftKey, event.ctrlKey);
  };
  window.addEventListener("keydown", modifiers, options);
  window.addEventListener("keyup", modifiers, options);
  window.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !preview) return;
    e.preventDefault();
    e.stopPropagation();
    end();
  }, options);
}

export function botSource(bot: { id: string; name: string; enabled?: boolean }, sortable = false) {
  return { "data-bot-source": "", "data-paused": bot.enabled === false || undefined, onPointerDown: (event: ReactPointerEvent) => startBotDrag(event, bot.id, bot.name, undefined, sortable) };
}

export function joinBotDrop(candidates: readonly { id: string }[], add: (id: string) => void) {
  const accepts = (id: string) => candidates.some(item => item.id === id);
  return { ref: botTarget((source, _event, hit, drop) => {
    const allowed = accepts(source.id);
    const panel = hit.closest<HTMLElement>("[data-bot-join], .draft-bot-drop")!;
    panel.dataset.botOver = allowed ? "join" : "blocked";
    if (drop && allowed) add(source.id);
  }, accepts) };
}
