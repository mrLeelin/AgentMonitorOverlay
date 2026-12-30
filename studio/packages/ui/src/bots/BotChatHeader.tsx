import { createContext, useContext, type ReactNode } from "react";
import type { SessionStatus, StudioBot } from "@amo-studio/protocol";
import { ChevronDown, MessageSquarePlus } from "lucide-react";
import { CopyId } from "../lib/CopyId.js";
import { SESSION_LOOK } from "../lib/status.js";
import { BotAvatar } from "./BotAvatar.js";
import "./BotChatHeader.css";

// Go through the workstation's draft route. Clicking the shortcut must not create a session.
export const BotChatActions = createContext<{ openList(): void; newChat?: () => void } | null>(null);

export function BotChatHeader({ bot, label, model, sessionId, status, archived, ticketTitle, children }: {
  bot: StudioBot; label: string; model?: ReactNode; sessionId?: string; status?: SessionStatus;
  archived?: boolean; ticketTitle?: string; children?: ReactNode;
}) {
  const actions = useContext(BotChatActions);
  const identity = ticketTitle ? `${bot.name} · ${ticketTitle}` : bot.name;
  const look = status && SESSION_LOOK[status];
  const state = archived ? "已归档" : !bot.enabled ? "已暂停" : look?.label;
  return <div className="thread-head thread-head-islands bot-chat-islands" data-testid="thread-head">
    <div className="thread-island thread-island-left">
      <span className="bot-identity bot-chat-identity" title={identity}>
        <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={20} />
        <span className="bot-chat-name">{identity}</span>
      </span>
      {!ticketTitle && (actions
        ? <button type="button" className="bot-chat-kind bar-btn" title="打开聊天列表" aria-label={"切换聊天，当前为" + label} onClick={actions.openList}>{label}<ChevronDown aria-hidden="true" /></button>
        : <span className="bot-chat-kind">{label}</span>)}
      {model && <span className="bot-chat-model" data-testid="bot-chat-model">{model}</span>}
      {sessionId && <CopyId id={sessionId} label="会话" className="thread-id" testId="session-id" />}
    </div>
    <div className="thread-island thread-island-right">
      {state && <span role="status" className="bot-chat-state" style={{ color: archived || !bot.enabled ? "var(--text-dim)" : look?.text }}>{state}</span>}
      {children}
      {actions?.newChat && sessionId && !ticketTitle && <button type="button" className="bar-btn labeled" aria-label="新聊天" title="新建临时聊天" onClick={actions.newChat}>
        <MessageSquarePlus size={14} aria-hidden="true" /><span className="bar-label">新聊天</span>
      </button>}
    </div>
  </div>;
}
