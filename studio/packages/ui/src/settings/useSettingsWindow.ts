import { useCallback, useEffect, useRef, useState } from "react";
import { GORILLA_SETTINGS_PAGE, OPEN_GORILLA_SETTINGS, gorillaTargetAvailable, type GorillaSettingsTarget } from "../platforms/gorilla/navigation.js";
import { workbenchEntries } from "../shell/entries.js";
import { transitionOut } from "../shell/motion.js";
import { PAGES, isPluginSettingsPage, pageAvailable, type SettingsAvailability, type SettingsTargetPage } from "./catalog.js";
import { OPEN_SETTINGS_EVENT } from "./navigation.js";

interface SettingsTarget {
  page?: SettingsTargetPage;
  routingId?: string;
  botId?: string;
  worktreeProject?: string;
  gorilla?: GorillaSettingsTarget;
}

/** A later navigation supersedes outstanding connection callbacks and closing animations. */
export function useSettingsWindow(settings: SettingsAvailability | null) {
  const latest = useRef(settings);
  latest.current = settings;
  const [current, setCurrent] = useState<(SettingsTarget & { key: number }) | null>(null);
  const active = useRef<SettingsTarget | null>(null);
  const sequence = useRef(0);
  const open = useCallback((target: SettingsTarget = {}) => {
    if (target.gorilla && latest.current && !gorillaTargetAvailable(workbenchEntries(latest.current), target.gorilla)) {
      target.gorilla.onCancel?.();
      return;
    }
    if (target.page && latest.current && !pageAvailable(target.page, latest.current)) {
      if (isPluginSettingsPage(target.page)) target = { page: "plugins" };
      else {
        target.gorilla?.onCancel?.();
        return;
      }
    }
    const previous = active.current;
    active.current = target;
    setCurrent({ ...target, key: ++sequence.current });
    if (previous?.gorilla && previous.gorilla !== target.gorilla) previous.gorilla.onCancel?.();
  }, []);
  const dismiss = useCallback(() => {
    const previous = active.current;
    active.current = null;
    setCurrent(null);
    previous?.gorilla?.onCancel?.();
  }, []);
  useEffect(() => {
    const { page, gorilla } = active.current ?? {};
    // SettingsDialog falls back in place when a plugin page disappears.
    if (gorilla && settings && !gorillaTargetAvailable(workbenchEntries(settings), gorilla)) dismiss();
    else if (page && settings && !isPluginSettingsPage(page) && !pageAvailable(page, settings)) dismiss();
  }, [settings, dismiss]);
  useEffect(() => {
    const onPage = (e: Event) => {
      const id = (e as CustomEvent<unknown>).detail;
      if (id === "internal-plugins" || id === "external-plugins") return open({ page: id });
      const page = PAGES.find(p => p.id === id);
      if (page) open({ page: page.id });
    };
    const onPlatform = (e: Event) => open({ page: GORILLA_SETTINGS_PAGE.id, gorilla: (e as CustomEvent<GorillaSettingsTarget>).detail });
    window.addEventListener(OPEN_SETTINGS_EVENT, onPage);
    window.addEventListener(OPEN_GORILLA_SETTINGS, onPlatform);
    return () => {
      window.removeEventListener(OPEN_SETTINGS_EVENT, onPage);
      window.removeEventListener(OPEN_GORILLA_SETTINGS, onPlatform);
    };
  }, [open]);
  const dialog = current && {
    page: current.page,
    startRoutingId: current.routingId,
    startBotId: current.botId,
    startWorktreeProject: current.worktreeProject,
    gorillaTarget: current.gorilla,
    onClose: () => {
      if (sequence.current !== current.key || !active.current) return;
      const previous = active.current;
      active.current = null;
      previous.gorilla?.onCancel?.();
      transitionOut("wb-settings", () => {
        if (sequence.current === current.key) setCurrent(null);
      });
    },
    onGorillaConnected: ((status) => {
      if (current.key !== sequence.current || !active.current || !status.robot || !current.gorilla?.onConnected
        || !gorillaTargetAvailable(workbenchEntries(latest.current), current.gorilla)) return;
      active.current = null;
      setCurrent(null);
      current.gorilla.onConnected(status);
    }) satisfies NonNullable<GorillaSettingsTarget["onConnected"]>,
  };
  return { current, dialog, open, dismiss };
}
