import { useState } from "react";
import type { BotTopicProposal, StudioBot } from "@amo-studio/protocol";
import { IconChevronDown, IconPlan } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";

/**
 * Bot 持卡 step 7 (2026-12-11, plans/bot-card-holder.md 界面 5): the 开专题提案 a Bot filed with bot_topic_propose, shown
 * under the reply of the turn it was filed in. 「同意，开专题」 builds the topic and appoints the Bot as its read-only root
 * lead from the stored record (see the Host); 「不用了」 sets it aside. Settled or expired proposals keep their card, greyed,
 * and an agreed one links to its topic. The rows are loaded once per chat by the page, not once per turn.
 */
export function BotTopicProposalCards({ link, bot, rows, turnId, latest, onOpenTopic, onChanged }: {
  link: HostLink; bot: StudioBot; rows: readonly BotTopicProposal[]; turnId?: string; latest?: boolean;
  onOpenTopic(proposal: BotTopicProposal): void; onChanged(): void;
}) {
  const [busy, setBusy] = useState<string>();
  // The turn that filed it; one filed outside a turn waits under the latest one.
  const mine = rows.filter((entry) => entry.turnItemId ? entry.turnItemId === turnId : latest);
  if (!mine.length) return null;
  async function settle(proposal: BotTopicProposal, action: "accept" | "decline") {
    setBusy(proposal.id);
    try {
      await call(link, "POST /api/bots/:id/topic-proposals/:proposalId/:action", { id: bot.id, proposalId: proposal.id, action });
      onChanged();
    } catch (error) { showToast({ text: error instanceof Error ? error.message : String(error), error: true }); }
    finally { setBusy(undefined); }
  }
  return <div className="bot-topic-proposals">{mine.map((proposal) => {
    const open = proposal.status === "open";
    return <article key={proposal.id} className="bot-topic-proposal" data-testid="bot-topic-proposal" data-status={proposal.status} aria-label={`开专题提案：${proposal.topicTitle}`}>
      <header><IconPlan /><strong>{proposal.topicTitle}</strong><span className="bot-topic-proposal-state">{STATE_TEXT[proposal.status]}</span><time dateTime={proposal.updatedAt}>{relativeTime(proposal.updatedAt)}</time></header>
      <p className="bot-topic-proposal-meta">项目：{proposal.workspaceName} · 执行目录：{proposal.useWorktree ? "新的共享工作树" : "项目原目录"}
        {proposal.readOnly !== undefined || open ? proposal.readOnly === false ? " · 执行卡沿用项目和机器人权限" : " · 所有执行卡只读" : ""}</p>
      <p className="bot-topic-proposal-goal"><strong>目标</strong>{proposal.goal}</p>
      <details className="bot-topic-proposal-split"><summary>拆分思路<IconChevronDown /></summary><p>{proposal.split}</p></details>
      <div className="bot-topic-proposal-actions">
        {proposal.status === "accepted" && proposal.topicId && proposal.taskId
          ? <button type="button" className="btn-primary small" onClick={() => onOpenTopic(proposal)}>打开专题</button>
          : open && <>
            <button type="button" className="btn-primary small" disabled={!!busy || !bot.enabled} data-testid="bot-topic-proposal-accept"
              title={!bot.enabled ? "Bot 已暂停" : "建好专题，由这个机器人按主控设置带队"} onClick={() => void settle(proposal, "accept")}>同意，开专题</button>
            <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void settle(proposal, "decline")}>不用了</button>
          </>}
      </div>
    </article>;
  })}</div>;
}

/** What a settled proposal says in its header; a declined one keeps the record readable. */
const STATE_TEXT: Record<BotTopicProposal["status"], string> = { open: "等你决定", accepted: "已开专题", declined: "已拒绝", expired: "已过期" };
