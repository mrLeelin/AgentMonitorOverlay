import { createContext, useContext, useState, type ReactNode } from "react";
import type { StudioBot } from "@amo-studio/protocol";
import { ChevronDown, Eraser, MessageSquarePlus } from "lucide-react";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { CopyId } from "../lib/CopyId.js";
import { showError, showToast } from "../lib/toast.js";
import { ArchiveIcon } from "../task/Archived.js";
import { BotAvatar } from "./BotAvatar.js";
import "./BotChatHeader.css";

interface ClearHomeAction {
  blocked: string;
  confirm: boolean;
  run(): Promise<void>;
}

export const BotChatActions = createContext<{
  openList(): void;
  retention?: { sessionId: string; control: ReactNode };
  // Temporary chats stay drafts until the first message. Clearing the home switches its default session immediately.
  newChat?: () => void;
  archiveChat?: { sessionId: string; disabled: boolean; run(): void };
  clearHome?: ClearHomeAction;
  openDelivery(resultId: string, sessionId?: string): boolean;
} | null>(null);

export function ChatDeadline({ sessionId }: { sessionId: string }) {
  const retention = useContext(BotChatActions)?.retention;
  return retention?.sessionId === sessionId ? retention.control : null;
}

function ClearHomeChat({ action }: { action: ClearHomeAction }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  async function clear() {
    if (busy || action.blocked) return;
    setBusy(true);
    try {
      await action.run();
      showToast({ text: "已清理主聊天，旧记录可在聊天列表中查看。" });
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }
  return <>
    <button type="button" className="bar-btn labeled" aria-label="清理主聊天" disabled={busy || !!action.blocked}
      title={action.blocked || "清理主聊天，保留旧记录和机器人记忆"} onClick={() => action.confirm ? setAsking(true) : void clear()}>
      <Eraser size={14} aria-hidden="true" /><span className="bar-label">{busy ? "清理中…" : "清理"}</span>
    </button>
    {asking && <ConfirmDialog title="清理主聊天？" action="清理" busy={busy} actionDisabled={!!action.blocked} onCancel={() => setAsking(false)} onConfirm={() => void clear()}>
      <p>将从空白对话开始，旧消息仍可在聊天列表的「原主聊天」中查看。机器人记忆和已交办的任务不受影响。</p>
      {action.blocked && <p role="status" className="settings-hint">{action.blocked}</p>}
    </ConfirmDialog>}
  </>;
}

export function BotChatHeader({ bot, label, model, sessionId, archived, ticketTitle, children }: {
  bot: StudioBot; label: string; model?: ReactNode; sessionId?: string;
  archived?: boolean; ticketTitle?: string; children?: ReactNode;
}) {
  const actions = useContext(BotChatActions);
  const identity = ticketTitle ? `${bot.name} · ${ticketTitle}` : bot.name;
  return <div className="thread-head thread-head-islands bot-chat-islands" data-testid="thread-head">
    <div className="thread-island thread-island-left">
      <span className="bot-identity bot-chat-identity" title={identity}>
        <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={20} />
        <span className="bot-chat-name">{identity}</span>
      </span>
      {!ticketTitle && (actions
        ? <button type="button" className="bot-chat-kind bar-btn" title="打开聊天列表" aria-label={"切换聊天，当前为" + label} onClick={actions.openList}>{label}<ChevronDown aria-hidden="true" /></button>
        : <span className="bot-chat-kind">{label}</span>)}
      {!ticketTitle && sessionId && !archived && <ChatDeadline sessionId={sessionId} />}
      {model && <span className="bot-chat-model" data-testid="bot-chat-model">{model}</span>}
      {sessionId && <CopyId id={sessionId} label="会话" className="thread-id" testId="session-id" />}
    </div>
    <div className="thread-island thread-island-right">
      {children}
      {actions?.clearHome && sessionId === bot.homeSessionId && !ticketTitle && !archived && <ClearHomeChat key={sessionId} action={actions.clearHome} />}
      {actions?.archiveChat && actions.archiveChat.sessionId === sessionId && !ticketTitle && !archived && (
        <button type="button" className="bar-btn labeled" aria-label="归档临时聊天" title="归档临时聊天" disabled={actions.archiveChat.disabled} onClick={actions.archiveChat.run}>
          <ArchiveIcon size={14} /><span className="bar-label">归档</span>
        </button>
      )}
      {actions?.newChat && sessionId && !ticketTitle && <button type="button" className="bar-btn labeled" aria-label="新聊天" title="新建临时聊天" onClick={actions.newChat}>
        <MessageSquarePlus size={14} aria-hidden="true" /><span className="bar-label">新聊天</span>
      </button>}
    </div>
  </div>;
}
