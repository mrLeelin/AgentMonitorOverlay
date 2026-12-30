import { useState } from "react";
import { isCommitRef } from "@amo-studio/protocol";
import type { ModelProfile, StudioBot, Task, TaskResult } from "@amo-studio/protocol";
import { Lightbox } from "../attach/MessageAttachments.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Mark } from "../chat/pickers.js";
import { openReview } from "../gitreview/open.js";
import type { HostLink } from "../host/client.js";
import { attachmentUrl } from "../lib/attachments.js";
import { effortLabel } from "../lib/choices.js";
import { Markdown } from "../lib/markdown.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { showToast } from "../lib/toast.js";
import { AcceptanceChecks } from "./AcceptanceChecks.js";
import type { RootDeliveryHook } from "./RootDeliveryReview.js";
import { RootDeliveryArtifacts } from "./RootDeliveryArtifacts.js";
import { deliveryChildRows, resultChecks } from "./rootDeliveryReviewState.js";

export interface DeliveryIdentity {
  bots: readonly StudioBot[];
  profiles: readonly ModelProfile[];
}

export function DeliveryMarkdown({ link, result, source, workspace }: { link: HostLink; result: TaskResult; source: string; workspace?: string }) {
  // A report can be opened from a different task or from the board. Resolve paths against its own submission.
  const tree = result.worktrees?.find(t => t.taskId === result.taskId && t.sessionId === result.sessionId);
  const workspaceId = tree?.workspaceId ?? result.submissionBasis?.workspaceId ?? result.autoFinish?.workspaceId ?? workspace ?? null;
  return <FileLinks key={result.id} link={link} workspaceId={workspaceId} sessionId={result.sessionId} cwd={tree?.cwd}
    onPreview={target => viewFile(target, workspaceId, result.sessionId)} onError={text => showToast({ text })}>
    <Markdown source={source} />
  </FileLinks>;
}

function BotName({ botId, name, avatar }: { botId: string; name: string; avatar?: string | null }) {
  return <span className="root-review-identity"><BotAvatar botId={botId} name={name} avatar={avatar} size={18} />{name}</span>;
}

export function DeliveryAuthor({ result, identity }: { result: TaskResult; identity: DeliveryIdentity }) {
  const attribution = result.submittedByLead;
  const botId = result.submittedByBotId ?? attribution?.botId;
  const bot = identity.bots.find(item => item.id === botId);
  const profile = identity.profiles.find(item => item.id === result.profileId);
  const { effort } = result;
  return <span className="root-review-author">
    {botId && <BotName botId={botId} name={attribution?.name ?? bot?.name ?? "历史机器人"} avatar={bot?.avatar} />}
    {result.model && <span className="root-review-identity">
      {profile ? <Mark profile={profile} small /> : <span className="root-review-model-icon" aria-hidden="true">◇</span>}
      {result.model} · 思考强度 {effort === undefined ? "未记录" : effort === null ? "默认" : effortLabel(effort)}
    </span>}
    {!botId && !result.model && <span>提交会话 {result.sessionId}</span>}
  </span>;
}

function ReviewRecord({ result, link, identity }: { result: TaskResult; link: HostLink; identity: DeliveryIdentity }) {
  const [image, setImage] = useState<string>();
  const human = result.userReview;
  const reviewer = human ? undefined : result.reviewedByBot;
  if (!human && !result.reviewedBy && !result.review && !result.manuallyCompletedAt) return null;
  const accepted = human ? human.state === "accepted" : result.state === "accepted";
  const reviewerRole = human || result.reviewedBy === "user" ? "用户" : result.reviewedBy === "manager" || reviewer ? "直属主控" : undefined;
  const at = human?.reviewedAt;
  return <div className="root-review-record">
    {reviewerRole && <div className="root-review-author">
      <strong>{accepted ? "确认人" : result.reopened ? "原审核人" : "退回人"} · {reviewerRole}</strong>
      {reviewer && <BotName botId={reviewer.id} name={reviewer.name} avatar={reviewer.avatar ?? identity.bots.find(bot => bot.id === reviewer.id)?.avatar} />}
      {at && <time dateTime={at}>{new Date(at).toLocaleString("zh-CN")}</time>}
    </div>}
    {result.manuallyCompletedAt && <div>手动完成记录 · {new Date(result.manuallyCompletedAt).toLocaleString("zh-CN")}</div>}
    {(human?.review || result.review) && <Markdown source={human?.review || result.review || ""} />}
    {!!result.reviewImages?.ids.length && <div className="root-review-images">
      {result.reviewImages.ids.map((id, index) => {
        const url = attachmentUrl(link, id);
        return <button type="button" className="btn-ghost" key={id} onClick={() => setImage(url)}><img src={url} alt={`验收记录图片 ${index + 1}`} loading="lazy" /></button>;
      })}
    </div>}
    {image && <Lightbox src={image} onClose={() => setImage(undefined)} />}
  </div>;
}

export function DeliveryMain({ result, delivery, current, blockers, link, identity, tasks, onSource, onDiagnostics, onOpenTask }: {
  result: TaskResult;
  delivery: RootDeliveryHook;
  current: boolean;
  blockers: readonly string[];
  link: HostLink;
  identity: DeliveryIdentity;
  tasks: readonly Task[];
  onSource(): void;
  onDiagnostics(): void;
  onOpenTask(id: string): void;
}) {
  const checks = resultChecks(result);
  const children = current ? deliveryChildRows(delivery) : [];
  const frozenIds = result.includedResultIds ?? [...new Set(result.worktrees?.flatMap(tree => tree.resultId ? [tree.resultId] : []))];
  const frozen = current ? [] : frozenIds.map(id => {
    const saved = delivery.workflow.results.find(item => item.id === id);
    const worktree = result.worktrees?.find(tree => tree.resultId === id);
    const title = worktree?.title ?? tasks.find(task => task.id === saved?.taskId)?.title;
    const version = saved && delivery.workflow.results.filter(item => item.taskId === saved.taskId).findIndex(item => item.id === id) + 1;
    return { id, saved, title, version };
  });
  const riskCount = new Set([result, ...children.flatMap(child => child.result && !child.blocker ? [child.result] : [])]
    .flatMap(item => resultChecks(item)?.filter(check => check.status !== "verified").map(check =>
      JSON.stringify([check.status, check.criterion.trim(), check.detail?.trim(), check.testEvidence, check.deferTo])) ?? [])).size;
  return <section data-review-pane="runtime" className="root-review-pane">
    {blockers.length > 0 && <details className="root-review-alert" data-testid="root-delivery-blockers" open>
      <summary>暂不能确认本版 · {blockers.length} 项需处理</summary>
      <ul>{blockers.map(blocker => <li key={blocker}>{blocker}</li>)}</ul>
    </details>}
    {children.map(({ task, result: child, blocker }) => {
      const risks = child && resultChecks(child)?.filter(check => check.status !== "verified");
      if (!risks?.length) return null;
      return <div key={task.id} className="root-review-card" data-testid="delivery-check-source">
        <strong>{blocker || risks.some(check => check.status === "failed" || !check.detail?.trim()) ? "阻塞交付" : "下级检查提醒"} · {task.title || "未命名任务"}</strong>
        {risks.map((check, index) => <div key={index}>{check.status === "failed" ? "未通过" : check.status === "needs-human" ? "待人工核对" : "未验证"} · {check.criterion}</div>)}
        <button type="button" className="link-btn" onClick={() => onOpenTask(task.id)}>查看检查来源</button>
      </div>;
    })}
    <div className="root-review-summary-grid">
      <div className="root-review-card">
        <h3>交付摘要</h3>
        <DeliveryMarkdown link={link} result={result} source={result.summary} workspace={tasks.find(t => t.id === result.taskId)?.workspaceId} />
        <RootDeliveryArtifacts key={result.id} link={link} result={result} />
        <ReviewRecord result={result} link={link} identity={identity} />
        {!!result.participatingBots?.length && <div className="root-review-author">参与机器人 {result.participatingBots.map(member => <BotName key={member.id} botId={member.id} name={member.name} avatar={identity.bots.find(bot => bot.id === member.id)?.avatar} />)}</div>}
        {riskCount > 0 && <div className="root-review-risk">
          <strong>本版有 {riskCount} 项需关注</strong>
          <button type="button" className="link-btn" onClick={onDiagnostics}>查看风险与验证记录</button>
        </div>}
      </div>
      <div className="root-review-summary-side">
        {checks?.length ? <div className="root-review-card"><AcceptanceChecks checks={checks} collapsible /></div> : null}
        <button type="button" className="root-review-jump" onClick={onSource}>查看代码与交付依据 <span aria-hidden="true">›</span></button>
        {riskCount === 0 && !!result.verification && <button type="button" className="root-review-jump" onClick={onDiagnostics}>查看验证记录 <span aria-hidden="true">›</span></button>}
      </div>
    </div>
    {children.length > 0 && <details className="root-review-card root-review-children" data-testid="root-delivery-children">
      <summary>下辖任务交付 · {children.filter(child => !child.blocker).length} / {children.length} 已由直属主控验收</summary>
      {children.map(({ task, result, blocker, version, originalVersion }) => <details className="root-review-child" data-blocked={!!blocker} key={task.id}>
        <summary>{task.title || "未命名任务"} <span>{version && `第 ${version} 版 · `}{blocker || "直属主控已验收"}</span></summary>
        {originalVersion && <p className="side-note">总交付引用第 {originalVersion} 版。</p>}
        {result && <>
          <p className="side-note"><time dateTime={result.createdAt}>{new Date(result.createdAt).toLocaleString("zh-CN")}</time> 提交 · 记录 <code>{result.id}</code></p>
          <DeliveryAuthor result={result} identity={identity} />
          <DeliveryMarkdown link={link} result={result} source={result.summary} workspace={task.workspaceId} />
          {result.verification && <details><summary>验证记录</summary><DeliveryMarkdown link={link} result={result} source={result.verification} workspace={task.workspaceId} /></details>}
          <AcceptanceChecks checks={resultChecks(result)} collapsible />
          <ReviewRecord result={result} link={link} identity={identity} />
        </>}
        <button type="button" className="link-btn" onClick={() => onOpenTask(task.id)}>查看原任务</button>
      </details>)}
    </details>}
    {frozen.length > 0 && <details className="root-review-card root-review-children">
      <summary>本版引用的下级交付 · {frozen.length} 项</summary>
      {frozen.map(({ id, saved, title, version }) => <details className="root-review-child" key={id}>
        <summary>{title || "下级交付"}{version ? ` · 第 ${version} 版` : ""}</summary>
        <p className="side-note">交付记录 <code>{id}</code></p>
        {saved ? <>
          <DeliveryAuthor result={saved} identity={identity} />
          <DeliveryMarkdown link={link} result={saved} source={saved.summary} workspace={tasks.find(t => t.id === saved.taskId)?.workspaceId} />
          <AcceptanceChecks checks={resultChecks(saved)} collapsible />
          <ReviewRecord result={saved} link={link} identity={identity} />
        </> : <p className="side-note">暂无法读取该下级交付的详细记录。</p>}
      </details>)}
    </details>}
  </section>;
}

export function DeliverySource({ result, delivery, current, tasks }: { result: TaskResult; delivery: RootDeliveryHook; current: boolean; tasks: readonly Task[] }) {
  const binding = current ? delivery.contextView?.binding : undefined;
  const mismatch = current ? delivery.mismatch : result.contextMismatch;
  return <section data-review-pane="source" className="root-review-pane">
    <section className="root-review-card">
      <h3>交付依据</h3>
      <p>{new Date(result.createdAt).toLocaleString("zh-CN")} 提交 · {result.worktrees?.length ? "已记录 " + result.worktrees.length + " 处工作目录" : "本版未提供工作目录和文件变更记录"}</p>
      <details><summary>查看记录编号</summary><div>交付记录 <code>{result.id}</code> · 提交会话 <code>{result.sessionId}</code></div></details>
      {result.contextBasis && <div>提交依据 · 第 {result.contextBasis.version} 版共同需求</div>}
      {binding && <div>当前任务要求 · 第 {binding.version} 版共同需求</div>}
      {mismatch && <div className="root-review-risk">{mismatch}</div>}
      {result.contextResolution && <div>差异处理 · {result.contextResolution.explanation}</div>}
      {!!result.prerequisiteResultIds?.length && <details><summary>前置交付版本 · {result.prerequisiteResultIds.length} 项</summary><ul>{result.prerequisiteResultIds.map(id => <li key={id}><code>{id}</code></li>)}</ul></details>}
    </section>
    {!!result.worktrees?.length && <section className="root-review-card">
      <h3>提交时记录的工作树</h3>
      {result.worktrees.map((tree, i) => {
        const workspaceId = tree.workspaceId ?? tasks.find(task => task.id === tree.taskId)?.workspaceId;
        const commit = tree.headCommit;
        const canReviewCommit = !!workspaceId && isCommitRef(commit) && isCommitRef(tree.baseCommit) && commit !== tree.baseCommit;
        return <details className="root-review-child" key={`${tree.sessionId}/${tree.resultId}/${i}`}>
          <summary>{tree.title || tree.cwd} <span>{tree.changedPaths?.length ? tree.changedPaths.length + " 个文件有变更" :
            tree.changedPaths && !tree.workingTreeDirty && tree.headCommit && tree.baseCommit === tree.headCommit ? "无文件变更" : "未记录变更清单"}{tree.workingTreeDirty && " · 含未提交改动"}</span></summary>
          <p>{tree.baseCommit?.slice(0, 10) || "未记录基线"} → {tree.headCommit?.slice(0, 10) || "未记录检出版本"}</p>
          <details><summary>完整路径与版本标识</summary><dl className="root-review-source-meta">
            <dt>目录</dt><dd><code>{tree.cwd}</code></dd>
            <dt>基线</dt><dd><code>{tree.baseCommit}</code></dd>
            {tree.headCommit && <><dt>检出提交</dt><dd><code>{tree.headCommit}</code></dd></>}
            {tree.resultId && <><dt>下级交付</dt><dd><code>{tree.resultId}</code></dd></>}
            {tree.changeDigest && <><dt>变更摘要哈希</dt><dd><code>{tree.changeDigest}</code></dd></>}
          </dl></details>
          {canReviewCommit && <button type="button" className="link-btn" onClick={() => openReview({ workspaceId, worktreeSessionId: tree.sessionId, base: tree.baseCommit, commit })}>查看记录提交之间的代码差异</button>}
          {!!tree.changedPaths?.length && <details><summary>记录的变更文件 · {tree.changedPaths.length} 个</summary><ul>{tree.changedPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul></details>}
          {!!tree.integrations?.length && <details><summary>接入记录 · {tree.integrations.length} 项</summary><ul>{tree.integrations.map(item => <li key={item.operationId}><code>{item.prerequisiteResultId}</code> · {{ git: "Git 已核对", "needs-review": "待核对", reviewed: "已人工核对", returned: "已退回" }[item.verification]} · <code>{item.evidence.kind === "commit" ? item.evidence.commit : item.evidence.evidenceRef}</code>{item.review && <Markdown source={item.review.text} />}</li>)}</ul></details>}
        </details>;
      })}
      <p className="side-note">文件清单取自交付记录。未提交改动需通过本版附带的证据查看。</p>
    </section>}
  </section>;
}
