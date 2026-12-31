import { useCallback, type RefObject } from "react";
import { readDialogOffset, rememberNativeSize, saveDialogOffset } from "./dialogPlacement.js";
import "./dialogMove.css";

/** Keep an existing DOM ref and bind only while the conditional panel is mounted. */
export function useMovableRef<T extends HTMLElement>(ref: RefObject<T | null>, enabled = true) {
  return useCallback((node: T | null) => {
    ref.current = node;
    if (!node) return;
    const detach = enabled ? movableDialog(node) : undefined;
    return () => { detach?.(); ref.current = null; };
  }, [ref, enabled]);
}

// Use relative positioning for flow layouts. A transform would also move the origin
// of fixed menus and nested dialogs that use viewport coordinates.
export function movableDialog(box: HTMLElement | null, placementKey?: string) {
  if (!box) return;
  const panel = box;
  // 标题可能包含项目名、工单号等动态内容。只按窗口类型记录，不保存标题。
  const key = placementKey ?? [...panel.classList].filter(name => name !== "modal" && !name.startsWith("is-")).join(".");
  const nativeSize = rememberNativeSize(panel, key);
  panel.dataset.movableDialog = "";
  let preferred = readDialogOffset(key);
  let offset = { x: 0, y: 0 };
  let drag: { id: number; x: number; y: number; handle: Element; moved?: boolean } | undefined;
  let observer: ResizeObserver | undefined;
  const bounds = panel.matches(".bot-suggestion-popover, .pn-win, .ro-panel, .context-drawer") ? panel.parentElement : null;

  function move(x: number, y: number) {
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const area = bounds?.getBoundingClientRect();
    const clamp = (value: number, start: number, end: number) => Math.max(start, Math.min(end, value));
    const left = rect.left - offset.x, top = rect.top - offset.y;
    offset = {
      x: clamp(x, (area?.left ?? 0) - left, (area?.right ?? window.innerWidth) - rect.width - left),
      y: clamp(y, (area?.top ?? 0) - top, (area?.bottom ?? window.innerHeight) - rect.height - top),
    };
    panel.style.setProperty("--dialog-dx", offset.x + "px");
    panel.style.setProperty("--dialog-dy", offset.y + "px");
  }
  function fit() { move(preferred.x, preferred.y); }
  function watch() {
    if (observer) return;
    panel.style.setProperty("--dialog-dx", "0px");
    panel.style.setProperty("--dialog-dy", "0px");
    panel.dataset.movedDialog = "";
    observer = new ResizeObserver(fit);
    observer.observe(panel);
    if (bounds) observer.observe(bounds);
    window.addEventListener("resize", fit);
    panel.addEventListener("animationend", afterOpen);
  }
  // 入场动画的位移会改变测到的边界，动画结束后再贴合一次。
  function afterOpen(event: AnimationEvent) { if (event.target === panel) fit(); }
  function end(event?: PointerEvent) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const { id, handle, moved } = drag;
    drag = undefined;
    if (moved) saveDialogOffset(key, preferred);
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    window.removeEventListener("blur", cancel);
  }
  function cancel() { end(); }
  function reset() {
    cancel();
    observer?.disconnect();
    observer = undefined;
    window.removeEventListener("resize", fit);
    panel.removeEventListener("animationend", afterOpen);
    offset = { x: 0, y: 0 };
    panel.style.removeProperty("--dialog-dx");
    panel.style.removeProperty("--dialog-dy");
    delete panel.dataset.movedDialog;
  }
  function grip(event: MouseEvent) {
    const target = event.target;
    if (!(target instanceof Element) || target.closest("[data-movable-dialog]") !== panel) return;
    if (target.closest('button, input, select, textarea, label, a, summary, [contenteditable=true], [draggable=true], [role=button], [role=tab], [role=separator], [role=slider], [data-no-drag]')) return;
    for (let el: Element | null = target; el && el !== panel; el = el.parentElement) {
      if (el.matches("[data-dialog-grip], .tool-update-dialog .version-list > .version-flex:first-child, .outcome-fallback .outcome-heading, .unity-quick-popover .unity-quick-head") ||
        (el.parentElement === panel && el.matches("header, .modal-title, .modal-head, h2"))) return el;
    }
  }
  function down(event: PointerEvent) {
    if (drag && !drag.handle.isConnected) cancel();
    if (event.defaultPrevented || event.button !== 0 || !event.isPrimary || drag) return;
    const handle = grip(event);
    if (!handle) return;
    event.preventDefault();
    // Native dialogs use clicks on the dialog element itself to dismiss their backdrop.
    handle.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX - offset.x, y: event.clientY - offset.y, handle };
    window.addEventListener("blur", cancel);
  }
  function track(event: PointerEvent) {
    if (event.pointerId !== drag?.id) return;
    watch();
    move(event.clientX - drag.x, event.clientY - drag.y);
    preferred = offset;
    drag.moved = true;
  }
  function restore(event: MouseEvent) {
    if (!grip(event)) return;
    reset();
    preferred = offset;
    saveDialogOffset(key, preferred);
    nativeSize?.reset();
  }
  // A native dialog or popover can be hidden when its ref attaches. ResizeObserver
  // applies the saved offset again once its first visible layout is available.
  if (preferred.x || preferred.y) { watch(); fit(); }
  panel.addEventListener("pointerdown", down);
  panel.addEventListener("pointermove", track);
  panel.addEventListener("pointerup", end);
  panel.addEventListener("pointercancel", end);
  panel.addEventListener("lostpointercapture", end);
  panel.addEventListener("dblclick", restore);
  panel.addEventListener("close", cancel);
  return () => {
    reset();
    nativeSize?.detach();
    delete panel.dataset.movableDialog;
    panel.removeEventListener("pointerdown", down);
    panel.removeEventListener("pointermove", track);
    panel.removeEventListener("pointerup", end);
    panel.removeEventListener("pointercancel", end);
    panel.removeEventListener("lostpointercapture", end);
    panel.removeEventListener("dblclick", restore);
    panel.removeEventListener("close", cancel);
  };
}
