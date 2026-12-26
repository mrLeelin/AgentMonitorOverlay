import { useCallback, useEffect, useRef, useState } from "react";
import type { GorillaChatStatus, GorillaRobotStatus, ModelProfile, Session, TeamBoardBadgeSettings, Workspace } from "@amo-studio/protocol";
import { IconAgent, IconPlan } from "../../chat/icons.js";
import type { HostLink } from "../../host/client.js";
import { teamBoardMessage } from "../../teamtasks/SharedTeamBoard.js";
import { BoardSettings } from "./BoardSettings.js";
import { IntakeSettings } from "./IntakeSettings.js";
import { ChatSettings, chatStateLabel } from "./ChatSettings.js";
import type { GorillaSettingsTarget } from "./navigation.js";
import "./platform-settings.css";

type PlatformSession = "checking" | "ready" | "login" | "unavailable";

function IconLock() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="9" rx="2.5" />
      <path d="M8 11V7.8a4 4 0 0 1 8 0V11" />
      <circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconWifiOff() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 8.82a15 15 0 0 1 4.17-2.65" />
      <path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76" />
      <path d="M5 12.86a10 10 0 0 1 5.17-2.69" />
      <path d="M16.85 11.25a10 10 0 0 1 2.22 1.68" />
      <path d="M8.5 16.43a5 5 0 0 1 7 0" />
      <line x1="2" y1="2" x2="22" y2="22" />
      <circle cx="12" cy="20" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconBoardFeature() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16M15 4v16" />
    </svg>
  );
}

function IconRobotFeature() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3v2.2" />
      <circle cx="10" cy="2.4" r="0.9" fill="currentColor" stroke="none" />
      <rect x="3.5" y="5.5" width="13" height="10" rx="2.5" />
      <circle cx="7.6" cy="10.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.4" cy="10.2" r="1" fill="currentColor" stroke="none" />
      <path d="M7.5 13h5" />
    </svg>
  );
}

function IconChatFeature() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 5v3.5M8 11.2h.01" />
    </svg>
  );
}

function IconLogin() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
      <polyline points="10 17 15 12 10 7" />
      <line x1="15" y1="12" x2="3" y2="12" />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

export function GorillaPlatformSettings({ link, orders, chatEnabled, teamTasksEnabled, badgeSettings, target, onConnected, profiles, workspaces, currentSession }: {
  link: HostLink;
  orders: boolean;
  chatEnabled: boolean;
  teamTasksEnabled: boolean;
  badgeSettings?: TeamBoardBadgeSettings;
  target?: GorillaSettingsTarget;
  onConnected?: GorillaSettingsTarget["onConnected"];
  profiles: readonly ModelProfile[];
  workspaces: readonly Workspace[];
  currentSession?: Session;
}) {
  const teamGorilla = window.amo?.teamGorilla;
  const [selectedSection, setSection] = useState(target?.section ?? "board");
  const section = selectedSection === "chat" && chatEnabled ? "chat" : "board";
  const [boardPage, setBoardPage] = useState<NonNullable<GorillaSettingsTarget["boardPage"]>>(target?.pendingCard ? "connection" : target?.boardPage ?? "connection");
  const [board, setBoard] = useState<GorillaRobotStatus>();
  const [chat, setChat] = useState<GorillaChatStatus>();
  // 桌面端统一先核验猩球办公登录态，未登录时全量拦截平台功能，避免子面板提前轮询报错（2026-12-16 用户定）。
  const [platformSession, setPlatformSession] = useState<PlatformSession>(teamGorilla ? "checking" : "ready");
  const [signingIn, setSigningIn] = useState(false);
  const [loginDismissed, setLoginDismissed] = useState(false);
  const [signInError, setSignInError] = useState("");
  const checkSeq = useRef(0);
  const signingInRef = useRef(false);

  useEffect(() => {
    if (!chatEnabled) {
      setSection("board");
      setChat(undefined);
    }
  }, [chatEnabled]);
  useEffect(() => {
    if (!orders) setBoardPage("connection");
  }, [orders]);

  const checkSession = useCallback(async (fromSignInClose = false) => {
    if (!teamGorilla) {
      setPlatformSession("ready");
      return;
    }
    const seq = ++checkSeq.current;
    if (!fromSignInClose) setPlatformSession("checking");
    setSignInError("");
    try {
      const result = await teamGorilla.checkSession();
      if (seq !== checkSeq.current) return;
      setPlatformSession(result);
      if (result === "ready") {
        setLoginDismissed(false);
      } else if (fromSignInClose && result === "login") {
        setLoginDismissed(true);
      }
    } catch {
      if (seq !== checkSeq.current) return;
      setPlatformSession("unavailable");
    } finally {
      if (fromSignInClose && seq === checkSeq.current) {
        signingInRef.current = false;
        setSigningIn(false);
      }
    }
  }, [teamGorilla]);

  useEffect(() => {
    if (!teamGorilla) return;
    void checkSession(false);
    const off = teamGorilla.onSignInClosed(() => {
      const wasSigningIn = signingInRef.current;
      void checkSession(wasSigningIn);
    });
    return () => {
      checkSeq.current += 1;
      off();
    };
  }, [teamGorilla, checkSession]);

  async function openSignIn() {
    if (!teamGorilla || signingInRef.current) return;
    signingInRef.current = true;
    setSigningIn(true);
    setLoginDismissed(false);
    setSignInError("");
    try {
      await teamGorilla.signIn();
    } catch (cause) {
      signingInRef.current = false;
      setSigningIn(false);
      setSignInError(teamBoardMessage(cause));
    }
  }

  const locked = platformSession !== "ready";
  const connectionPanel = <BoardSettings link={link} enabled={teamTasksEnabled} orders={orders}
    badgeSettings={badgeSettings} pendingCard={teamTasksEnabled ? target?.pendingCard : undefined} session={teamGorilla ? "ready" : undefined}
    onConnected={target?.pendingCard && !teamTasksEnabled ? undefined : onConnected} onStatus={setBoard} />;
  const statusBadge = platformSession === "checking"
    ? { tone: "loading", text: "检查登录中" }
    : platformSession === "unavailable"
      ? { tone: "error", text: "暂时无法连接" }
      : signingIn
        ? { tone: "warn", text: "等待登录" }
        : { tone: "warn", text: "未登录" };

  return <div className="gorilla-platform" data-testid="gorilla-platform-settings">
    <div className="gorilla-platform-head">
      <div className="gorilla-platform-title-wrap">
        <h3 className="gorilla-platform-title">猩球办公</h3>
        {locked && <span className="gorilla-gate-pill" data-state={statusBadge.tone}>{statusBadge.text}</span>}
      </div>
      {!locked && (
        <nav className="gorilla-platform-nav" aria-label="猩球办公平台功能">
          <button type="button" aria-pressed={section === "board"} onClick={() => setSection("board")}>
            <IconPlan /><span><strong>{orders ? "团队任务" : "看板与连接"}</strong><small>{board?.robot?.name ?? (board?.error ? "连接异常" : board ? "未连接" : "检查中")}</small></span>
          </button>
          {chatEnabled && <button type="button" aria-pressed={section === "chat"} onClick={() => setSection("chat")}>
            <IconAgent /><span><strong>机器人聊天</strong><small>{chat ? chatStateLabel[chat.state] : "检查中"}</small></span>
          </button>}
        </nav>
      )}
    </div>

    <div className="gorilla-platform-body">
      {platformSession === "checking" && (
        <div className="gorilla-gate-stage">
          <section className="gorilla-gate-card" role="status" aria-label="正在检查猩球办公登录状态">
            <div className="gorilla-gate-icon"><span className="gorilla-gate-spinner is-lg" aria-hidden="true" /></div>
            <div className="gorilla-gate-copy">
              <h4>正在检查猩球办公登录状态…</h4>
              <p>确认账号登录状态后将自动加载已启用的平台功能。</p>
            </div>
            <div className="gorilla-gate-skeleton" aria-hidden="true">
              <span className="gorilla-gate-skel-bar" />
              <span className="gorilla-gate-skel-bar short" />
              <span className="gorilla-gate-skel-btn" />
            </div>
          </section>
        </div>
      )}

      {platformSession === "login" && (
        <div className="gorilla-gate-stage">
          <section className="gorilla-gate-card" aria-label="登录猩球办公引导" data-testid="gorilla-login-gate">
            <div className="gorilla-gate-icon"><IconLock /></div>
            <div className="gorilla-gate-copy">
              <h4>先登录猩球办公账号</h4>
              <p>登录后可管理猩球办公连接及已启用的平台功能。</p>
            </div>

            <ul className="gorilla-gate-features" aria-label="登录后可用功能">
              <li>
                <span className="gorilla-gate-feature-ico"><IconBoardFeature /></span>
                <div className="gorilla-gate-feature-text">
                  <strong>{orders ? "团队任务看板" : "看板与连接"}</strong>
                  <span>{orders ? "同步原单、拖动状态、指派负责人并右键派工" : "管理看板机器人钥匙和授权看板"}</span>
                </div>
              </li>
              {orders && <li>
                <span className="gorilla-gate-feature-ico"><IconRobotFeature /></span>
                <div className="gorilla-gate-feature-text">
                  <strong>机器人自动接单与评论读取</strong>
                  <span>连接接单机器人，按看板和关键词自动分配主控</span>
                </div>
              </li>}
              {chatEnabled && <li>
                <span className="gorilla-gate-feature-ico"><IconChatFeature /></span>
                <div className="gorilla-gate-feature-text">
                  <strong>机器人聊天协作</strong>
                  <span>配对聊天机器人，配置群聊响应与本地项目权限</span>
                </div>
              </li>}
            </ul>

            {loginDismissed && !signInError && (
              <div className="gorilla-gate-banner warn" role="status">
                <IconAlert />
                <span>尚未完成登录。登录窗口已关闭，你可以随时重新打开登录窗口继续。</span>
              </div>
            )}

            {signInError && (
              <div className="gorilla-gate-banner error" role="alert">
                <IconAlert />
                <span>{signInError}</span>
              </div>
            )}

            <div className="gorilla-gate-actions">
              <button type="button" className="btn-primary gorilla-gate-primary" disabled={signingIn} onClick={() => void openSignIn()}>
                {signingIn ? <><span className="gorilla-gate-spinner" aria-hidden="true" /><span>请在登录窗口继续…</span></> : <><IconLogin /><span>登录猩球办公</span></>}
              </button>
              <button type="button" className="gorilla-gate-link" disabled={signingIn} onClick={() => void checkSession(false)}>
                我已登录，重新检查
              </button>
            </div>
            <p className="gorilla-gate-foot">将打开猩球办公官方登录窗口，完成登录后自动返回当前页面。</p>
          </section>
        </div>
      )}

      {platformSession === "unavailable" && (
        <div className="gorilla-gate-stage">
          <section className="gorilla-gate-card" aria-label="无法连接猩球办公" data-testid="gorilla-unavailable-gate">
            <div className="gorilla-gate-icon is-error"><IconWifiOff /></div>
            <div className="gorilla-gate-copy">
              <h4>暂时无法检查猩球办公登录状态</h4>
              <p>请检查网络连接后重试。</p>
            </div>

            <div className="gorilla-gate-banner error" role="alert">
              <IconAlert />
              <span>{signInError || "无法连接猩球办公服务，请确认当前网络可访问内网或代理设置正常。"}</span>
            </div>

            <div className="gorilla-gate-actions">
              <div className="gorilla-gate-actions-row">
                <button type="button" className="btn-primary" disabled={signingIn} onClick={() => void checkSession(false)}>
                  <IconRefresh /><span>重试检查</span>
                </button>
                <button type="button" className="btn-ghost" disabled={signingIn} onClick={() => void openSignIn()}>
                  {signingIn ? "请在登录窗口继续…" : "尝试打开登录窗口"}
                </button>
              </div>
            </div>
            <p className="gorilla-gate-foot">若登录态已过期，也可以直接打开官方登录窗口重新授权。</p>
          </section>
        </div>
      )}

      {platformSession === "ready" && (
        <>
          <div hidden={section !== "board"} role="region" aria-label={orders ? "团队任务设置" : "看板与连接设置"}>
            {orders ? <IntakeSettings
              active={section === "board"}
              attentionId={target?.section === "board" ? target.attentionId : undefined}
              page={boardPage}
              onPage={setBoardPage}
              link={link}
              board={board}
              teamTasksEnabled={teamTasksEnabled}
              workspaces={workspaces}
              connectionPanel={connectionPanel}
            /> : connectionPanel}
          </div>
          {chatEnabled && <div hidden={section !== "chat"}>
            <ChatSettings link={link} initialBotId={target?.section === "chat" ? target.botId : undefined} attentionId={target?.section === "chat" ? target.attentionId : undefined} profiles={profiles} workspaces={workspaces} currentSession={currentSession} onStatus={setChat} />
          </div>}
        </>
      )}
    </div>
  </div>;
}
