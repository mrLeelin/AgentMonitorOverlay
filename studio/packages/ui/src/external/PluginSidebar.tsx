import { useEffect, useState } from "react";
import type { ExternalResponse, ExternalSignal, ExternalStatus, Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { onHostEvent } from "../host/events.js";
import { useLiveResource, type LiveOptions } from "../host/live.js";
import { showToast } from "../lib/toast.js";
import { useSettings } from "../settings/useSettings.js";
import { needsWorkspace, PluginContent, pluginKey, workspaceFor } from "./PluginContent.js";

function matches(plugin: ExternalStatus, event: ExternalSignal) {
  return plugin.enabled && plugin.manifest.id === event.pluginId && plugin.revision === event.revision;
}

export function usePluginNotifications(link: HostLink | null) {
  useEffect(() => {
    if (!link) return;
    return onHostEvent(event => {
      if (event.type !== "external-plugin.updated" || !event.notification) return;
      const source = useSettings.peek(link)?.externalPlugins?.find(p => matches(p, event));
      if (!source?.grants.includes("notifications.send")) return;
      showToast({ key: "external/" + event.pluginId, text: `外部插件 [${event.pluginId}] · ${source.manifest.name}｜${event.notification}` });
    });
  }, [link]);
}

type SidebarProps = {
  link: HostLink;
  plugins: readonly ExternalStatus[];
  workspaces: readonly Workspace[];
  workspaceId?: string;
};

export function PluginSidebar({ link, plugins, workspaces, workspaceId }: SidebarProps) {
  const panels = plugins.filter(p => p.enabled && p.manifest.contributes.sidebar &&
    (!needsWorkspace(p.grants) || (!!workspaceFor(workspaces, p.workspaceId) && (!workspaceId || workspaceId === p.workspaceId))));
  if (!panels.length) return null;
  return <section className="nav-section-box external-sidebar" aria-label="外部插件">
    <div className="nav-head"><span>外部插件</span><div className="nav-rule" /></div>
    {panels.map(plugin => <Panel key={pluginKey(plugin, workspaces)} link={link} plugin={plugin}
      workspace={workspaceFor(workspaces, plugin.workspaceId)} />)}
  </section>;
}

function Panel({ link, plugin, workspace }: { link: HostLink; plugin: ExternalStatus; workspace?: Workspace }) {
  const { id, name, contributes } = plugin.manifest;
  const [open, setOpen] = useState(false);
  const label = contributes.sidebar?.label;
  return <div>
    <button className="nav-row nav-shortcut" data-testid={`external-sidebar-${id}`} title={`${name} · ${id}`}
      aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <IconChevronDown /> : <IconChevronRight />}
      <bdi className="name">{label}</bdi>
    </button>
    {open && <div className="external-panel" data-testid={`external-panel-${id}`}>
      <div className="settings-hint">{id}{workspace && <> · {workspace.name}</>}</div>
      {plugin.state === "faulted" ? <div role="alert">{plugin.error || "插件异常，请到设置中重试。"}</div> :
        <PanelBody link={link} plugin={plugin} />}
    </div>}
  </div>;
}

type PanelState = { result: ExternalResponse } | { error: string } | null;

// Host emits these signals after writes and events. Read-only panel requests don't
// generate them, so a refresh can't trigger another one.
export function panelOptions(link: HostLink, plugin: ExternalStatus): LiveOptions<PanelState> {
  const { revision, manifest: { id } } = plugin;
  return {
    initial: null, reset: true,
    load: async () => {
      try {
        return { result: await call(link, "POST /api/external-plugins/:id/invoke", { id }, { revision, kind: "panel", id: "sidebar" }) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    reloadOn: event => event.type === "external-plugin.updated" && matches(plugin, event),
  };
}

function PanelBody({ link, plugin }: { link: HostLink; plugin: ExternalStatus }) {
  const [state, setState, reload] = useLiveResource(panelOptions(link, plugin), [link, plugin.revision, plugin.manifest.id]);
  return <>
    {!state ? <span role="status">正在读取…</span> : "result" in state ?
      <PluginContent result={state.result} /> : <div role="alert">{state.error}</div>}
    <button className="btn-ghost small" disabled={!state} onClick={() => { setState(null); reload(); }}>刷新</button>
  </>;
}
