import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { gorillaBoardSource, type GorillaCardSelection, type ModelProfile, type Workspace } from "@amo-studio/protocol";
import type { Scope } from "../board/Board.js";
import { call, type HostLink, type TeamBoardRegion } from "../host/client.js";
import { GorillaSettingsDialog } from "./GorillaSettingsDialog.js";
import { PlaneBotIntakeDialog } from "./PlaneBot.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import "./gorilla-board.css";

type Target = { projectId?: string; itemId?: string };
type SessionState = "loading" | "ready" | "login" | "unavailable";
type CardIntake = { card: GorillaCardSelection; robot: { id: string; name: string } };

export function NativeGorillaBoard({ link, scope, workspaces, profiles, target, onOpen }: {
  link: HostLink; scope: Scope; workspaces: readonly Workspace[]; profiles: readonly ModelProfile[]; target: Target;
  onOpen(taskId: string, sessionId: string | undefined, projectId: string, itemId: string): void;
}) {
  const api = window.amo?.teamGorilla;
  const region = useRef<HTMLDivElement>(null);
  const [id] = useState(() => crypto.randomUUID());
  const [session, setSession] = useState<SessionState>(api ? "loading" : "unavailable");
  const [loaded, setLoaded] = useState(false);
  const [check, setCheck] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingCard, setPendingCard] = useState<GorillaCardSelection | null>(null);
  const [cardIntake, setCardIntake] = useState<CardIntake | null>(null);
  const [cardError, setCardError] = useState("");
  const [openingLogin, setOpeningLogin] = useState(false);
  const dispatchSeq = useRef(0);
  const busy = session === "loading" || (session === "ready" && !loaded);
  const localProjects = workspaces.filter((entry) => !entry.archivedAt && !entry.builtin);
  const scopeProjectId = scope.kind === "workspace" && localProjects.some((entry) => entry.id === scope.id) ? scope.id : undefined;

  useEffect(() => {
    if (!api) return;
    let live = true;
    setLoaded(false);
    setSession("loading");
    void api.checkSession().then((result) => { if (live) setSession(result); }, () => { if (live) setSession("unavailable"); });
    return () => { live = false; };
  }, [api, check]);

  useEffect(() => api?.onSignInClosed(() => { setOpeningLogin(false); setCheck((n) => n + 1); }), [api]);
  useEffect(() => api?.onHelp(() => { void window.amo?.openExternal?.("https://workbench.dxx.cn/ai/api/board/files/BOARD.md").catch(() => undefined); }), [api]);
  useEffect(() => api?.onCardDispatch((reported, card) => {
    if (reported !== id) return;
    const seq = ++dispatchSeq.current;
    setCardError("");
    void call(link, "GET /api/team-board/gorilla/status").then((status) => {
      if (seq !== dispatchSeq.current) return;
      if (status.robot) {
        setPendingCard(null);
        setSettingsOpen(false);
        setCardIntake({ card, robot: status.robot });
      } else {
        setCardIntake(null);
        setPendingCard(card);
        setSettingsOpen(true);
      }
    }, (cause) => {
      if (seq === dispatchSeq.current) setCardError(teamBoardMessage(cause));
    });
  }), [api, id, link]);
  useEffect(() => api?.onCardError((reported, error) => { if (reported === id) setCardError(error); }), [api, id]);

  useLayoutEffect(() => {
    const node = region.current;
    if (!node || !api || session !== "ready") return;
    let live = true;
    let ready = false;
    let lastFrame = "";
    const scheme = () => getComputedStyle(document.documentElement).colorScheme === "dark" ? "dark" : "light";
    const frame = (): TeamBoardRegion => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    const resize = () => {
      if (!live || !ready) return;
      const box = node.getBoundingClientRect();
      const blocked = [...document.querySelectorAll(".modal-backdrop, .ctx-menu, :popover-open")].some((overlay) => {
        const other = overlay.getBoundingClientRect();
        return other.width > 0 && other.height > 0 && box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
      });
      const theme = scheme();
      const value = JSON.stringify([box.x, box.y, box.width, box.height, !blocked, theme]);
      if (value === lastFrame) return;
      lastFrame = value;
      api.position(id, frame(), !blocked, theme);
    };
    const failed = () => { if (live) { api.hide(id); setSession("unavailable"); } };
    const offError = api.onViewError((reported) => { if (reported === id) failed(); });
    const observer = new ResizeObserver(resize);
    const overlayObserver = new MutationObserver(resize);
    const appearance = new MutationObserver(resize);
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    observer.observe(node);
    overlayObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "hidden"] });
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    systemTheme.addEventListener("change", resize);
    window.addEventListener("resize", resize);
    document.addEventListener("toggle", resize, true);
    const offScale = window.amo?.uiScale?.onChange(resize);
    void api.show(id, { projectId: target.projectId, itemId: target.itemId }, frame(), scheme()).then((result) => {
      if (!live) return;
      if (!result) { failed(); return; }
      ready = true;
      setLoaded(true);
      resize();
    }, failed);
    return () => {
      live = false;
      observer.disconnect(); overlayObserver.disconnect(); appearance.disconnect(); offError(); offScale?.();
      systemTheme.removeEventListener("change", resize);
      window.removeEventListener("resize", resize);
      document.removeEventListener("toggle", resize, true);
      api.hide(id);
    };
  }, [api, id, session, target.projectId, target.itemId]);

  const openLogin = async () => {
    if (!api) return;
    setOpeningLogin(true);
    try { await api.signIn(); }
    catch { setOpeningLogin(false); setSession("unavailable"); }
  };

  return (
    <section className="tb-panel gorilla-board" aria-label="猩球办公团队任务" id="studio-team-board">
      <header className="tb-between tb-head">
        <h2>猩球办公项目看板</h2>
        <div className="tb-row gorilla-actions">
          <button type="button" className="tb-button" onClick={() => { setPendingCard(null); setSettingsOpen(true); }}>团队任务设置</button>
          {api && <button type="button" className="tb-button" onClick={() => { if (loaded && session === "ready") api.reload(id); setCheck((n) => n + 1); }}>刷新</button>}
        </div>
      </header>
      {busy && <p role="status">正在打开猩球办公…</p>}
      {session === "login" && (
        <div className="gorilla-connect">
          <p>登录猩球办公后，可在这里拖动任务、编辑原单和指派负责人。</p>
          <button type="button" className="tb-button tb-primary" disabled={openingLogin} onClick={() => void openLogin()}>
            {openingLogin ? "请在登录窗口继续" : "登录猩球办公"}
          </button>
        </div>
      )}
      {session === "unavailable" && (
        <p className="tb-error" role="alert">
          {api ? "猩球办公页面暂时无法打开，请刷新重试。" : "请在 AMO Studio 桌面客户端打开猩球办公看板。"}
        </p>
      )}
      {cardError && <p className="tb-error" role="alert">{cardError}</p>}
      {session === "ready" && <div ref={region} className="gorilla-native-region" aria-label="猩球办公原生页面" />}

      {settingsOpen && (
        <GorillaSettingsDialog
          link={link}
          pendingCard={pendingCard ?? undefined}
          onClose={() => {
            setSettingsOpen(false);
            if (pendingCard) {
              setPendingCard(null);
              api?.clearCard?.(id);
            }
          }}
          onConnected={(next) => {
            if (pendingCard && next.robot) {
              const card = pendingCard;
              setPendingCard(null);
              setSettingsOpen(false);
              setCardIntake({ card, robot: next.robot });
            }
          }}
        />
      )}

      {cardIntake && (
        <PlaneBotIntakeDialog
          key={`${cardIntake.card.projectId}:${cardIntake.card.itemId}`}
          link={link}
          item={{ id: cardIntake.card.itemId, number: cardIntake.card.key, title: cardIntake.card.title }}
          source={gorillaBoardSource(cardIntake.card.projectId)}
          viewerId={cardIntake.robot.id}
          projects={localProjects}
          profiles={profiles}
          projectId={scopeProjectId}
          beforeStart={async ({ botId, workspaceId, useWorktree, startBranch }) => {
            const checkResult = await call(link, "POST /api/team-board/gorilla/cards/:itemId/validate", { itemId: cardIntake.card.itemId }, {
              projectId: cardIntake.card.projectId,
              robotId: cardIntake.robot.id,
              botId,
              workspaceId,
              useWorktree,
              ...(startBranch ? { startBranch } : {}),
            });
            if (!checkResult.existing && checkResult.needsAssign) {
              if (!window.amo?.teamGorilla) throw new Error("请在 AMO Studio 桌面客户端派工。");
              await window.amo.teamGorilla.assignCard(cardIntake.card.itemId, cardIntake.robot.id);
              api?.reload(id);
            }
          }}
          onOpen={(taskId, sessionId) => {
            const { projectId, itemId } = cardIntake.card;
            setCardIntake(null);
            api?.clearCard?.(id);
            onOpen(taskId, sessionId, projectId, itemId);
          }}
          onClose={() => {
            setCardIntake(null);
            api?.clearCard?.(id);
          }}
        />
      )}
    </section>
  );
}
