import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";

function motionEnabled() {
  return window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
}

/** Only capture the outgoing page. Capturing the new one too makes its resize handles and buttons
 * unavailable to hit testing until Chromium releases the snapshot. */
export function transitionOut(type: "wb-page" | "wb-settings" | "wb-quick", update: () => void) {
  if (!motionEnabled() || !document.startViewTransition || document.hidden) return update();
  const transition = document.startViewTransition({
    types: [type],
    update() {
      transition.types.delete(type);
      flushSync(update);
    },
  });
  // A second navigation can skip this animation. Its update still runs in order.
  void transition.ready.catch(() => {});
}

/** Keep the same DOM, scroll position and focus when switching content inside a page. */
export function useContentFade(key: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef(key);
  useLayoutEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    if (!motionEnabled()) return;
    const animation = ref.current?.animate({ opacity: [0.45, 1] }, { duration: 150, easing: "ease-out" });
    return () => animation?.cancel();
  }, [key]);
  return ref;
}
