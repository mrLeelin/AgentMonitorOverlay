import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { GORILLA_GUIDE_URL, gorillaBoardSource, type GorillaCardBinding, type GorillaCardSelection, type ModelProfile, type Topic, type Workspace } from "@amo-studio/protocol";
import type { Scope } from "../board/Board.js";
import { call, type HostLink, type TeamBoardRegion } from "../host/client.js";
import { openGorillaSettings } from "../platforms/gorilla/navigation.js";
import { PlaneBotIntakeDialog } from "./PlaneBot.js";
import { GorillaTodoDialog } from "./GorillaTodoDialog.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import "../platforms/gorilla/board.css";

type Target = { projectId?: string; itemId?: string };
type SessionState = "loading" | "ready" | "login" | "unavailable";
type CardIntake = { card: GorillaCardSelection; robot: { id: string; name: string } };
type ActiveCard = { projectId: string; itemId: string };

const BINDING_STATUS: Record<GorillaCardBinding["column"], string> = {
  todo: "待办",
  doing: "进行中",
  review: "待审阅",
  done: "已完成",
};

function bindingStateLabel(binding: GorillaCardBinding): string {
  return binding.archivedAt ? "已归档" : (BINDING_STATUS[binding.column] ?? binding.column);
}

function bindingScopeLabel(binding: GorillaCardBinding): string {
  return binding.kind === "bot" && binding.botName ? `${binding.botName} · ${binding.scopeName}` : binding.scopeName;
}

export function NativeGorillaBoard({ link, scope, workspaces, topics, profiles, target, onOpen }: {
  link: HostLink; scope: Scope; workspaces: readonly Workspace[]; topics: readonly Topic[]; profiles: readonly ModelProfile[]; target: Target;
  onOpen(taskId: string, sessionId: string | undefined, projectId: string, itemId: string): void;
}) {
  const api = window.amo?.teamGorilla;
  const region = useRef<HTMLDivElement>(null);
  const visibilityTarget = useRef<HTMLDivElement>(null);
  const [id] = useState(() => crypto.randomUUID());
  const [session, setSession] = useState<SessionState>(api ? "loading" : "unavailable");
  const [loaded, setLoaded] = useState(false);
  const [check, setCheck] = useState(0);
  const [cardIntake, setCardIntake] = useState<CardIntake | null>(null);
  const [todo, setTodo] = useState<GorillaCardSelection | null>(null);
  const [cardError, setCardError] = useState("");
  const [openingLogin, setOpeningLogin] = useState(false);
  const [bindings, setBindings] = useState<Record<string, GorillaCardBinding[]>>({});
  const [activeCard, setActiveCard] = useState<ActiveCard | null>(() =>
    target.projectId && target.itemId ? { projectId: target.projectId, itemId: target.itemId } : null,
  );
  const dispatchSeq = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; dispatchSeq.current += 1; };
  }, []);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const busy = session === "loading" || (session === "ready" && !loaded);
  const localProjects = workspaces.filter((entry) => !entry.archivedAt && !entry.builtin);
  const scopeProjectId = scope.kind === "workspace" && localProjects.some((entry) => entry.id === scope.id) ? scope.id : undefined;

  const refreshBindings = useCallback(() => {
    void call(link, "GET /api/team-board/gorilla/links").then((next) => {
      if (!mounted.current) return;
      setBindings(next);
      api?.setBindings?.(id, next);
    }, () => undefined);
  }, [api, id, link]);

  useEffect(() => {
    if (session === "ready") refreshBindings();
  }, [refreshBindings, session]);

  useEffect(() => {
    if (session !== "ready") return;
    api?.setBindings?.(id, bindings);
  }, [api, bindings, id, session]);

  useEffect(() => api?.onOpenTask?.((reported, taskId, projectId, itemId) => {
    if (reported === id) onOpenRef.current(taskId, undefined, projectId, itemId);
  }), [api, id]);

  useEffect(() => api?.onActiveCard?.((reported, active) => {
    if (reported === id) setActiveCard(active);
  }), [api, id]);

  useEffect(() => {
    if (!api) return;
    let live = true;
    setLoaded(false);
    setSession("loading");
    void api.checkSession().then((result) => { if (live) setSession(result); }, () => { if (live) setSession("unavailable"); });
    return () => { live = false; };
  }, [api, check]);

  useEffect(() => api?.onSignInClosed(() => { setOpeningLogin(false); setCheck((n) => n + 1); }), [api]);
  useEffect(() => api?.onHelp(() => { void window.amo?.openExternal?.(GORILLA_GUIDE_URL).catch(() => undefined); }), [api]);
  useEffect(() => api?.onCardDispatch((reported, card, action) => {
    if (reported !== id) return;
    const seq = ++dispatchSeq.current;
    setCardError("");
    setTodo(action === "todo" ? card : null);
    if (action === "todo") { setCardIntake(null); return; }
    void call(link, "GET /api/team-board/gorilla/status").then((status) => {
      if (seq !== dispatchSeq.current) return;
      if (status.robot) {
        setCardIntake({ card, robot: status.robot });
      } else {
        setCardIntake(null);
        openGorillaSettings({ section: "board", pendingCard: card, onConnected: ({ robot }) => {
          if (seq === dispatchSeq.current && robot) setCardIntake({ card, robot });
        }, onCancel: () => { if (seq === dispatchSeq.current) api.clearCard?.(id); } });
      }
    }, (cause) => {
      if (seq === dispatchSeq.current) setCardError(teamBoardMessage(cause));
    });
  }), [api, id, link]);
  useEffect(() => api?.onCardError((reported, error) => { if (reported === id) setCardError(error); }), [api, id]);

  useLayoutEffect(() => {
    const node = region.current;
    const probe = visibilityTarget.current;
    if (!node || !probe || !api || session !== "ready") return;
    let live = true;
    let ready = false;
    let unobscured = false;
    let showing = false;
    let previewSeq = 0;
    let lastFrame = "";
    const scheme = () => getComputedStyle(document.documentElement).colorScheme === "dark" ? "dark" : "light";
    const frame = (): TeamBoardRegion => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    const resize = () => {
      if (!live || !ready) return;
      const box = node.getBoundingClientRect();
      // Standard menus and dialogs need to take input immediately, before Chromium's visibility callback.
      const visible = unobscured && ![...document.querySelectorAll(".modal-backdrop, .ctx-menu, :popover-open")].some((overlay) => {
        if (!overlay.checkVisibility({ visibilityProperty: true })) return false;
        const other = overlay.getBoundingClientRect();
        return other.width > 0 && other.height > 0 && box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
      });
      const theme = scheme();
      const value = JSON.stringify([box.x, box.y, box.width, box.height, visible, theme]);
      if (value === lastFrame) return;
      lastFrame = value;
      if (showing !== visible) {
        showing = visible;
        // Keep one frame in memory while covered. A late capture must not survive a reopen.
        const seq = ++previewSeq;
        if (showing) node.style.removeProperty("background-image");
        else void api.preview?.(id).then(image => {
          if (live && seq === previewSeq && image) node.style.backgroundImage = `url("${image}")`;
        }).catch(() => undefined);
      }
      api.position(id, frame(), visible, theme);
    };
    const failed = () => { if (live) { api.hide(id); setSession("unavailable"); } };
    const offError = api.onViewError((reported) => { if (reported === id) failed(); });
    const observer = new ResizeObserver(resize);
    // The native view always paints above HTML. Observe what Chromium actually paints over its
    // placeholder, including floating elements moved by CSS without any DOM mutations.
    const visibility = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1] as IntersectionObserverEntry & { isVisible?: boolean };
      unobscured = entry.isIntersecting && entry.isVisible !== false;
      resize();
    }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
    visibility.observe(probe);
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
      visibility.disconnect();
      node.style.removeProperty("background-image");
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
      <header className="tb-between tb-head gorilla-board-head">
        <h2>猩球办公项目看板</h2>
        <div className="tb-row gorilla-actions">
          <button type="button" className="btn-ghost small gorilla-head-btn" onClick={() => openGorillaSettings({ section: "board" })}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 4.5h3.5M9.5 4.5h4M2.5 11.5h6.5M12.5 11.5h1" />
              <circle cx="7.75" cy="4.5" r="1.75" />
              <circle cx="10.75" cy="11.5" r="1.75" />
            </svg>
            <span>团队任务设置</span>
          </button>
          {api && (
            <button type="button" className="btn-ghost small gorilla-head-btn" onClick={() => { if (loaded && session === "ready") api.reload(id); setCheck((n) => n + 1); }}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.5" />
                <path d="M13.3 2.7v2.6h-2.6" />
              </svg>
              <span>刷新</span>
            </button>
          )}
        </div>
      </header>
      {busy && <p className="gorilla-status" role="status">正在打开猩球办公…</p>}
      {session === "login" && (
        <div className="gorilla-connect">
          <p>登录猩球办公后，可在这里拖动任务、编辑原单和指派负责人。</p>
          <button type="button" className="btn-primary" disabled={openingLogin} onClick={() => void openLogin()}>
            {openingLogin ? "请在登录窗口继续" : "登录猩球办公"}
          </button>
        </div>
      )}
      {session === "unavailable" && (
        <p className="tb-error gorilla-board-error" role="alert">
          {api ? "猩球办公页面暂时无法打开，请刷新重试。" : "请在 AMO Studio 桌面客户端打开猩球办公看板。"}
        </p>
      )}
      {cardError && <p className="tb-error gorilla-board-error" role="alert">{cardError}</p>}
      {session === "ready" && activeCard && (() => {
        const activeBindings = bindings[activeCard.itemId] ?? [];
        const single = activeBindings.length === 1 ? activeBindings[0] : null;
        return (
          <div className="gorilla-link-bar" data-testid="gorilla-active-link-bar">
            <div className="gorilla-link-bar-info">
              {activeBindings.length === 0 && <span className="gorilla-link-bar-muted">当前打开的原单尚未绑定 AMO 本地任务</span>}
              {single && (
                <>
                  <span className="gorilla-link-bar-muted">已绑定本地任务：</span>
                  <strong className="gorilla-link-bar-title" title={single.title}>{bindingScopeLabel(single)} · {single.title}</strong>
                  <span className="gorilla-link-bar-status" data-tone={single.archivedAt ? "archived" : single.column}>{bindingStateLabel(single)}</span>
                </>
              )}
              {activeBindings.length > 1 && (
                <>
                  <span className="gorilla-link-bar-muted">已绑定 {activeBindings.length} 个本地任务：</span>
                  <div className="gorilla-link-bar-chips">
                    {activeBindings.map((binding) => (
                      <button
                        key={binding.taskId}
                        type="button"
                        className="gorilla-link-chip"
                        data-tone={binding.archivedAt ? "archived" : binding.column}
                        title={`打开本地任务：${binding.title}`}
                        onClick={() => onOpen(binding.taskId, undefined, activeCard.projectId, activeCard.itemId)}
                      >
                        <span>{bindingScopeLabel(binding)}（{bindingStateLabel(binding)}）</span>
                        <span aria-hidden="true">↗</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <div className="gorilla-link-bar-actions">
              {single && (
                <button type="button" className="btn-primary small" onClick={() => onOpen(single.taskId, undefined, activeCard.projectId, activeCard.itemId)}>
                  打开本地任务 ↗
                </button>
              )}
              {api?.dispatchCard && (
                <>
                  <button
                    type="button"
                    className={activeBindings.length === 0 ? "btn-primary small" : "btn-ghost small"}
                    onClick={() => api.dispatchCard?.(id, activeCard.itemId, "todo")}
                  >
                    {activeBindings.length === 0 ? "创建本地待办" : "+ 新增待办"}
                  </button>
                  {activeBindings.length === 0 && (
                    <button type="button" className="btn-ghost small" onClick={() => api.dispatchCard?.(id, activeCard.itemId, "dispatch")}>
                      交给 AMO Bot
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })()}
      {session === "ready" && <div ref={region} className="gorilla-native-region" aria-label="猩球办公原生页面"><div ref={visibilityTarget} className="gorilla-visibility" aria-hidden="true" /></div>}

      {todo && <GorillaTodoDialog link={link} card={todo} projects={localProjects} topics={topics} onClose={() => setTodo(null)}
        onOpen={(taskId) => {
          if (!mounted.current) return;
          refreshBindings();
          onOpen(taskId, undefined, todo.projectId, todo.itemId);
        }} />}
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
          beforeStart={async ({ botId, workspaceId, useWorktree, startBranch, checkoutMode, expectedDelivery }) => {
            const checkResult = await call(link, "POST /api/team-board/gorilla/cards/:itemId/validate", { itemId: cardIntake.card.itemId }, {
              projectId: cardIntake.card.projectId,
              robotId: cardIntake.robot.id,
              expectedDelivery,
              botId,
              workspaceId,
              useWorktree,
              ...(checkoutMode ? { checkoutMode } : {}),
              ...(startBranch ? { startBranch } : {}),
            });
            if (!mounted.current) throw new Error("团队任务入口已关闭。");
            if (!checkResult.existing && checkResult.needsAssign) {
              if (!window.amo?.teamGorilla) throw new Error("请在 AMO Studio 桌面客户端派工。");
              await window.amo.teamGorilla.assignCard(cardIntake.card.itemId, cardIntake.robot.id);
              if (mounted.current) api?.reload(id);
            }
          }}
          onOpen={(taskId, sessionId) => {
            if (!mounted.current) return;
            const { projectId, itemId } = cardIntake.card;
            setCardIntake(null);
            api?.clearCard?.(id);
            refreshBindings();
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
