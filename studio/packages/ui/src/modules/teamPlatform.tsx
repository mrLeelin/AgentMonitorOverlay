import { lazy, Suspense } from "react";
import type { ViewDef } from "../shell/views.js";
import { workbenchEntries } from "../shell/entries.js";
import { GORILLA_SETTINGS_PAGE, type GorillaSettingsTarget } from "../platforms/gorilla/navigation.js";
import type { ModuleSettingsContext } from "./registry.js";

declare module "../shell/views.js" {
  interface ModuleViews { team: { kind: "team"; gorillaProject?: string; gorillaItem?: string }; }
}
declare module "./registry.js" {
  interface ModuleTargets { gorilla: { target?: GorillaSettingsTarget; onConnected?: GorillaSettingsTarget["onConnected"] }; }
}

// Reading the settings catalog or building the tab list must not initialize a platform client.
const NativeGorillaBoard = lazy(() => import("../teamtasks/NativeGorillaBoard.js").then(m => ({ default: m.NativeGorillaBoard })));
const GorillaPlatformSettings = lazy(() => import("../platforms/gorilla/PlatformSettings.js").then(m => ({ default: m.GorillaPlatformSettings })));

export const teamBoardView: ViewDef<"team"> = {
  kind: "team", enabledBy: "teamTasksEnabled",
  render: (view, { link, scope, state, setView }) => (
    <Suspense fallback="正在加载团队任务…"><NativeGorillaBoard
      key={`${view.gorillaProject ?? ""}:${view.gorillaItem ?? ""}`}
      link={link}
      scope={scope}
      workspaces={state.workspaces}
      topics={state.topics}
      profiles={state.profiles}
      target={{ projectId: view.gorillaProject, itemId: view.gorillaItem }}
      onOpen={(taskId, sessionId, gorillaProject, gorillaItem) =>
        setView({ kind: "task", taskId, ...(sessionId ? { sessionId, created: true } : {}), back: { kind: "team", gorillaProject, gorillaItem } })
      }
    /></Suspense>
  ),
};

export const teamPlatform = {
  views: [teamBoardView],
  settings: [{
    ...GORILLA_SETTINGS_PAGE,
    render({ link, state, settings, currentSession, targets }: ModuleSettingsContext) {
      const { orders, chat, teamTasksEnabled } = workbenchEntries(settings);
      return <Suspense fallback="正在加载平台设置…"><GorillaPlatformSettings link={link} orders={orders} chatEnabled={chat} teamTasksEnabled={teamTasksEnabled}
        badgeSettings={settings?.teamBoardBadge} {...targets.gorilla} profiles={state.profiles} workspaces={state.workspaces} currentSession={currentSession} /></Suspense>;
    },
  }],
} as const;
