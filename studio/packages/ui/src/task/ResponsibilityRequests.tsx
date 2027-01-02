import { useEffect, useRef, useState } from "react";
import type { ModelProfile, ResponsibilityAction, ResponsibilityNode, ResponsibilityReply } from "@amo-studio/protocol";
import { modelBadge } from "../lib/task-models.js";
import { TaskModelPill } from "../lib/TaskModels.js";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { ApprovalCard } from "../chat/Transcript.js";
import { QuestionCard } from "../chat/questions/QuestionCard.js";
import { LeadOperationCard } from "../chat/LeadOperationCard.js";
import { DecisionPrompt } from "../collab/DecisionPanel.js";
import { Markdown } from "../lib/markdown.js";
import { showToast } from "../lib/toast.js";

export function ResponsibilityActor({ node, profiles }: { node: ResponsibilityNode; profiles: readonly ModelProfile[] }) {
  return <span className="rc-actor">
    {node.bot && <><BotAvatar botId={node.bot.id} name={node.bot.name} avatar={node.bot.avatar} size={19}/><b>{node.bot.name}</b></>}
    {node.model && <TaskModelPill model={modelBadge(node.model, profiles)}/>}
    {!node.bot && !node.model && "待分配"}
  </span>;
}

export function ResponsibilityRequestCard({ link, scope, action, node, profiles, reload, onClose, onOpen, onOperation, autoFocus, highlighted }: {
  highlighted?: boolean;
  autoFocus?: boolean;
  profiles: readonly ModelProfile[];
  link: HostLink; scope: { kind: string; id: string }; action: ResponsibilityAction; node: ResponsibilityNode;
  reload(): void; onClose(): void; onOpen(id: string, sessionId?: string): void;
  onOperation(id: string, state: "running" | "finished" | "failed", error?: string): void;
}) {
  const { request, taskId, revision } = action;
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (highlighted) card.current?.scrollIntoView({ block: "center" });
  }, [highlighted, revision]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const sessionId = request.kind === "decision" ? request.decision.sessionId : request.item.sessionId;
  const send = async (response: ResponsibilityReply) => {
    setBusy(true);
    setError("");
    const operation = request.kind === "operation" ? request.item.id : null;
    if (operation) onOperation(operation, "running");
    try {
      await call(link, "POST /api/responsibility/:kind/:id/respond", scope, { revision, taskId, response });
      if (operation) onOperation(operation, "finished");
      showToast(response.kind === "approval" || response.kind === "operation" ? response.decision === "accept" ? "已批准本次操作" : "已拒绝本次操作" : "已回复原会话");
    } catch (e) {
      const message = e instanceof Error ? e.message : "没有收到回执，请核对原会话。";
      if (operation) {
        onOperation(operation, "failed", message);
        showToast({ key: "rc-op:" + operation, error: true, text: "「" + node.title + "」的操作未确认成功，请核对原会话。" });
      }
      setBusy(false);
      setError(message);
      throw e;
    } finally { reload(); }
  };
  const submit = (response: ResponsibilityReply) => { void send(response).catch(() => undefined); };
  return <article ref={card} className="rc-request" aria-current={highlighted || undefined} style={highlighted ? { outline: "2px solid var(--primary)", outlineOffset: 2 } : undefined}>
    <div className="rc-sender">
      <ResponsibilityActor node={action.model ? { ...node, model: action.model } : node} profiles={profiles}/>
      <span className="rc-request-source" title={node.title}>{node.project} / {node.title}</span>
      <button type="button" className="link-btn" onClick={() => onOpen(taskId, sessionId)}>查看原会话</button>
    </div>
    {request.kind === "approval" && <>
      <ApprovalCard item={request.item} busy={busy} onApprove={(_, decision) => submit({ kind: "approval", decision })}/>
      <small>仅处理这次申请，其他任务的权限保持不变。</small>
    </>}
    {request.kind === "operation" && request.item.leadOperation && <LeadOperationCard item={request.item} operation={request.item.leadOperation}
      onDecide={accept => send({ kind: "operation", decision: accept ? "accept" : "decline" })}/>}
    {request.kind === "question" && (request.item.source === "plan-review" ? <div className="rc-plan">
      <b>计划待审</b><Markdown source={request.item.plan ?? ""}/>
      <textarea value={feedback} onChange={e => setFeedback(e.target.value)} placeholder="需要调整时，填写修改意见" aria-label="修改意见" />
      <div className="rc-line">
        <button className="btn-ghost small" type="button" disabled={busy || !feedback.trim()} onClick={() => submit({ kind: "question", reply: { action: "revise", feedback: feedback.trim() } })}>退回修改</button>
        <button className="btn-primary small" type="button" disabled={busy || !!feedback.trim() || !request.item.plan} onClick={() => submit({ kind: "question", reply: { action: "approve" } })}>同意计划并开工</button>
      </div>
    </div> : <QuestionCard inlineTask link={link} sessionId={sessionId} item={request.item} onClose={onClose}
      onReply={async reply => { try { await send({ kind: "question", reply }); return null; } catch (e) { return e instanceof Error ? e.message : "请核对原会话。"; } }} />)}
    {request.kind === "decision" && <DecisionPrompt autoFocus={autoFocus} link={link} onClose={onClose} onAnswer={answer => send({ kind: "decision", answer })}
      decision={{ ...request.decision, state: "open", taskId, answer: null, answeredAt: null }} />}
    {error && (request.kind === "approval" || request.kind === "question" && request.item.source === "plan-review") && <div className="form-error" role="alert">{error}</div>}
  </article>;
}
