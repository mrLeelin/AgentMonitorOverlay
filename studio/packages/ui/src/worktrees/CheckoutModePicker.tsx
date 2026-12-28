import { useId } from "react";
import type { WorktreeCheckoutMode } from "@amo-studio/protocol";
import "./checkoutMode.css";

export const checkoutLabel = (mode: WorktreeCheckoutMode) => mode === "sparse" ? "按需检出" : "完整检出";

export function checkoutHint(choice: WorktreeCheckoutMode | undefined, project: WorktreeCheckoutMode | undefined, global: WorktreeCheckoutMode, order = false) {
  if (choice) return (order ? "本单" : "本次") + "使用" + checkoutLabel(choice);
  return (project ? "项目默认" : "全局默认") + "为" + checkoutLabel(project ?? global);
}

/** Keep inheritance distinct from choosing the mode which happens to be the default today. */
export function CheckoutModePicker({ label, inherit, value, onChange, disabled }: {
  label: string;
  inherit?: "跟随全局" | "跟随设置";
  value?: WorktreeCheckoutMode;
  onChange(value: WorktreeCheckoutMode | undefined): void;
  disabled?: boolean;
}) {
  const name = useId();
  return <div role="radiogroup" className="checkout-modes" aria-label={label}>
    {([undefined, "full", "sparse"] as const).map(mode => mode || inherit ? (
      <label key={mode ?? "inherit"}>
        <input type="radio" name={name} value={mode ?? "inherit"} checked={value === mode} disabled={disabled} onChange={() => onChange(mode)} />
        <span>{mode ? checkoutLabel(mode) : inherit}</span>
      </label>
    ) : null)}
  </div>;
}
