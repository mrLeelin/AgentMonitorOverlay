import type { ReactNode } from "react";

/**
 * 设置行 (SettingField): supports both the classic aligned row and the grouped card layout (left title + description,
 * right control; or stacked for wide/visual controls such as scale segments, theme cards, and path inputs).
 */
export function SettingField({ label, htmlFor, hint, badge, stack, testId, children }: {
  label: ReactNode;
  /** The id of the select or text field: the label then names it (getByLabel finds it, a click focuses it). */
  htmlFor?: string;
  hint?: ReactNode;
  /** Compact pill shown beside the label (e.g. 仅 Claude, 快捷键提示). */
  badge?: ReactNode;
  /** Put the control full-width below the label + description (cards, 5-step scale bar, path rows). */
  stack?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={`setting-field${stack ? " is-stack" : ""}`} data-testid={testId}>
      <div className="setting-field-info">
        <div className="setting-field-label-row">
          {htmlFor ? <label className="setting-field-label" htmlFor={htmlFor}>{label}</label> : <span className="setting-field-label">{label}</span>}
          {badge}
        </div>
        {hint && <span className="settings-hint">{hint}</span>}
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
