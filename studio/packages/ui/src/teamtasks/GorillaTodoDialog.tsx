import { useState } from "react";
import type { GorillaCardSelection, Topic, Workspace } from "@amo-studio/protocol";
import { IconFolder, IconHash, IconPlus, IconX } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import "../lib/create-dialog.css";

type Destination = { workspaceId: string } | { topicId: string; workspaceId?: string };

export function GorillaTodoDialog({ link, card, projects, topics, onClose, onOpen }: {
  link: HostLink; card: GorillaCardSelection; projects: readonly Workspace[]; topics: readonly Topic[];
  onClose(): void; onOpen(taskId: string): void;
}) {
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const visibleTopics = topics.filter((topic) => !topic.archivedAt && matches(topic.title));
  const visibleProjects = projects.filter((project) => matches(project.name));

  async function create(target: Destination, name: string) {
    if (saving) return;
    setSaving(true);
    setError("");
    const { itemId, projectId, key, title, description } = card;
    try {
      const result = await call(link, "POST /api/team-board/gorilla/cards/:itemId/todo", { itemId }, { projectId, key, title, description, ...target });
      showToast(result.existing ? `「${name}」已有这张任务，已打开。` : `已在「${name}」创建待办。`);
      onOpen(result.taskId);
    } catch (cause) {
      setError(teamBoardMessage(cause));
      setSaving(false);
    }
  }

  return <Modal portal labelledBy="gorilla-todo-title" className="create-dialog gorilla-todo" backdropClassName="create-dialog-backdrop" busy={saving} onClose={onClose}>
    <div data-dialog-grip="" className="create-dialog-head">
      <h2 id="gorilla-todo-title">创建本地待办</h2>
      <button type="button" className="create-dialog-close" aria-label="关闭" disabled={saving} onClick={onClose}><IconX /></button>
    </div>
    <div className="gorilla-todo-source" title={card.title}><strong>{card.key}</strong> {card.title}</div>
    <p>点击项目或专题即可创建。任务会话可读取原单和附件，不派工，不同步状态。</p>
    <input autoFocus type="search" className="field create-dialog-input" aria-label="搜索项目或专题" placeholder="搜索项目或专题" value={query} onChange={(e) => setQuery(e.target.value)} />
    <div className="create-dialog-body">
      {visibleProjects.length > 0 && <section aria-label="项目">
        <h3>项目</h3>
        {visibleProjects.map((project) => <button type="button" key={project.id} title={project.path} disabled={saving} onClick={() => void create({ workspaceId: project.id }, project.name)}>
          <IconFolder /><span>{project.name}</span><IconPlus />
        </button>)}
      </section>}
      {visibleTopics.length > 0 && <section aria-label="专题">
        <h3>专题</h3>
        {visibleTopics.map((topic) => {
          const linked = projects.filter((project) => topic.workspaceIds.includes(project.id));
          const project = linked.length === 1 ? linked[0] : undefined;
          return <button type="button" key={topic.id} title={topic.title} disabled={saving} onClick={() => void create({ topicId: topic.id, workspaceId: project?.id }, topic.title)}>
            <IconHash /><span>{topic.title}</span><small>{project?.name ?? "暂不指定项目"}</small><IconPlus />
          </button>;
        })}
      </section>}
      {!visibleTopics.length && !visibleProjects.length && <p>{query.trim() ? "没有匹配的项目或专题。" : "请先在左栏新建项目或专题。"}</p>}
    </div>
    {error && <p className="form-error create-dialog-error" role="alert">{error}</p>}
  </Modal>;
}
