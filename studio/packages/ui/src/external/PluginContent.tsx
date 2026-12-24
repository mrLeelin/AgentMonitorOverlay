import type { ExternalPermission, ExternalResponse, ExternalStatus, Workspace } from "@amo-studio/protocol";
import "./external.css";

export const permissions: Record<ExternalPermission, string> = {
  storage: "读写该插件的本机数据",
  "tasks.read": "读取所选工作区的任务标题和所在列",
  "tasks.create": "提议创建任务，每次需你确认",
  "notifications.send": "在工作台显示通知",
  tools: "向会话提供只读工具",
  events: "接收任务变更事件",
};

export function needsWorkspace(grants: ExternalPermission[]) {
  return grants.includes("tasks.read") || grants.includes("tasks.create");
}

export function workspaceFor(workspaces: readonly Workspace[], id?: string) {
  return workspaces.find(w => w.id === id && !w.archivedAt);
}

// A revision owns its grants, drafts, responses and pending proposals. Drop them together
// when another window changes the installation or a bound project disappears.
export function pluginKey(plugin: ExternalStatus, workspaces: readonly Workspace[]) {
  const workspace = workspaceFor(workspaces, plugin.workspaceId);
  return JSON.stringify([plugin.manifest.id, plugin.revision, plugin.enabled, plugin.workspaceId, workspace?.path]);
}

export function PluginContent({ result }: { result: ExternalResponse }) {
  return <div className="external-content" dir="auto">
    {result.text && <div>{result.text}</div>}
    {result.view && <>
      <strong>{result.view.title}</strong>
      <dl>{result.view.rows.map(({ label, value }, i) => <div key={i}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </>}
    {!result.text && !result.view && !result.task && "已执行，没有返回内容。"}
  </div>;
}
