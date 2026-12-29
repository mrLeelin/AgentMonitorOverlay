import { useState, type ReactNode } from "react";
import { taskManagement, type Id, type Session, type Task, type Topic } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { COLUMN_NAMES } from "../lib/status.js";
import { taskInfoSurface, topicSurface } from "../board/botMaterials.js";
import { TaskContext } from "./TaskContext.js";
import { WAITING_HINT } from "./prerequisites.js";

/**
 * V4-A 只读指挥链（2026-12-29 用户定）：
 * - 普通独立卡（非主控、无直属主控、无交付验收且无前置等待）完全不渲染。
 * - 纯只读查看与跳转定位，不在此处设置或修改主控归属。
 */
export function TaskGovernanceChain({
  link,
  task,
  tasks,
  session,
  bots,
  isCopy,
  topicIsLive,
  taskTopic,
  waitingOn,
  rootDeliveryBanner,
  onOpenTask,
  onOpenCanvas,
}: {
  link: HostLink;
  task: Task;
  tasks: readonly Task[];
  session: Session | null;
  bots: readonly { id: Id; avatar?: string | null }[];
  isCopy: boolean;
  topicIsLive: boolean;
  taskTopic?: Topic;
  waitingOn: readonly string[];
  rootDeliveryBanner?: ReactNode;
  onOpenTask(id: Id): void;
  onOpenCanvas?(): void;
}) {
  const [treeOpen, setTreeOpen] = useState(false);
  const manager = task.managerTaskId ? tasks.find((t) => t.id === task.managerTaskId) : undefined;
  const hasChain = !!(task.lead || task.managerTaskId);
  const hasGovernance = hasChain || !!rootDeliveryBanner || waitingOn.length > 0;
  if (!hasGovernance) return null;

  const tree = task.lead ? taskManagement(tasks, task.id) : null;
  const managerTerm = manager?.botLead?.kind === "appointed" ? manager.botLead.term : undefined;
  const managerBot = managerTerm ? bots.find((b) => b.id === managerTerm.botId) : undefined;
  const selfTerm = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const selfBot = selfTerm ? bots.find((b) => b.id === selfTerm.botId) : undefined;
  const canLocateCanvas = !isCopy && topicIsLive && !task.archivedAt && !!onOpenCanvas && !!taskTopic;

  const managementSummary = task.lead && !task.managerTaskId
    ? "总主控"
    : manager
      ? `直属主控 · ${manager.title || "未命名主控"} · ${manager.id}`
      : task.managerTaskId
        ? "直属主控 · 暂不可读"
        : "直属主控 · 未分配";

  const descendants = tree ? new Set(tree.descendants.map((t) => t.id)) : new Set<Id>();
  const renderBranch = (parentId: Id, depth: number, seen: ReadonlySet<Id>): ReactNode =>
    tasks
      .filter((t) => descendants.has(t.id) && t.managerTaskId === parentId && !seen.has(t.id))
      .map((t) => {
        const nextSeen = new Set([...seen, t.id]);
        const childTerm = t.botLead?.kind === "appointed" ? t.botLead.term : undefined;
        const childBot = childTerm ? bots.find((b) => b.id === childTerm.botId) : undefined;
        return (
          <div key={t.id} className="gov-tree-item-wrap">
            <button
              type="button"
              className="gov-tree-row"
              style={{ paddingLeft: 6 + depth * 12 }}
              onClick={() => onOpenTask(t.id)}
              title={`打开${t.lead ? "主控" : "执行卡"}：${t.title || "未命名任务"}`}
            >
              <span className="gov-tree-row-main">
                {childTerm ? (
                  <BotAvatar botId={childTerm.botId} name={childTerm.name} avatar={childTerm.avatar ?? childBot?.avatar} size={14} />
                ) : (
                  <span className={`gov-tree-dot${t.lead ? " lead" : ""}`} aria-hidden="true" />
                )}
                <span className="gov-tree-title">{t.title || "未命名任务"}</span>
              </span>
              <span className="gov-tree-col">{t.lead ? "中控" : COLUMN_NAMES[t.column]}</span>
            </button>
            {renderBranch(t.id, depth + 1, nextSeen)}
          </div>
        );
      });

  return (
    <div className="task-hub-gov gov-chain-root" data-testid="task-governance-chain">
      {rootDeliveryBanner}

      {hasChain && (
        <div className="gov-chain" {...taskInfoSurface(task, "主控归属", managementSummary, "松手引用主控归属 · 不更改")}>
          {task.managerTaskId && (
            <div className="gov-node">
              <div className="gov-rail" aria-hidden="true">
                <span className="gov-dot lead" />
                <span className="gov-line" />
              </div>
              <div className="gov-body">
                {manager ? (
                  <button
                    type="button"
                    className="gov-node-row"
                    data-testid="gov-manager-link"
                    onClick={() => onOpenTask(manager.id)}
                    title={`直属主控：${manager.title || "未命名主控"}（点击打开）`}
                  >
                    <span className="gov-node-who">
                      {managerTerm ? (
                        <BotAvatar botId={managerTerm.botId} name={managerTerm.name} avatar={managerTerm.avatar ?? managerBot?.avatar} size={16} />
                      ) : (
                        <span className="gov-local-icon" aria-hidden="true">
                          <svg width="11" height="11" viewBox="0 0 24 24"><path d="M3 18h18M4 15l2-9 6 4 6-4 2 9z" /></svg>
                        </span>
                      )}
                      <span className="gov-node-name">{manager.title || "未命名主控"}</span>
                      <span className="gov-node-role">{manager.managerTaskId ? "中控" : "总主控"}</span>
                    </span>
                    <span className="gov-jump-hint" aria-hidden="true">打开 ↗</span>
                  </button>
                ) : (
                  <span className="gov-node-muted">直属主控 · 暂不可读</span>
                )}
              </div>
            </div>
          )}

          {task.lead && (
            <div className="gov-node">
              <div className="gov-rail" aria-hidden="true">
                <span className="gov-dot lead" />
                <span className="gov-line" />
              </div>
              <div className="gov-body">
                <div className="gov-node-static">
                  <span className="gov-node-who">
                    {selfTerm ? (
                      <BotAvatar botId={selfTerm.botId} name={selfTerm.name} avatar={selfTerm.avatar ?? selfBot?.avatar} size={16} />
                    ) : (
                      <span className="gov-local-icon" aria-hidden="true">
                        <svg width="11" height="11" viewBox="0 0 24 24"><path d="M3 18h18M4 15l2-9 6 4 6-4 2 9z" /></svg>
                      </span>
                    )}
                    <span className="gov-node-name">{task.managerTaskId ? "中控（当前）" : "总主控（当前）"}</span>
                  </span>
                  <span className="gov-role-badge">{task.managerTaskId ? "二级主控" : "管理根"}</span>
                </div>
              </div>
            </div>
          )}

          {!isCopy && (
            <div className="gov-node">
              <div className="gov-rail" aria-hidden="true">
                <span className="gov-dot ctx" />
                <span className="gov-line" />
              </div>
              <div className="gov-body">
                <TaskContext link={link} task={task} tasks={tasks} session={session} variant="chain" />
              </div>
            </div>
          )}

          {task.lead && tree ? (
            <div className="gov-node">
              <div className="gov-rail" aria-hidden="true">
                <span className="gov-dot self" />
              </div>
              <div className="gov-body last">
                <div className="gov-foot-row">
                  <button
                    type="button"
                    className="gov-node-row gov-tree-toggle"
                    aria-expanded={treeOpen}
                    disabled={tree.descendants.length === 0}
                    onClick={() => setTreeOpen((v) => !v)}
                    data-testid="gov-tree-toggle"
                  >
                    <span className="gov-foot-label">
                      {tree.descendants.length > 0
                        ? `下辖 ${tree.directLeadCount > 0 ? `${tree.directLeadCount} 主控 · ` : ""}${tree.workerCount} 执行`
                        : "暂无下辖任务"}
                    </span>
                    {tree.descendants.length > 0 && (
                      <span className="gov-tree-caret" aria-hidden="true">{treeOpen ? "▾" : "▸"}</span>
                    )}
                  </button>
                  {canLocateCanvas && (
                    <button type="button" className="gov-canvas-btn" {...topicSurface(taskTopic, tasks)} onClick={onOpenCanvas} title="在专题画布定位">
                      <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3" /></svg>
                      画布
                    </button>
                  )}
                </div>
                {treeOpen && tree.descendants.length > 0 && (
                  <div className="gov-tree" data-testid="gov-readonly-tree">
                    {renderBranch(task.id, 0, new Set([task.id]))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="gov-node">
              <div className="gov-rail" aria-hidden="true">
                <span className="gov-dot self" />
              </div>
              <div className="gov-body last">
                <div className="gov-foot-row">
                  <span className="gov-foot-label">当前执行卡</span>
                  {canLocateCanvas && (
                    <button type="button" className="gov-canvas-btn" {...topicSurface(taskTopic, tasks)} onClick={onOpenCanvas} title="在专题画布定位">
                      <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3" /></svg>
                      画布
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {waitingOn.length > 0 && (
        <span className="gov-waiting task-waiting" data-testid="task-waiting" title={WAITING_HINT} {...taskInfoSurface(task, "等待前置", waitingOn.join("、"))}>
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg>
          <span>等待前置：{waitingOn.join("、")}</span>
        </span>
      )}
    </div>
  );
}
