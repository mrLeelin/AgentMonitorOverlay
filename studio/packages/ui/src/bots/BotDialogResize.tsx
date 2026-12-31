import type { ResizeEdge, useDialogSize } from "../lib/dialogSize.js";
import "./botActions.css";

const edges: readonly ResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "sw"];

export function BotDialogResize({ size, label, testId, reset = size.reset }: {
  size: ReturnType<typeof useDialogSize>; label: string; testId?: string; reset?(): void;
}) {
  return <>
    {edges.map(edge => (
      <div key={edge} className={`bot-action-resize bot-action-resize-${edge}`} data-active={size.resizing === edge || undefined}
        title="拖动调整弹窗大小 · 双击恢复默认" {...size.handleFor(edge)} onDoubleClick={reset} />
    ))}
    <button type="button" className="bot-action-grip" data-testid={testId} data-active={size.resizing === "se" || undefined}
      aria-label={label} title="拖动或按方向键调整大小，双击或按回车恢复默认"
      {...size.grip} onDoubleClick={reset} onClick={e => { if (e.detail === 0) reset(); }} />
  </>;
}
