import type { ReactNode } from "react";

export type SettingIconTone = "cyan" | "cyan-solid" | "green" | "amber" | "red" | "purple" | "neutral";

/** Circular semantic icon badge used in setting rows and Bento KPI summary cards. */
export function SettingIconBadge({ icon, tone = "cyan", size = "md" }: {
  icon: ReactNode;
  tone?: SettingIconTone;
  size?: "sm" | "md" | "lg";
}) {
  return (
    <span className={`settings-icon-badge tone-${tone} size-${size}`} aria-hidden="true">
      {icon}
    </span>
  );
}

/**
 * 2-column Bento KPI summary grid at the top of key settings pages.
 */
export function SettingKpiGrid({ children, ariaLabel, testId }: {
  children: ReactNode;
  ariaLabel?: string;
  testId?: string;
}) {
  return (
    <div className="settings-kpi-grid" role="group" aria-label={ariaLabel} data-testid={testId}>
      {children}
    </div>
  );
}

/**
 * Bento KPI card: tinted circular icon badge + bold numeral/value + muted unit + secondary label.
 * Highlights with the active accent outline when `selected` is true.
 */
export function SettingKpiCard({ value, unit, label, icon, tone = "cyan", danger, selected, title, testId, onClick }: {
  value: ReactNode;
  unit?: ReactNode;
  label: ReactNode;
  icon: ReactNode;
  tone?: SettingIconTone;
  danger?: boolean;
  selected?: boolean;
  title?: string;
  testId?: string;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <SettingIconBadge icon={icon} tone={tone} size="lg" />
      <span className="settings-kpi-body">
        <span className="settings-kpi-value-row">
          <span className={`settings-kpi-value${danger ? " is-danger" : ""}`}>{value}</span>
          {unit != null && unit !== "" && <span className="settings-kpi-unit">{unit}</span>}
        </span>
        <span className="settings-kpi-label">{label}</span>
      </span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        className={`settings-kpi-card is-interactive${selected ? " is-selected" : ""}`}
        aria-pressed={selected}
        title={title}
        data-testid={testId}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }
  return (
    <div className={`settings-kpi-card${selected ? " is-selected" : ""}`} title={title} data-testid={testId}>
      {inner}
    </div>
  );
}

/**
 * 设置行 (SettingField): supports both the classic aligned row and the grouped card layout (left title + description,
 * right control; or stacked for wide/visual controls such as scale segments, theme cards, and path inputs).
 */
export function SettingField({ label, htmlFor, hint, badge, icon, iconTone = "cyan", stack, testId, children }: {
  label: ReactNode;
  /** The id of the select or text field: the label then names it (getByLabel finds it, a click focuses it). */
  htmlFor?: string;
  hint?: ReactNode;
  /** Compact pill shown beside the label (e.g. 仅 Claude, 快捷键提示). */
  badge?: ReactNode;
  /** Optional leading icon rendered inside a tinted circular badge. */
  icon?: ReactNode;
  iconTone?: SettingIconTone;
  /** Put the control full-width below the label + description (cards, 5-step scale bar, path rows). */
  stack?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={`setting-field${stack ? " is-stack" : ""}${icon ? " has-icon" : ""}`} data-setting-label={typeof label === "string" ? label : undefined} data-testid={testId}>
      <div className="setting-field-lead">
        {icon && <SettingIconBadge icon={icon} tone={iconTone} size="md" />}
        <div className="setting-field-info">
          <div className="setting-field-label-row">
            {htmlFor ? <label className="setting-field-label" htmlFor={htmlFor}>{label}</label> : <span className="setting-field-label">{label}</span>}
            {badge}
          </div>
          {hint && <span className="settings-hint">{hint}</span>}
        </div>
      </div>
      <div className="setting-field-control">
        {children}
      </div>
    </div>
  );
}

/**
 * The buttons acting on the rows above (保存, 测试连接…), aligned cleanly inside the card footer row;
 * what they mean and how it went (`below`) sits right underneath.
 */
export function SettingActions({ children, below }: { children: ReactNode; below?: ReactNode }) {
  return (
    <div className="setting-field setting-actions is-stack">
      <div className="setting-field-control">
        <div className="settings-row">{children}</div>
        {below}
      </div>
    </div>
  );
}

/**
 * Grouped settings card: muted group heading outside on top, rounded Surface-1 card container below.
 * Keeps `<section aria-label>` so existing landmark / region queries stay stable.
 */
export function SettingCard({ title, ariaLabel, extra, testId, children }: {
  title?: ReactNode;
  ariaLabel?: string;
  extra?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="settings-card-group" aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)} data-testid={testId}>
      {(title || extra) && (
        <div className="settings-card-head">
          {title && <span className="settings-heading">{title}</span>}
          {extra && <div className="settings-card-extra">{extra}</div>}
        </div>
      )}
      <div className="settings-card-body">{children}</div>
    </section>
  );
}

/**
 * Accessible toggle switch built on native `<input type="checkbox" role="switch">`:
 * 100% compatible with keyboard Space, label association, and Playwright `.check()` / `.uncheck()`.
 */
export function SettingSwitch({ id, checked, disabled, ariaLabel, testId, onChange }: {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  onChange(checked: boolean): void;
}) {
  return (
    <input
      id={id}
      type="checkbox"
      role="switch"
      className="settings-switch"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}
