import { useId, useRef, useState, type Ref } from "react";
import { EXECUTION_HINTS, EXECUTION_LABELS, type ExecutionMode, type TaskExecutionMode } from "@amo-studio/protocol";
import { taskModes } from "./executionDisplay.js";
import { IconShield } from "./icons.js";
import "./permission-picker.css";

type Props = {
  label: string;
  value?: ExecutionMode;
  disabled?: boolean;
  available?(mode: TaskExecutionMode): boolean;
  onChange(mode: TaskExecutionMode): void;
};

export function PermissionSegments({ label, value, disabled, available, onChange }: Props) {
  return <div className="permission-segments" role="radiogroup" aria-label={label}
    onKeyDown={e => {
      if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      if (!options.length) return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
      options[(options.indexOf(e.target as HTMLButtonElement) + step + options.length) % options.length]?.focus();
    }}>
    {taskModes.map(mode => {
      const allowed = !available || available(mode);
      return <button key={mode} type="button" role="radio" aria-checked={mode === value}
        disabled={disabled || !allowed} title={allowed ? EXECUTION_HINTS[mode] : "当前渠道或任务限制不支持此权限"}
        onClick={() => onChange(mode)}>{EXECUTION_LABELS[mode]}</button>;
    })}
  </div>;
}

// Use the same top-layer positioning as the effort picker, including inside a new-session popover.
export function ComposerPermission({ text, title, testId, trigger, onOpen, risky, hint, ...props }: Props & {
  text: string; title?: string; testId: string; trigger?: Ref<HTMLButtonElement>; onOpen?(): void; risky?: boolean; hint?: string;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <button className="seg-btn composer-permission" type="button" ref={trigger} popoverTarget={id}
      aria-expanded={open} aria-controls={id} aria-haspopup="dialog" disabled={props.disabled}
      title={title ?? "选择执行权限"} data-testid={testId} data-risky={risky || undefined}>
      <IconShield /><span>{text}</span>
    </button>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-label="选择执行权限" className="permission-popup"
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          panel.current?.hidePopover();
        }
      }}
      onToggle={event => {
        setOpen(event.newState === "open");
        if (event.newState === "open") {
          onOpen?.();
          const root = event.currentTarget;
          (root.querySelector<HTMLButtonElement>('button[aria-checked="true"]:enabled') ??
            root.querySelector<HTMLButtonElement>("button:enabled"))?.focus({ preventScroll: true });
        }
      }}>
      {hint && <div className="permission-hint">{hint}</div>}
      <PermissionSegments {...props} onChange={mode => {
        panel.current?.hidePopover();
        if (props.value !== mode) props.onChange(mode);
      }} />
    </div>
  </>;
}
