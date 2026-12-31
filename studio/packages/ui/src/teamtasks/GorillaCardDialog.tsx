import { useEffect, useRef, useState } from "react";
import type { GorillaBoardReference } from "@amo-studio/protocol";
import { Modal } from "../lib/Modal.js";
import "../platforms/gorilla/board.css";

type State = "loading" | "login" | "signing-in" | "open" | "unavailable";

/** Studio owns the backdrop and recovery actions. The child window owns the entire card. */
export function GorillaCardDialog({ target, onClose }: { target: GorillaBoardReference; onClose(): void }) {
  const { projectId, itemId } = target;
  const api = window.amo?.teamGorilla;
  const [state, setState] = useState<State>("loading");
  const [attempt, setAttempt] = useState(0);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!api?.openCard) { setState("unavailable"); return; }
    const id = crypto.randomUUID();
    let live = true;
    const off = api.onCardClosed(reported => { if (reported === id) close.current(); });
    const offLogin = api.onSignInClosed(() => setAttempt(n => n + 1));
    setState("loading");
    void (async () => {
      const session = await api.checkSession();
      if (!live) return;
      if (session !== "ready") { setState(session); return; }
      const theme = getComputedStyle(document.documentElement).colorScheme === "dark" ? "dark" : "light";
      const opened = await api.openCard(id, { projectId, itemId }, theme);
      if (live) setState(opened ? "open" : "unavailable");
    })().catch(() => { if (live) setState("unavailable"); });
    return () => { live = false; off(); offLogin(); api.closeCard(id); };
  }, [api, projectId, itemId, attempt]);

  const signIn = () => {
    setState("signing-in");
    void api?.signIn().catch(() => setState("unavailable"));
  };
  return <Modal movable={state !== "open"} portal label={`猩球原单 ${target.key}`} onClose={onClose} backdropClassName="gorilla-card-backdrop"
    className={state === "open" ? "gorilla-card-open" : "gorilla-card-status"}>
    {state !== "open" && <>
      <header><strong>猩球原单 {target.key}</strong></header>
      <p role={state === "unavailable" ? "alert" : "status"}>
        {!api?.openCard ? "当前窗口不支持原单弹窗，请在新版 AMO Studio 桌面客户端中打开。" :
          state === "loading" ? `正在打开猩球原单 ${target.key}…` :
          state === "unavailable" ? "无法打开猩球原单，请检查网络和原单访问权限后重试。" :
          state === "signing-in" ? "请在登录窗口继续。" : "请先登录猩球办公，登录后将自动打开原单。"}
      </p>
      <footer>
        <button type="button" className="btn-ghost small" onClick={onClose}>关闭</button>
        {state === "unavailable" && typeof api?.openCard === "function" && <button type="button" className="btn-primary small" onClick={() => setAttempt(n => n + 1)}>重试</button>}
        {state === "login" && <button type="button" className="btn-primary small" onClick={signIn}>登录猩球办公</button>}
      </footer>
    </>}
  </Modal>;
}
