import { useEffect, useState, useSyncExternalStore } from "react";

// 苹果方向 (2026-12-11): a side column folds to its icon strip on its own when the window is narrow (the left column
// under 1000px, the task hub under 1240px), never vanishing. Opened by hand while narrow, it stays open until the
// window is wide again; the stored choice (folded or not) is the person's and is not changed by the width.

function narrowQuery(px: number): MediaQueryList {
  return window.matchMedia(`(max-width: ${px - 0.02}px)`);
}

/** Whether the window is narrower than `px` (CSS px). */
export function useNarrowerThan(px: number): boolean {
  return useSyncExternalStore(
    (notify) => {
      const media = narrowQuery(px);
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    () => narrowQuery(px).matches,
  );
}

/**
 * The column's fold given the person's stored choice and the window width: folded when chosen, or when the window is
 * narrower than `px` and it was not opened by hand since. `chose(folded)` records a choice made by hand (call it with
 * the stored setter).
 */
export function useWidthFold(chosenFolded: boolean, px: number): [folded: boolean, chose: (folded: boolean) => void] {
  const narrow = useNarrowerThan(px);
  const [openedNarrow, setOpenedNarrow] = useState(false);
  useEffect(() => {
    if (!narrow) setOpenedNarrow(false);
  }, [narrow]);
  return [chosenFolded || (narrow && !openedNarrow), (folded) => setOpenedNarrow(narrow && !folded)];
}
