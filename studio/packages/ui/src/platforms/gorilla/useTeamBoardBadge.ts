import { useEffect, useMemo, useRef, useState } from "react";
import { normalizeTeamBoardBadge, type TeamBoardBadgeSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";

export interface TeamBoardBadgeState {
  total: number;
  mine: number;
  robot: number;
}

export const TEAM_BOARD_BADGE_REFRESH_EVENT = "amo:team-board-badge-refresh";
const POLL_INTERVAL_MS = 60_000;
const FOCUS_DEBOUNCE_MS = 15_000;

export function notifyTeamBoardBadgeRefresh(): void {
  window.dispatchEvent(new Event(TEAM_BOARD_BADGE_REFRESH_EVENT));
}

export function useTeamBoardBadge(
  link: HostLink,
  { enabled, settings, teamOpen }: { enabled: boolean; settings?: TeamBoardBadgeSettings; teamOpen: boolean },
): TeamBoardBadgeState | null {
  const normalized = useMemo(() => normalizeTeamBoardBadge(settings), [settings]);
  const settingsKey = useMemo(() => JSON.stringify(normalized), [normalized]);
  const active = enabled && normalized.enabled && (normalized.includeMine || normalized.includeRobot);
  const [badge, setBadge] = useState<TeamBoardBadgeState | null>(null);
  const lastFetchedAt = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    const api = window.amo?.teamGorilla;
    if (!active || !api?.badgeSummary) {
      setBadge(null);
      return;
    }
    let live = true;
    const currentSettings = JSON.parse(settingsKey) as TeamBoardBadgeSettings;

    const refresh = async () => {
      if (!live || inFlight.current) return;
      inFlight.current = true;
      try {
        // 先检查猩球网页登录态，未登录时不触发 Host 的团队任务接口。
        const session = await api.checkSession();
        if (!live) return;
        if (session === "login") {
          lastFetchedAt.current = Date.now();
          setBadge(null);
          return;
        }
        if (session !== "ready") return;
        let robotId: string | null = null;
        if (currentSettings.includeRobot) {
          const status = await call(link, "GET /api/team-board/gorilla/status").catch(() => null);
          robotId = status?.robot?.id ?? null;
        }
        if (!live) return;
        const summary = await api.badgeSummary!({ settings: currentSettings, robotId });
        if (!live) return;
        lastFetchedAt.current = Date.now();
        if (summary.status === "ready") {
          setBadge({ total: summary.total, mine: summary.mine, robot: summary.robot });
        } else if (summary.status === "login") {
          setBadge(null);
        }
      } catch {
        // 静默忽略网络抖动，保留上一次角标，避免左栏闪烁。
      } finally {
        inFlight.current = false;
      }
    };

    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_INTERVAL_MS);
    const onFocusOrVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - lastFetchedAt.current >= FOCUS_DEBOUNCE_MS) {
        void refresh();
      }
    };
    const onExplicitRefresh = () => { void refresh(); };
    const offSignIn = api.onSignInClosed(() => { void refresh(); });
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    window.addEventListener(TEAM_BOARD_BADGE_REFRESH_EVENT, onExplicitRefresh);

    return () => {
      live = false;
      window.clearInterval(timer);
      offSignIn();
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      window.removeEventListener(TEAM_BOARD_BADGE_REFRESH_EVENT, onExplicitRefresh);
    };
  }, [active, link, settingsKey, teamOpen]);

  return active ? badge : null;
}
