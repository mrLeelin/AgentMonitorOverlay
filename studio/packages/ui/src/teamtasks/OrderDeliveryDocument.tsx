import { useState } from "react";
import { Activity, CodeXml, GitCompareArrows, History } from "lucide-react";
import type { PlaneBotJob, PlaneUnityRun, Task, TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { Markdown } from "../lib/markdown.js";
import { showToast } from "../lib/toast.js";
import { AcceptanceChecks } from "../task/AcceptanceChecks.js";
import { AssignmentHistory } from "../task/AssignmentHistory.js";
import { DeliveryEvidence } from "../task/DeliveryEvidence.js";
import { CopyDelivery, DeliveryReading } from "../task/DeliveryReading.js";
import { DeliveryMarkdown } from "../task/RootDeliveryEvidence.js";
import { deliveryText } from "../task/deliveryComparison.js";
import type { WorktreeLocations } from "../worktrees/locations.js";
import { planeDeliveryFiles } from "./planeDeliveryFiles.js";

export function OrderSummary({ job }: { job: PlaneBotJob }) {
  const row = job.delivery;
  if (!row) return null;
  return <DeliveryReading source={row.summary}>
    <section className="root-review-body" data-delivery-section="交付摘要">
      <div className="root-review-body-heading"><h3>交付摘要</h3><CopyDelivery text={row.summary}/></div>
      <div className="delivery-document"><Markdown source={row.summary}/></div>
    </section>
    {!!row.acceptanceChecks?.length && <div data-delivery-section="核验结果"><AcceptanceChecks checks={row.acceptanceChecks} collapsible/></div>}
    {row.verification && <div data-delivery-section="验证记录"><strong>验证记录</strong><Markdown source={row.verification}/></div>}
    <p role="status" className="side-note">仅显示原单附带的信息，匹配到本版交付记录后才能验收。</p>
  </DeliveryReading>;
}

export function OrderDeliveryDocument({ job, result, link, workflow, checks, run, badge, sources, tasks, locations, onOpenTask, onOpenSource, onOpenDiagnostics }: {
  job: PlaneBotJob; result: TaskResult; link: HostLink; workflow: TaskWorkflow;
  checks: TaskResult["acceptanceChecks"]; run?: PlaneUnityRun; badge?: { tone: string; text: string };
  sources: readonly TaskResult[]; tasks: readonly Task[]; locations: WorktreeLocations;
  onOpenTask(id: string): void; onOpenSource?(): void; onOpenDiagnostics?(): void;
}) {
  const { split, paths } = planeDeliveryFiles(job);
  const { source, label } = deliveryText(result, workflow);
  const detail = source.trim() !== result.summary.trim();
  const media = run?.resultId === result.id && (run.video || run.image);
  const scope = split ? `正式改动 ${split.formal.length} 个文件 · 验收专用 ${split.fixtures.length} 个文件` :
    job.useWorktree === false ? "查看原目录的专题编辑记录" : paths.size ? `${paths.size} 个改动文件` : "文件与工作树";
  const name = result.reportOnly ? "送审摘要" : "交付摘要";
  const markdown = (text: string) => <FileLinks link={link} workspaceId={job.workspaceId} sessionId={result.sessionId} worktreeLocations={locations}
    cwd={result.worktrees?.length === 1 ? result.worktrees[0]?.cwd : undefined} onError={text => showToast({ text })} onPreview={target => viewFile(target, job.workspaceId, result.sessionId)}>
    <Markdown source={text}/>
  </FileLinks>;
  return <DeliveryReading source={source}>
    <section className="root-review-body" data-delivery-section={name}>
      <div className="root-review-body-heading">
        <h3>{name}</h3>{badge && <span className="workflow-summary-badge" data-tone={badge.tone}>{badge.text}</span>}
        <time dateTime={result.createdAt}>{new Date(result.createdAt).toLocaleString("zh-CN")}</time>
        <CopyDelivery text={source}/>
      </div>
      <div className={detail ? "workflow-summary-text" : "workflow-summary-text delivery-document"}>{markdown(result.summary)}</div>
      {result.reportOnly && <p className="side-note">猩球只接收摘要、核对项及各项状态。不会发送本地报告正文和验证详情。</p>}
      {detail && <div className="delivery-document order-long-report" data-testid={result.reportOnly ? "order-report-body" : "delivery-body"}>
        <strong>{result.reportOnly ? "详细记录 · 仅本地可见" : label}</strong>
        {markdown(source)}
      </div>}
    </section>
    {!result.reportOnly && (media || !!result.verification.trim()) &&
      <div data-delivery-section={media ? "验收证据" : "验证记录"}><DeliveryEvidence link={link} result={result} run={run} showWorktrees={false} compact/></div>}
    {!!checks?.length && <div className="order-checks" data-delivery-section="核验结果"><AcceptanceChecks checks={checks} collapsible/></div>}
    <div className="order-jumps" data-delivery-section="文件范围">
      <button type="button" className="root-review-jump" onClick={onOpenSource}><CodeXml size={16}/><span>{scope}</span><span>查代码 Review ›</span></button>
      <button type="button" className="root-review-jump" onClick={onOpenDiagnostics}><Activity size={16}/><span>运行记录、附件与回写状态</span><span>诊断与日志 ›</span></button>
    </div>
    <AssignmentHistory workflow={workflow} result={result}/>
    {!!sources.length && <details data-delivery-section={`下级交付 · ${sources.length}`} className="root-review-card root-review-children">
      <summary>本版引用的下级交付 · {sources.length} 项</summary>
      {sources.map(r => <button type="button" key={r.id} className="root-review-jump" onClick={() => onOpenTask(r.taskId)}>{tasks.find(t=>t.id===r.taskId)?.title || "查看原任务"}<span>›</span></button>)}
    </details>}
  </DeliveryReading>;
}

// 旧版单独以只读窗口呈现，验收表单始终绑定原单正在等待的 resultId。
export function OrderHistory({ results, workflow, link, workspaceId, start, onClose, onCompare }: {
  results: readonly TaskResult[]; workflow: TaskWorkflow; link: HostLink; workspaceId: string; start?: string; onClose(): void; onCompare(): void;
}) {
  const [id, select] = useState(start ?? results.at(-1)?.id);
  const picked = results.find(r => r.id === id);
  return <Modal portal label="历史交付" className="contributors-modal" onClose={onClose} testId="order-history">
    <header><strong><History size={17}/> 历史交付 · 只读</strong>
      {results.length > 1 && <button type="button" className="btn-ghost small" onClick={onCompare}><GitCompareArrows size={15}/>版本对照</button>}
      <button type="button" className="btn-ghost small" onClick={onClose}>关闭历史交付</button>
    </header>
    <div className="contributors-body">
      <nav aria-label="交付版本">{[...results].reverse().map((r,i)=><button type="button" key={r.id} aria-current={r.id===id?"true":undefined} onClick={()=>select(r.id)}>
        <strong>第 {results.length-i} 版 · {r.withdrawn ? "已撤回" : r.reopened ? "重开前" : r.reportOnly ? "核对报告" : ({submitted:"已提交",returned:"已退回",accepted:"已验收",manual:"本地已结束",delivered:"已交付"} as const)[r.state]}</strong>
        <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleString("zh-CN")}</time>
      </button>)}</nav>
      {picked ? <article key={picked.id}>
        <h3>{deliveryText(picked,workflow).label}</h3>
        <DeliveryMarkdown result={picked} source={deliveryText(picked,workflow).source} workspace={workspaceId} link={link}/>
        <AcceptanceChecks checks={picked.planeBotVerification?.acceptanceChecks ?? picked.acceptanceChecks} collapsible/>
        {picked.verification && <details><summary>验证记录</summary><p className="workflow-text">{picked.verification}</p></details>}
        {picked.review && <p className="workflow-text">验收意见 · {picked.review}</p>}
      </article> : <p>这一版交付暂不可读。</p>}
    </div>
  </Modal>;
}
