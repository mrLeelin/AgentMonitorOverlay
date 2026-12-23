import { createContext, useContext, useEffect, useRef } from "react";

export interface TaskBarSource {
  name: string;
  taskId: string;
  label: string;
  title: string;
  expanded: boolean;
  onOpen(): void;
}

export const TaskBarSourceContext = createContext<((next: TaskBarSource | null) => void) | null>(null);

export function useTaskBarSource(entry: TaskBarSource | null) {
  const set = useContext(TaskBarSourceContext);
  const name = entry?.name;
  const taskId = entry?.taskId;
  const label = entry?.label;
  const title = entry?.title;
  const expanded = entry?.expanded;
  const onOpenRef = useRef(entry?.onOpen);
  onOpenRef.current = entry?.onOpen;
  useEffect(() => {
    if (!set) return;
    if (!taskId || !name || !label) { set(null); return; }
    set({ taskId, name, label, title: title ?? "", expanded: !!expanded, onOpen: () => onOpenRef.current?.() });
    return () => set(null);
  }, [set, taskId, name, label, title, expanded]);
}
