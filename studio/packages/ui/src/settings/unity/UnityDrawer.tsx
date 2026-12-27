import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/**
 * Right slide-over drawer for secondary Unity details (metrics trend, process tree, run diagnostics)
 * so the main Scheme A view stays calm and uncluttered. Captures Escape before SettingsDialog closes.
 */
export function UnityDrawer({ title, subtitle, onClose, children }: {
  title: string;
  subtitle?: string;
  onClose(): void;
  children: ReactNode;
}) {
  const headingId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only close this drawer if no higher modal (like ConfirmDialog) is sitting above it.
      const topAlert = document.querySelector(".confirm-backdrop");
      if (topAlert || document.querySelector(".uv-picture-dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="uv-drawer-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <aside
        ref={panelRef}
        className="uv-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        data-testid="unity-drawer"
      >
        <header className="uv-drawer-head">
          <div className="uv-drawer-titles">
            <h3 id={headingId}>{title}</h3>
            {subtitle && <span className="uv-hint">{subtitle}</span>}
          </div>
          <button type="button" className="uv-drawer-close" onClick={onClose} aria-label="关闭详情" title="关闭详情">
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="uv-drawer-body">{children}</div>
      </aside>
    </div>,
    document.body,
  );
}
