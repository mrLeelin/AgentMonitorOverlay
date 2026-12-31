import { readStoredJson, writeStored, writeStoredJson } from "./stored.js";

type Offset = { x: number; y: number };

export function readDialogOffset(key: string): Offset {
  const value = readStoredJson("amo.dialog.offset." + key) as Offset | undefined;
  return value && Number.isFinite(value.x) && Number.isFinite(value.y) ? { x: value.x, y: value.y } : { x: 0, y: 0 };
}

export function saveDialogOffset(key: string, offset: Offset) {
  const name = "amo.dialog.offset." + key;
  if (offset.x || offset.y) writeStoredJson(name, offset);
  else writeStored(name, null);
}

// Chromium 的 CSS resize 把用户调整的轴写进内联样式。只记这些值，避免把内容撑高、
// 最大化或小窗口下的临时尺寸当成用户偏好。自绘抓手继续使用各自的尺寸记录。
export function rememberNativeSize(panel: HTMLElement, key: string) {
  if (!panel.matches(".plane-bot-intake, .plane-bot-review")) return;
  const name = "amo.dialog.size." + key;
  const saved = readStoredJson(name) as { width?: number; height?: number } | undefined;
  const style = panel.style;
  if (saved?.width && Number.isFinite(saved.width) && saved.width > 0) style.width = saved.width + "px";
  if (saved?.height && Number.isFinite(saved.height) && saved.height > 0) style.height = saved.height + "px";
  let { width, height } = style;
  let pending: number | undefined;
  function save() {
    window.clearTimeout(pending);
    pending = undefined;
    if (width || height) writeStoredJson(name, { width: parseFloat(width) || undefined, height: parseFloat(height) || undefined });
    else writeStored(name, null);
  }
  function changed() {
    if (width === style.width && height === style.height) return;
    ({ width, height } = style);
    window.clearTimeout(pending);
    pending = window.setTimeout(save, 120);
  }
  const observer = new MutationObserver(changed);
  observer.observe(panel, { attributes: true, attributeFilter: ["style"] });
  return {
    reset() {
      width = height = style.width = style.height = "";
      save();
    },
    detach() {
      observer.disconnect();
      changed();
      if (pending !== undefined) save();
      style.width = style.height = "";
    },
  };
}
