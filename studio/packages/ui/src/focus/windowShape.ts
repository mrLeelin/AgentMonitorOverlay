import { useEffect, useLayoutEffect, useRef } from "react";
import { shapeRects } from "./attention.js";

// Focus window shape (stage 16 split out of FocusApp.tsx).

/**
 * Tells the main process which parts of the window are Focus — the panel, the robot, the settings box — so clicks
 * anywhere else go to the windows below. Sent when their boxes change.
 */
export function useWindowShape() {
  const last = useRef("");
  const send = useRef(() => {});
  send.current = () => {
    const boxes = [...document.querySelectorAll<HTMLElement>(".focus-panel, .pixel-bot, .focus-pop")].map((el) => el.getBoundingClientRect());
    const rects = shapeRects(boxes, { width: window.innerWidth, height: window.innerHeight });
    // Windows can ask about activation before the page receives the press. Give the shell the handle and its button exclusions.
    const handle = document.querySelector("[data-focus-drag]");
    const dragRects = handle ? [handle, ...handle.querySelectorAll("button")].map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }) : [];
    const key = JSON.stringify([rects, dragRects]);
    if (!rects.length || key === last.current) return;
    last.current = key;
    window.amo?.focus?.setShape?.(rects, dragRects);
  };
  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    observer.current = new ResizeObserver(() => send.current());
    const onResize = () => send.current();
    window.addEventListener("resize", onResize);
    return () => {
      observer.current?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, []);
  // After every render: watch the parts there are now, and send their boxes if they moved.
  useLayoutEffect(() => {
    for (const el of document.querySelectorAll(".focus-panel, .pixel-bot, .focus-pop, [data-focus-drag], [data-focus-drag] button")) observer.current?.observe(el);
    send.current();
    // Once the robot's pop-in (a scale animation, which no observer sees) is over.
    const t = setTimeout(() => send.current(), 300);
    return () => clearTimeout(t);
  });
}
