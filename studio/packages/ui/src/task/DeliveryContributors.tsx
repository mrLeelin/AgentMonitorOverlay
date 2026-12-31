import { useState } from "react";
import { ArrowUpRight, CheckCircle2, FileCode2, Workflow } from "lucide-react";
import type { Task, TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { AcceptanceChecks } from "./AcceptanceChecks.js";
import { DeliveryAuthor, DeliveryMarkdown, type DeliveryIdentity } from "./RootDeliveryEvidence.js";
import { resultChecks } from "./rootDeliveryReviewState.js";
import { deliveryText } from "./deliveryComparison.js";
import "./delivery-contributors.css";

// 只展开该版明确引用的交付。下级后来又提交的内容不应替换当时的证据。
export function referencedReports(parent: TaskResult, workflow: TaskWorkflow) {
  const ids = new Set([...(parent.includedResultIds ?? []), ...(parent.planeWorkerResultIds ?? []),
    ...(parent.worktrees ?? []).flatMap(tree => tree.resultId ? [tree.resultId] : [])]);
  return workflow.results.filter(r => ids.has(r.id) && r.taskId !== parent.taskId);
}

export function DeliveryContributors({ parent, workflow, tasks, link, onOpen, identity }: {
  parent: TaskResult; workflow: TaskWorkflow; tasks: readonly Task[]; link: HostLink;
  onOpen(id: string): void; identity: DeliveryIdentity;
}) {
  const reports = referencedReports(parent,workflow);
  const [selected, select] = useState<string>();
  const result = reports.find(r => r.id === selected) ?? reports[0];
  if (!result) return null;
  const title = (r: TaskResult) => tasks.find(t => t.id === r.taskId)?.title || parent.worktrees?.find(t => t.resultId === r.id)?.title || "下级交付";
  const paths = [...new Set(result.worktrees?.flatMap(tree => tree.changedPaths ?? []))];
  const close = () => select(undefined);
  return <>
    <button type="button" className="btn-ghost small delivery-contributors-open" onClick={() => select(result.id)}><Workflow size={15} aria-hidden="true"/>主控工作流 · {reports.length}</button>
    {selected && <Modal portal label="主控工作流" className="contributors-modal" onClose={close} testId="delivery-contributors">
      <header><strong><Workflow size={17} aria-hidden="true"/> 主控工作流</strong><span>本版引用 {reports.length} 份下级交付</span><button type="button" className="btn-ghost small" onClick={close}>返回总交付</button></header>
      <div className="contributors-body">
        <nav aria-label="下级交付">{reports.map(row => <button key={row.id} type="button" onClick={() => select(row.id)} aria-current={result.id === row.id ? "true" : undefined}>
          <strong>{title(row)}</strong><span>{row.state === "accepted" ? <><CheckCircle2 size={14}/> 已验收</> : "提交记录"} · {new Date(row.createdAt).toLocaleString("zh-CN")}</span>
        </button>)}</nav>
        <article key={result.id}>
          <h3>{title(result)}</h3>
          <DeliveryAuthor result={result} identity={identity} />
          <DeliveryMarkdown link={link} result={result} source={deliveryText(result, workflow).source} workspace={tasks.find(t => t.id === result.taskId)?.workspaceId}/>
          <AcceptanceChecks checks={resultChecks(result)} collapsible/>
          {result.verification && <details><summary>验证记录</summary><DeliveryMarkdown link={link} result={result} source={result.verification}/></details>}
          {result.review && <p>主控意见 · {result.review}</p>}
          {!!paths.length && <details><summary>关联文件 · {paths.length}</summary>{paths.map(path => <div key={path}><FileCode2 size={14}/> <code>{path}</code></div>)}</details>}
          {tasks.some(t => t.id === result.taskId) && <button type="button" className="link-btn" onClick={() => { close(); onOpen(result.taskId); }}>查看原任务 <ArrowUpRight size={14}/></button>}
        </article>
      </div>
    </Modal>}
  </>;
}
