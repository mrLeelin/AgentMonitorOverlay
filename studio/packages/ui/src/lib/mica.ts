import { useEffect, useState } from "react";

// 云母 (苹果方向, 2026-12-11): on Windows 11 the workbench window sits over Mica, the system's material tinted by the
// desktop behind, and the left column lets it show through (styles/motion.css, :root[data-mica]). The shell decides
// whether Windows has it; elsewhere (and in older shells) this is all a no-op.

function mark(on: boolean): void {
  if (on) document.documentElement.dataset.mica = "";
  else delete document.documentElement.dataset.mica;
}

/** Marks the page while Mica is on, and keeps it in step when 设置 turns it on or off. */
export function followMica(): void {
  const api = window.amo?.mica;
  if (!api) return;
  void api.get().then(({ on }) => mark(on), () => undefined);
  api.onChange(mark);
}

/** For 设置: whether this machine has Mica, whether it is on, and how to turn it on or off. */
export function useMica(): { supported: boolean; on: boolean; set(on: boolean): void } {
  const [state, setState] = useState({ supported: false, on: false });
  useEffect(() => {
    const api = window.amo?.mica;
    if (!api) return;
    let alive = true;
    void api.get().then((s) => alive && setState(s), () => undefined);
    const off = api.onChange((on) => setState((s) => ({ ...s, on })));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return { ...state, set: (on) => { setState((s) => ({ ...s, on })); void window.amo?.mica?.set(on); } };
}
