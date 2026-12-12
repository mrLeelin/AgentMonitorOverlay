import { useId } from "react";
import { projectWorkspaces, topicWorkspaceIds, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconFolder } from "../chat/icons.js";
import { TopBarName } from "./TopBarName.js";

export function TopicProjects({ topic, tasks, workspaces }: {
  topic: Topic;
  tasks: readonly Task[];
  workspaces: readonly Workspace[];
}) {
  const id = useId();
  const activeProjects = projectWorkspaces(workspaces);
  const byId = new Map(activeProjects.map((project) => [project.id, project]));
  const projects = topicWorkspaceIds(topic, tasks, activeProjects).map((projectId) => byId.get(projectId)!);
  const first = projects[0];
  const title = <TopBarName key={topic.title} className="brand-scope" name={topic.title} />;
  if (!first) {
    return <>{title}<span className="topic-projects-chip topic-projects-empty">
      <IconFolder />
      <span className="topic-projects-name">暂无关联项目</span>
    </span></>;
  }

  return <>
    <button type="button" className="tb-topic" popoverTarget={id} aria-label={topic.title + "，查看关联项目"}>
      {title}<IconChevronDown />
    </button>
    <button type="button" className="topic-projects-chip" popoverTarget={id}
      aria-label={`关联项目（${projects.length} 个）：${first.name}`}>
      <IconFolder />
      <span className="topic-projects-label">关联项目</span>
      <TopBarName key={first.name} className="topic-projects-name" name={first.name} />
      {projects.length > 1 && <span className="topic-projects-more">+{projects.length - 1}</span>}
      <IconChevronDown />
    </button>
    <div id={id} className="topic-projects-popover" popover="auto" role="region" aria-label="专题关联项目">
      <div className="tb-topic-title">{topic.title}</div>
      <h2>关联项目 · {projects.length}</h2>
      <ul>
        {projects.map((project) => <li key={project.id}><IconFolder /><span>{project.name}</span></li>)}
      </ul>
    </div>
  </>;
}
