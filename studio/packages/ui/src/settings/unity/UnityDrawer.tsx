import { useMovableRef } from "../../lib/dialogMove.js";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/**
 * Centered standalone floating panel for Unity details (wide Scheme 2 run inspector, or medium
 * resource/process metrics view). Captures Escape before SettingsDialog closes.
 */
export function UnityDrawer({ title, subtitle, ariaLabel, variant = "modal", onClose, children }: {
  title?: string;
  subtitle?: string;
  ariaLabel?: string;
  variant?: "modal" | "wide";
  onClose(): void;
  children: ReactNode;
}) {
  const headingId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const movableRef = useMovableRef(panelRef);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only close this panel if no higher modal (like ConfirmDialog or fullscreen image zoom) is above it.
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
  const frameless = variant === "wide" && !title;

  return createPortal(
    <div className="uv-drawer-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <aside
        ref={movableRef}
        className={`uv-drawer-panel${variant === "wide" ? " is-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={frameless ? undefined : headingId}
        aria-label={frameless ? (ariaLabel || "Unity 验收详情") : undefined}
        tabIndex={-1}
        data-testid="unity-drawer"
      >
        {!frameless && (
          <header className="uv-drawer-head">
            <div className="uv-drawer-titles">
              <h3 id={headingId}>{title}</h3>
              {subtitle && <span className="uv-hint">{subtitle}</span>}
            </div>
            <button type="button" className="uv-drawer-close" onClick={onClose} aria-label="关闭详情" title="关闭详情">
              <X size={16} aria-hidden="true" />
            </button>
          </header>
        )}
        <div className={frameless ? "uv-drawer-wide-body" : "uv-drawer-body"}>{children}</div>
      </aside>
    </div>,
    document.body,
  );
}
