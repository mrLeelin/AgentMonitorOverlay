import { movableDialog } from "../lib/dialogMove.js";
import { workbenchEntries } from "../shell/entries.js";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { isCommon, type StateSnapshot, type StudioSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { ModelsPage } from "./ModelsPage.js";
import { ExecutionPlanPage } from "./ExecutionPlanPage.js";
import { NetworkPage } from "./NetworkPage.js";
import { TopicMemoryPage } from "./TopicMemoryPage.js";
import { ExecutionPermissionsPage } from "./ExecutionPermissionsPage.js";
import { RoutingGroupsPage } from "./RoutingGroupsPage.js";
import { FeaturesSection } from "./FeaturesSection.js";
import { DevUiSection } from "./DevUi.js";
import { ExperimentalSection } from "./ExperimentalSection.js";
import { ScratchpadSettings } from "../scratchpad/ScratchpadSettings.js";
import { DataPage } from "./DataPage.js";
import { WorktreesPage } from "./WorktreesPage.js";
import { QuotaPage } from "./QuotaPage.js";
import { PluginInstaller } from "../external/PluginInstaller.js";
import { InternalPluginsPage, type PluginListState } from "./InternalPluginsPage.js";
import { ExternalPluginsPage } from "../external/ExternalPluginsPage.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { MaintenancePage } from "./MaintenancePage.js";
import { DevicesPage } from "../devices/DevicesPage.js";
import { VersionDot } from "./ToolVersions.js";
import { DutyPage } from "./DutyPage.js";
import { McpPage } from "./McpPage.js";
import { AppearancePage } from "./AppearancePage.js";
import { FolderAccessSection } from "./FolderAccessSection.js";
import { setScrollOnSend, setTranscriptView, TRANSCRIPT_VIEW_HINTS, TRANSCRIPT_VIEW_LABELS, useScrollOnSend, useTranscriptView, type TranscriptView } from "../chat/prefs.js";
import { setRunningGroupEnabled, useRunningGroupPref } from "../board/AgentInboxNav.js";
import { setNotifyPref, useNotifyPrefs } from "../lib/sessionNotify.js";
import { setWorkflowPref, useWorkflowPrefs } from "../lib/workflowPrefs.js";
import { useChatSettings } from "../chat/cli/chatSettings.js";
import { CHAT_SHORTCUTS, FOLLOWUP_MODES, TODO_SHORTCUTS, setChatShortcuts, todoCtrlConflict, useEnterMode, useFollowupMode, useNewlineShortcut, useTodoShortcut } from "../chat/inputPrefs.js";
import { defaultFolder, setDefaultFolder } from "../lib/profiles.js";
import { pickDirectory } from "../folders/FolderPicker.js";
import { GitEditorPage } from "./GitEditorPage.js";
import { PromptTemplateManager } from "../attach/PromptTemplateDialog.js";
import { SkillsPage } from "./SkillsPage.js";
import { BotsPage } from "../bots/BotsPage.js";
import type { Session } from "@amo-studio/protocol";
import { IconArrowDown, IconCheck, IconChevronRight, IconGlobe, IconPlan, IconRead, IconReply, IconSearch, IconShield, IconSparkle, IconTerminal, IconTrash, IconX } from "../chat/icons.js";
import { PageActionsSlot } from "./PageActions.js";
import { SettingCard, SettingField, SettingSwitch } from "./SettingField.js";
import type { GorillaSettingsTarget } from "../platforms/gorilla/navigation.js";

import { GROUPS, matchingFields, isPluginSettingsPage, type SettingsTargetPage, type PluginFilter, matchedKeyword, pageAvailable, pageMeta, pinnedPages, settingsPages, type SettingsPage, type SettingsGroup, type SettingsLayout } from "./catalog.js";

/** 页头说明 (2026-11-23 设置整理): the paragraph each page opened with, moved word for word under the page's title. */
const INTROS: Partial<Record<SettingsPage, string>> = {
  scratchpad: "便签是独立的小程序，跟 Studio 一起安装。Studio 重启不会关掉它，它的设置也在它自己那里（托盘图标右键 → 设置…）。",
  appearance: "深色和浅色作为不同皮肤管理：选一套预设或自由组合配色、背景、阅读与机器人状态，保存后 Studio 各窗口同步生效。",
  "topic-memory": "各专题独立保存记忆。只整理新增内容。",
  routing: "主控派任务和普通会话开子会话共用这里的模型、强度和 Fast。开子会话时可在输入框 @派工组，未指定时用默认组。交给 Bot 的行为仅用于主控派任务。",
  "prompt-templates": "管理全局和各项目的常用提示词。在输入框中输入 /，选择「提示词模板…」即可粘入。",
  quota: "Studio 能跟踪的额度：GPT、Claude 订阅的用量，和设置了余额查询的渠道（在 设置 → 模型 里给渠道选查询方式）。左下角点开能看每个窗口剩多少、什么时候重置。",
  mcp: "会话除了 Studio 自带的 amo，还能用哪些 MCP。这里是全局的默认；某个项目可以在「编辑项目」里另外开关，单个会话可以在任务右侧的「环境 → MCP → 会话设置」里开关。改了以后，正在运行的 Claude 会话下一次调用工具就能用上 Studio 里加的；换掉本机配置的那几个，要等这一轮回复结束后从下一条消息起生效。DeepSeek 会话从下一条消息起生效。Codex 只用 Studio 里加的、全局开着的，要等 Codex 下次启动（比如重启 Studio）才生效，也不能按项目或会话开关。",
  skills: "集中浏览本机与项目中的技能，找到需要的工作方法。",
  plugins: "内部插件随工作台提供，可启用或停用。安装或升级请切换到「外部插件」，并核对来源和权限。",
  "git-editor": "点击任务标题下的分支名，用这里选的 Git 编辑器打开该项目的仓库。",
  duty: "到点了就做一件事：开一个会话、跑一条命令，或者 Studio 自带的任务。等待和计时不用模型，只有动作是开会话时才用额度；同一项上一次还没结束，这次就跳过。Studio 退出时值守也停。",
  experimental: "还在试的新功能，默认都关着。打开后入口才出现；用着别扭、出错可以随时关掉，关掉不影响任务和会话的数据。",
  data: "可恢复或彻底删除已归档的项目、专题、任务和会话。手动删除只清理 Studio 数据，原工程和模型 CLI 保存的对话会保留。",
  worktrees: "管理 AMO 创建的工作树，配置创建位置、检出范围、分支和自动清理。可在「工作树设置」中选择具体项目，编辑按需检出规则。",
};

// The page and expanded groups last open, for the next time 设置 opens in this window.
let lastPage: SettingsPage = "chat";
let lastExpanded: ReadonlySet<SettingsGroup> = new Set(["general"]);

export function SettingsDialog({ link, state, settings, page: target, startBotId, startRoutingId, startWorktreeProject, gorillaTarget, currentSessionId, onGorillaConnected, onClose, onOpenBotChat, onOpenTask }: { link: HostLink; /** The window's live snapshot (值守's forms offer its tasks, projects and models). */ state: StateSnapshot; settings: StudioSettings | null; /** Opens on this page. */ page?: SettingsTargetPage; startBotId?: string; startRoutingId?: string; startWorktreeProject?: string; gorillaTarget?: GorillaSettingsTarget; currentSessionId?: string; onGorillaConnected?: GorillaSettingsTarget["onConnected"]; onClose(): void; onOpenBotChat?: (session: Session) => void; onOpenTask?: (taskId: string, sessionId?: string) => void }) {
  const legacyPlugin = target === "internal-plugins" || target === "external-plugins";
  const startPage = legacyPlugin ? "plugins" : target;
  const [pluginFilter, setPluginFilter] = useState<PluginFilter>(legacyPlugin ? target : "all");
  const [selectedPage, setPage] = useState<SettingsPage>(startPage ?? lastPage);
  const [expanded, setExpanded] = useState<Set<SettingsGroup>>(() => {
    const next = new Set(lastExpanded);
    const group = startPage && pageMeta(startPage).group;
    if (group) next.add(group);
    return next;
  });
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const nav = useRef<HTMLElement>(null);
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const entries = workbenchEntries(settings);
  const pages = settingsPages(terms, settings);
  const results = searching ? pages.flatMap(p => {
    const labels = matchingFields(p.id, terms).filter(label => !label.startsWith("HDR") || window.amo?.hdr);
    return (labels.length ? labels : [null]).map(field => ({ id: p.id, field }));
  }) : [];
  const fallback = isPluginSettingsPage(selectedPage) ? "plugins" : "ui";
  const page = searching ? undefined : pageAvailable(selectedPage, settings) ? selectedPage : fallback;
  const content = useRef<HTMLDivElement>(null);
  const pluginList = useRef<{ list: PluginListState; top: number } | null>(null);
  const activeMeta = page ? pageMeta(page) : null;
  const ModulePage = activeMeta && "render" in activeMeta ? activeMeta.render : null;
  const activeGroup = GROUPS.find((g) => g.id === activeMeta?.group);
  const layout: SettingsLayout = activeMeta?.layout ?? "form";
  const [dir, setDir] = useState(settings?.commonWorkspace?.path ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const pluginSources = page === "plugins" && (
    <div className="settings-row" role="group" aria-label="插件来源">
      {([["all", "全部"], ["internal-plugins", "内部插件"], ["external-plugins", "外部插件"]] as const).map(([id, label]) =>
        <button key={id} type="button" className="chip" aria-pressed={pluginFilter === id} onClick={() => setPluginFilter(id)}>{label}</button>)}
    </div>
  );
  const size = useDialogSize("amo.settings.size", 640, 420);

  // 窗口缩小时底部入口始终固定，保持当前页签可见，不干预手动滚动和分组折叠。
  useLayoutEffect(() => {
    const list = nav.current;
    if (!list || !page) return;
    const reveal = () => {
      const tab = list.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!tab || tab.closest("[inert]")) return;
      const bounds = list.getBoundingClientRect(), item = tab.getBoundingClientRect();
      if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
      else if (item.top < bounds.top) list.scrollTop -= bounds.top - item.top;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [page]);

  useLayoutEffect(() => {
    if (page === "plugins" && content.current && pluginList.current) content.current.scrollTop = pluginList.current.top;
  }, [page]);

  useEffect(() => {
    if (settings && !pageAvailable(selectedPage, settings)) {
      setPage(fallback);
      if (fallback === "plugins") {
        setPluginFilter("internal-plugins");
        return;
      }
      setExpanded(prev => prev.has("general") ? prev : new Set(prev).add("general"));
    }
  }, [selectedPage, settings, fallback]);
  useEffect(() => { lastPage = selectedPage; lastExpanded = new Set(expanded); }, [selectedPage, expanded]);
  useEffect(() => setDir(settings?.commonWorkspace?.path ?? ""), [settings?.commonWorkspace?.path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // The trigger may still own focus before the popover's toggle event. Let Escape dismiss that layer first.
        if (content.current?.querySelector(".rg-page .effort-picker:popover-open")) return;
        if (searching) { setSearch(""); searchInput.current?.focus(); return; }
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInput.current?.focus();
        searchInput.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, searching]);

  async function saveCommon(value: string) {
    setBusy(true);
    setMessage(null);
    try {
      const next = await call(link, "PUT /api/settings", {}, { commonDir: value });
      setMessage({ text: `公共目录：${next.commonWorkspace.path}` });
    } catch (err) {
      setMessage({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function pick() {
    const chosen = await pickDirectory();
    if (chosen) setDir(chosen);
  }

  function open(next: SettingsPage, field?: string | null) {
    if (next === "plugins" && isPluginSettingsPage(selectedPage) && !searching) {
      if (!pluginList.current) setPluginFilter("internal-plugins");
    } else if (next === "plugins") {
      pluginList.current = null;
      setPluginFilter(search.includes("外部") ? "external-plugins" : search.includes("内部") ? "internal-plugins" : "all");
    }
    setSearch("");
    setPage(next);
    const group = pageMeta(next).group;
    if (group) setExpanded(prev => prev.has(group) ? prev : new Set(prev).add(group));
    setMessage(null);
    if (searching) requestAnimationFrame(() => {
      const row = field && content.current?.querySelector<HTMLElement>(`[data-setting-label="${CSS.escape(field)}"]`);
      if (row) {
        const control = row.querySelector<HTMLElement>("button[aria-checked=true], input[type=radio]:enabled:checked") ?? row.querySelector<HTMLElement>("input:enabled, select:enabled, button:enabled");
        (control ?? content.current)?.focus({ preventScroll: true });
        row.scrollIntoView({ block: "center" });
      } else content.current?.focus();
      document.getElementById(`settings-tab-${next}`)?.scrollIntoView({ block: "nearest" });
    });
  }

  function toggleGroup(group: SettingsGroup) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }

  return (
    <div className="modal-backdrop settings-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={movableDialog} className="modal settings-modal" role="dialog" aria-modal="true" aria-label="设置" style={size.style}>
        <div className="settings-body">
          <div className="settings-sidebar">
            <div className="settings-sidebar-head">
              <div data-dialog-grip="" className="settings-sidebar-title-row">
                <span className="settings-title" aria-hidden="true">设置</span>
                {searching && <span className="settings-pill brand" aria-hidden="true">匹配 {results.length}</span>}
              </div>
              <div className="settings-search">
                <span className="settings-search-icon" aria-hidden="true"><IconSearch /></span>
                <input
                  ref={searchInput}
                  className="field"
                  type="search"
                  aria-label="搜索设置"
                  placeholder="搜索设置…"
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && results[0]) {
                      e.preventDefault();
                      open(results[0].id, results[0].field);
                    }
                    if (e.key === "Escape" && search) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearch("");
                    }
                  }}
                />
                {!search && <span className="settings-search-kbd" aria-hidden="true">Ctrl K</span>}
                {search && <button type="button" className="settings-search-clear" aria-label="清空设置搜索" onClick={() => {
                  setSearch("");
                  searchInput.current?.focus();
                }}><IconX /></button>}
              </div>
            </div>
            <nav ref={nav} className="settings-nav" aria-label="设置分类" onKeyDown={(e) => {
              const target = e.target as HTMLElement;
              if (!["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
              const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")].filter((b) => !b.closest("[inert]"));
              const index = buttons.indexOf(target as HTMLButtonElement);
              if (index < 0) return;
              e.preventDefault();
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                if (searching) return;
                const group = target.closest<HTMLElement>("[data-settings-group]")!.dataset.settingsGroup as SettingsGroup;
                if (e.key === "ArrowRight" && !expanded.has(group)) toggleGroup(group);
                if (e.key === "ArrowLeft" && expanded.has(group)) {
                  document.getElementById(`settings-group-${group}`)?.focus();
                  toggleGroup(group);
                }
                return;
              }
              const next = buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]!;
              next.focus();
              if (!searching && next.dataset.page) open(next.dataset.page as SettingsPage);
            }}>
              {GROUPS.map((group) => {
                const children = pages.filter((p) => p.group === group.id);
                if (!children.length) return null;
                const isOpen = searching || expanded.has(group.id);
                return <div className="settings-group" data-settings-group={group.id} key={group.id}>
                  {searching ? <div className="settings-group-label"><group.icon />{group.label}</div> : <button
                    type="button"
                    className="settings-group-toggle"
                    id={`settings-group-${group.id}`}
                    aria-expanded={isOpen}
                    aria-controls={`settings-group-pages-${group.id}`}
                    data-current={activeGroup?.id === group.id ? "true" : undefined}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <group.icon />
                    {group.label}
                    <span className="settings-group-arrow" aria-hidden="true"><IconChevronRight /></span>
                  </button>}
                  <div className="settings-group-reveal" data-expanded={isOpen}>
                    <div className="settings-group-pages" id={`settings-group-pages-${group.id}`} inert={!isOpen} aria-hidden={!isOpen} role="tablist" aria-label={group.label} aria-orientation="vertical">
                      <div className="settings-group-tabs">
                        {children.map((p) => {
                          const kw = searching ? matchedKeyword(p, terms) : null;
                          return (
                            <button
                              key={p.id}
                              type="button"
                              role="tab"
                              id={`settings-tab-${p.id}`}
                              aria-label={p.label}
                              aria-selected={page === p.id}
                              aria-controls="settings-page"
                              data-page={p.id}
                              tabIndex={searching || page === p.id ? 0 : -1}
                              className="settings-tab"
                              onClick={() => open(p.id, results.find(r => r.id === p.id)?.field)}
                            >
                              <span>{p.label}</span>
                              {kw && <span className="settings-tab-match" aria-hidden="true">{kw}</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>;
              })}
            </nav>
            <div className="settings-sidebar-foot">
              {pinnedPages.filter(item => pageAvailable(item.id, settings)).map(item => (
                <button type="button" key={item.id} id={`settings-tab-${item.id}`} className="settings-foot-btn" title={item.id === "maintenance" ? "查看工具版本、运行环境和 CLI 更新" : undefined} aria-controls="settings-page"
                  aria-current={page === item.id ? "page" : undefined} onClick={() => open(item.id)}>
                  {item.id === "plugins" ? <IconTerminal /> : item.id === "maintenance" ? <VersionDot /> : <IconGlobe />}
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="settings-page" id="settings-page" role={activeMeta?.group === null ? "region" : page ? "tabpanel" : undefined} aria-labelledby={page ? `settings-tab-${page}` : undefined} key={page}>
            <header data-dialog-grip="" className="settings-page-head">
              <div className="settings-page-titles">
                {activeGroup && <span className="settings-page-crumb" aria-hidden="true">{activeGroup.label}</span>}
                <div className="settings-page-title-row">
                  <h2 className="settings-page-title">{activeMeta?.label ?? "搜索结果"}</h2>
                  {page && isPluginSettingsPage(page) && settings?.internalPlugins && (
                    <button type="button" className="btn-ghost small settings-plugin-back" onClick={() => open("plugins")}>‹ 返回插件管理</button>
                  )}
                </div>
              </div>
              {page && <div className="settings-page-actions" ref={setActionsSlot} />}
              <button type="button" className="settings-close" onClick={onClose} aria-label="关闭设置" title="关闭设置"><IconX /></button>
            </header>
            <PageActionsSlot.Provider value={actionsSlot}>
              <div ref={content} tabIndex={-1} className="settings-page-content" data-layout={layout}>
                <div className="settings-page-inner">
                  {page ? INTROS[page] && <p className="settings-page-intro">{INTROS[page]}</p> : results.length ? (
                    <SettingCard title="按 Enter 打开首项">
                      {results.map(({ id, field }) => {
                        const meta = pageMeta(id);
                        const group = GROUPS.find(g => g.id === meta.group);
                        return <button type="button" key={id + field} className="settings-search-result" onClick={() => open(id, field)}>
                          <span>{field ?? meta.label}</span>
                          <span className="settings-hint">{[group?.label, field && meta.label].filter(Boolean).join(" / ")}</span>
                          <IconChevronRight />
                        </button>;
                      })}
                    </SettingCard>
                  ) : (
                    <div className="settings-search-empty" role="status">
                      <IconSearch />
                      <strong>没有匹配的设置</strong>
                      <span>试试其他关键词，例如「代理」「开关」「桌宠」。</span>
                    </div>
                  )}
                  {page === "network" && <NetworkPage link={link} value={settings?.network} />}
                  {page === "bots" && <BotsPage link={link} state={state} settings={settings} startBotId={startBotId} onOpenChat={onOpenBotChat} />}
                  {page === "ui" && <NotificationPage />}
                  {page === "chat" && <><ExecutionPermissionsPage link={link} settings={settings} /><ChatPreferences link={link} /><ExecutionPlanPage link={link} settings={settings} /></>}
                  {page === "safety" && <SafetyPage />}
                  {page === "appearance" && window.amo?.hdr && (
                    <SettingCard title="显示" extra={<span className="settings-pill">仅影响本机 Studio 与 Focus</span>}>
                      <HdrDisplayRow />
                    </SettingCard>
                  )}
                  {page === "appearance" && <AppearancePage link={link} profiles={state.profiles} />}

                  {page === "models" && <ModelsPage link={link} settings={settings} />}
                  {page === "topic-memory" && <TopicMemoryPage link={link} profiles={state.profiles} tasks={state.tasks} topics={state.topics} />}
                  {page === "routing" && <RoutingGroupsPage initialGroupId={startRoutingId} link={link} settings={settings} />}
                  {page === "prompt-templates" && <PromptTemplateManager link={link} projects={state.workspaces.filter((w) => !isCommon(w))} />}
                  {page === "quota" && <QuotaPage link={link} settings={settings} />}
                  {page === "plugins" && settings && <>
                    {settings.externalPlugins && pluginFilter === "external-plugins"
                      ? <PluginInstaller key={"installer:" + link.url} link={link} plugins={settings.externalPlugins}>{pluginSources}</PluginInstaller>
                      : pluginSources}
                    {pluginFilter !== "external-plugins" && (settings.internalPlugins
                      ? <InternalPluginsPage link={link} plugins={settings.internalPlugins} initialList={pluginList.current?.list} onOpenPage={(id, list) => {
                        pluginList.current = { list, top: content.current?.scrollTop ?? 0 };
                        open(id);
                      }} />
                      : <p className="settings-hint">当前 Host 不支持内部插件。</p>)}
                    {pluginFilter !== "internal-plugins" && <ExternalPluginsPage showInstaller={false} key={link.url} link={link} plugins={settings.externalPlugins} workspaces={state.workspaces} />}
                  </>}

                  {page === "common" && <DefaultFolderSection />}
                  {page === "git-editor" && <GitEditorPage link={link} />}
                  {page === "common" && (
                    <SettingCard title="公共目录" ariaLabel="公共目录">
                      <SettingField
                        label="公共工作目录"
                        htmlFor="settings-common-dir"
                        hint="没有指定项目的任务、调度 agent，以及没选项目的专题会话都在这个文件夹里运行。默认是数据目录下的 common 文件夹。"
                        stack
                      >
                        <div className="settings-row">
                          <input id="settings-common-dir" className="field mono" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="例如 D:\AMO\common" aria-label="公共目录" />
                          {window.amo?.pickDirectory && (
                            <button type="button" className="btn-ghost small" onClick={() => void pick()} disabled={busy}>
                              选择…
                            </button>
                          )}
                          <button type="button" className="btn-primary small" onClick={() => void saveCommon(dir.trim())} disabled={busy || !dir.trim() || dir.trim() === settings?.commonWorkspace?.path}>
                            保存
                          </button>
                        </div>
                        {message && (
                          <span className={message.error ? "form-error" : "settings-hint"} role={message.error ? "alert" : "status"} data-testid="settings-message">
                            {message.text}
                          </span>
                        )}
                      </SettingField>
                    </SettingCard>
                  )}
                  {page === "common" && <FolderAccessSection link={link} />}
                  {page === "features" && <FeaturesSection link={link} disabled={settings?.disabledFeatures ?? []} shellHelp={settings?.shellHelp ?? true} />}
                  {ModulePage && settings && <ModulePage link={link} state={state} settings={settings}
                    onOpenTask={onOpenTask}
                    currentSession={state.sessions.find(session => session.id === currentSessionId)}
                    targets={{ gorilla: { target: gorillaTarget, onConnected: onGorillaConnected } }} />}
                  {page === "experimental" && (
                    <>
                      <ExperimentalSection link={link} on={settings?.experimentalFeatures ?? []} />
                      <DevUiSection link={link} dir={settings?.devUiDir ?? null} />
                    </>
                  )}
                  {page === "scratchpad" && <ScratchpadSettings link={link} settings={settings} />}
                  {page === "data" && <DataPage link={link} />}
                  {page === "worktrees" && (
                    <WorktreesPage
                      link={link}
                      retentionDays={entries.orders ? settings?.planeWorktreeRetentionDays : undefined}
                      frameDays={entries.unity ? settings?.unityFrameRetentionDays : undefined}
                      worktreeSettings={settings?.worktrees}
                      refsEnabled={pageAvailable("refs-drive", settings) && !settings?.internalPlugins?.find(p => p.id === "refs-drive")?.stopping}
                      settingsPending={!settings}
                      workspaces={state.workspaces}
                      initialProject={startWorktreeProject}
                      onOpenTask={onOpenTask}
                    />
                  )}
                  {page === "duty" && <DutyPage link={link} state={state} />}
                  {page === "devices" && <DevicesPage state={state} />}
                  {page === "mcp" && <McpPage link={link} />}
                  {page === "skills" && <SkillsPage link={link} projects={state.workspaces.filter((w) => !isCommon(w) && !w.archivedAt)} />}
                  {page === "maintenance" && <MaintenancePage link={link} />}
                </div>
              </div>
            </PageActionsSlot.Provider>
          </div>
        </div>
        <span className="settings-grip" role="separator" aria-label="拖动改变设置窗口大小，双击恢复默认" title="拖动改变大小，双击恢复默认" data-testid="settings-grip" {...size.grip} />
      </div>
    </div>
  );
}

function NotificationPage() {
  const runningGroup = useRunningGroupPref();
  const notifyPrefs = useNotifyPrefs();
  const runningGroupId = useId();
  const notifyInAppId = useId();
  const notifySoundId = useId();
  return (
    <>
      <SettingCard title="通知" ariaLabel="通知">
        <SettingField
          icon={<IconSparkle />}
          iconTone="amber"
          label="应用内通知"
          htmlFor={notifyInAppId}
          hint="当其他后台会话完成、出错、需要批准或等你回答时，弹出带「前往处理」按钮的轻提醒。"
        >
          <input
            id={notifyInAppId}
            type="checkbox"
            className="settings-switch"
            checked={notifyPrefs.inApp}
            onChange={(e) => setNotifyPref("inApp", e.target.checked)}
          />
        </SettingField>
        <SettingField
          icon={<IconCheck />}
          iconTone="green"
          label="提示音"
          htmlFor={notifySoundId}
          hint="后台会话完成或等待人工处理时播放柔和的提示音。"
        >
          <input
            id={notifySoundId}
            type="checkbox"
            className="settings-switch"
            checked={notifyPrefs.sound}
            onChange={(e) => setNotifyPref("sound", e.target.checked)}
          />
        </SettingField>
      </SettingCard>

      <SettingCard title="顶栏与折叠栏动态" ariaLabel="顶栏与折叠栏动态">
        <SettingField
          icon={<IconPlan />}
          iconTone="cyan"
          label="顶栏「进行中」与折叠栏动态"
          htmlFor={runningGroupId}
          hint="在顶栏态势胶囊与 48px 折叠左栏中汇总正在运行的会话，并在宽面板里集中查看与跳转。"
        >
          <input
            id={runningGroupId}
            type="checkbox"
            className="settings-switch"
            checked={runningGroup}
            onChange={(e) => setRunningGroupEnabled(e.target.checked)}
          />
        </SettingField>
      </SettingCard>
    </>
  );
}

function SafetyPage() {
  const workflowPrefs = useWorkflowPrefs();
  const confirmArchiveId = useId();
  const confirmDeleteId = useId();
  return (
    <>
      <SettingCard title="任务操作">
        <SettingField
          icon={<IconShield />}
          iconTone="amber"
          label="归档确认"
          htmlFor={confirmArchiveId}
          hint="归档任务或会话前弹出确认框，关闭后点击归档将直接执行。"
        >
          <input
            id={confirmArchiveId}
            type="checkbox"
            className="settings-switch"
            checked={workflowPrefs.confirmArchive}
            onChange={(e) => setWorkflowPref("confirmArchive", e.target.checked)}
          />
        </SettingField>
        <SettingField
          icon={<IconTrash />}
          iconTone="red"
          label="清理与删除确认"
          htmlFor={confirmDeleteId}
          hint="清理干净的工作树或删除会话记录前弹出确认框（含未提交改动的工作树始终强制二次确认）。"
        >
          <input
            id={confirmDeleteId}
            type="checkbox"
            className="settings-switch"
            checked={workflowPrefs.confirmDelete}
            onChange={(e) => setWorkflowPref("confirmDelete", e.target.checked)}
          />
        </SettingField>
      </SettingCard>
    </>
  );
}

function ChatPreferences({ link }: { link: HostLink }) {
  const view = useTranscriptView();
  const scrollOnSendId = useId();
  const suggestionsId = useId();
  const jumpOnSend = useScrollOnSend();
  const chat = useChatSettings(link);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <SettingCard title="输入与快捷键" ariaLabel="输入">
        <InputSettings />
      </SettingCard>
      <SettingCard title="阅读与建议" ariaLabel="对话">
        <SettingField icon={<IconRead />} iconTone="cyan" label="工作步骤展示" hint={`${TRANSCRIPT_VIEW_HINTS[view]}。`}>
          <div role="radiogroup" aria-label="工作步骤展示" className="chips">
            {(Object.keys(TRANSCRIPT_VIEW_LABELS) as TranscriptView[]).map((v) => (
              <button key={v} type="button" role="radio" className="chip" aria-checked={view === v} aria-pressed={view === v} title={TRANSCRIPT_VIEW_HINTS[v]} onClick={() => setTranscriptView(v)}>
                {TRANSCRIPT_VIEW_LABELS[v]}
              </button>
            ))}
          </div>
        </SettingField>
        <SettingField icon={<IconArrowDown />} iconTone="green" label="发送后跳到最新" htmlFor={scrollOnSendId} hint="在输入框发出消息后，对话直接跳到最末尾并跟着回复往下走，不管之前看到哪里。关闭后停在原来看的位置。">
          <SettingSwitch id={scrollOnSendId} checked={jumpOnSend} onChange={setScrollOnSend} ariaLabel="发送后跳到最新" testId="scroll-on-send" />
        </SettingField>
        <SettingField icon={<IconSparkle />} iconTone="purple" label="建议的下一句" htmlFor={suggestionsId} hint="Claude 或 Codex 完成一轮回复后，在空输入框中预测下一条消息，按 Tab 或右方向键填入（不自动发送），Esc 忽略。默认关闭：每次预测会产生一次额外的缓存请求。需要 Codex 0.165+。">
          <SettingSwitch
            id={suggestionsId}
            checked={chat.settings.promptSuggestions}
            ariaLabel="建议的下一句"
            onChange={(on) => {
              setError(null);
              void chat.update({ promptSuggestions: on }).catch((err: unknown) => setError(err instanceof HostApiError ? err.message : String(err)));
            }}
          />
        </SettingField>
        {error && <span className="form-error" role="alert" data-testid="settings-message">{error}</span>}
      </SettingCard>

    </>
  );
}

function InputSettings() {
  const [enter] = useEnterMode();
  const [newline] = useNewlineShortcut();
  const [followup, setFollowup] = useFollowupMode();
  const [todo, setTodo] = useTodoShortcut(enter, newline);
  const todoConflict = todoCtrlConflict(enter, newline);
  const fieldId = useId();
  return (
    <>
      <SettingField icon={<IconTerminal />} iconTone="cyan" label="发送与开始快捷键" htmlFor={`${fieldId}-send`} hint={todo === "ctrl" ? "Ctrl+Enter 已用于放进待办。先更改待办快捷键，即可将它用于开始或换行。" : "会话里的发送键也是新建任务的开始键。换行方式相同。"}>
        <select id={`${fieldId}-send`} className="field" value={`${enter}-${newline}`} onChange={(e) => {
          const shortcut = CHAT_SHORTCUTS.find((option) => option.id === e.target.value);
          if (shortcut && !(todo === "ctrl" && todoCtrlConflict(shortcut.mode, shortcut.newline))) setChatShortcuts(shortcut.mode, shortcut.newline);
        }}>
          {CHAT_SHORTCUTS.map(({ id, label, mode, newline }) => <option key={id} value={id} disabled={todo === "ctrl" && !!todoCtrlConflict(mode, newline)}>{label}</option>)}
        </select>
      </SettingField>
      <SettingField icon={<IconReply />} iconTone="amber" label="后续消息处理方式" htmlFor={`${fieldId}-followup`} hint="会话运行时，Ctrl+Shift+Enter 可让这一条消息采用另一种方式。部分模型只支持等本轮结束。">
        <select id={`${fieldId}-followup`} className="field" value={followup} onChange={(e) => setFollowup(e.target.value as typeof followup)}>
          {Object.entries(FOLLOWUP_MODES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </SettingField>
      <SettingField icon={<IconPlan />} iconTone="green" label="放进待办快捷键" htmlFor={`${fieldId}-todo`} hint={todoConflict ? `Ctrl+Enter 已用于${todoConflict}。可以选择其他组合键，或点击「放进待办」。` : "适用于快速新任务和新建任务。关闭快捷键后仍可点击「放进待办」。"}>
        <select id={`${fieldId}-todo`} className="field" value={todo} onChange={(e) => setTodo(e.target.value as typeof todo)}>
          {Object.entries(TODO_SHORTCUTS).map(([value, label]) => <option key={value} value={value} disabled={value === "ctrl" && !!todoConflict}>{label}</option>)}
        </select>
      </SettingField>
    </>
  );
}

/** 默认路径 (2026-10-17, in place of 默认项目): where 选择文件夹 starts when adding a project; kept on this machine. */
function DefaultFolderSection() {
  const [path, setPath] = useState(defaultFolder);
  const [saved, setSaved] = useState(defaultFolder);
  const save = (next: string) => {
    setDefaultFolder(next);
    setPath(next.trim());
    setSaved(next.trim());
  };
  const browse = async () => {
    const chosen = await pickDirectory(path.trim() || null);
    if (chosen) save(chosen);
  };
  return (
    <SettingCard title="默认路径" ariaLabel="默认路径">
      <SettingField
        label="选择项目起始目录"
        htmlFor="settings-default-folder"
        hint="添加项目时点「选择文件夹」，从这个文件夹开始选（比如放所有工程的目录）。不填就从系统默认的位置开始。只存在这台电脑上。"
        stack
      >
        <div className="settings-row">
          <input id="settings-default-folder" className="field mono" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save(path)} placeholder="例如 G:\PROJECT" aria-label="默认路径" />
          {window.amo?.pickDirectory && (
            <button type="button" className="btn-ghost small" onClick={() => void browse()}>
              选择…
            </button>
          )}
          <button type="button" className="btn-primary small" onClick={() => save(path)} disabled={path.trim() === saved}>
            保存
          </button>
          {saved && (
            <button type="button" className="btn-ghost small" onClick={() => save("")}>
              清除
            </button>
          )}
        </div>
      </SettingField>
    </SettingCard>
  );
}

function HdrDisplayRow() {
  const id = useId();
  const [state, setState] = useState<{ enabled: boolean; active: boolean } | null>(null);
  useEffect(() => {
    void window.amo?.hdr?.get().then(setState);
  }, []);
  const pendingRestart = state !== null && state.enabled !== state.active;
  return (
    <SettingField
      label="HDR 显示（scRGB）"
      htmlFor={id}
      badge={pendingRestart ? <span className="settings-pill">重启 Studio 后生效</span> : undefined}
      hint="仅在 Windows 已开启系统 HDR 且觉得窗口偏暗时打开；在普通 SDR 屏幕上请保持关闭，以免画面过曝。切换后需要重启 Studio 生效。"
    >
      <input
        id={id}
        type="checkbox"
        className="settings-switch"
        checked={state?.enabled ?? false}
        disabled={state === null}
        onChange={(e) => {
          const next = e.target.checked;
          setState((cur) => (cur ? { ...cur, enabled: next } : { enabled: next, active: false }));
          void window.amo?.hdr?.set(next);
        }}
      />
    </SettingField>
  );
}
