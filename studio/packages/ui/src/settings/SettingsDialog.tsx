import { useEffect, useId, useRef, useState } from "react";
import { isCommon, type StateSnapshot, type StudioSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { setThemePref, THEME_LABELS, useThemePref, type ThemePref } from "../lib/theme.js";
import { ModelsPage } from "./ModelsPage.js";
import { NetworkPage } from "./NetworkPage.js";
import { SubsessionPage } from "./SubsessionPage.js";
import { FeaturesSection } from "./FeaturesSection.js";
import { DevUiSection } from "./DevUi.js";
import { ExperimentalSection } from "./ExperimentalSection.js";
import { ScratchpadSettings } from "../scratchpad/ScratchpadSettings.js";
import { DataPage } from "./DataPage.js";
import { QuotaPage } from "./QuotaPage.js";
import { StatsPage } from "./StatsPage.js";
import { useDialogSize } from "./dialogSize.js";
import { MaintenancePage } from "./MaintenancePage.js";
import { DutyPage } from "./DutyPage.js";
import { McpPage } from "./McpPage.js";
import { FolderAccessSection } from "./FolderAccessSection.js";
import { setScrollOnSend, setTranscriptView, TRANSCRIPT_VIEW_HINTS, TRANSCRIPT_VIEW_LABELS, useScrollOnSend, useTranscriptView, type TranscriptView } from "../chat/prefs.js";
import { setRunnerMotion, useRunnerMotion } from "../board/runnerMotion.js";
import { useChatSettings } from "../chat/cli/chatSettings.js";
import { CHAT_SHORTCUTS, FOLLOWUP_MODES, TODO_SHORTCUTS, setChatShortcuts, todoCtrlConflict, useEnterMode, useFollowupMode, useNewlineShortcut, useTodoShortcut } from "../chat/inputPrefs.js";
import { defaultFolder, setDefaultFolder } from "../lib/profiles.js";
import { BotArt, MascotArt, ReaderArt } from "../focus/PixelBot.js";
import { PET_SKINS, usePetSkin, writePetSkin, type PetSkin } from "../focus/petSkin.js";
import { pickDirectory } from "../folders/FolderPicker.js";
import { GitEditorPage } from "./GitEditorPage.js";
import { PromptTemplateManager } from "../attach/PromptTemplateDialog.js";
import { SkillsPage } from "./SkillsPage.js";
import { BotsPage } from "../bots/BotsPage.js";
import type { Session } from "@amo-studio/protocol";
import { IconAgent, IconChevronRight, IconEnvironment, IconPlan, IconSearch, IconShield, IconTerminal, IconX } from "../chat/icons.js";
import { PageActionsSlot } from "./PageActions.js";
import { SettingField } from "./SettingField.js";

const GROUPS = [
  { id: "general", label: "通用", icon: IconPlan },
  { id: "models", label: "模型与会话", icon: IconAgent },
  { id: "tools", label: "工具与自动化", icon: IconTerminal },
  { id: "advanced", label: "高级设置", icon: IconShield },
  { id: "maintenance", label: "数据与维护", icon: IconEnvironment },
] as const;
type SettingsGroup = (typeof GROUPS)[number]["id"];

/** Stable page ids keep links from the rest of Studio opening the right group. */
const PAGES = [
  { id: "ui", group: "general", label: "界面", keywords: "主题 深色 浅色 外观 大小 缩放 Focus 皮肤 对话 工作步骤 工作状态 小人 动画 发送 跳到最新 建议 远程 输入 Enter 回车 换行 快捷键 排队 插话 后续消息 放进待办" },
  { id: "common", group: "general", label: "项目与目录", keywords: "默认 公共 工作 文件夹 访问 权限" },
  { id: "scratchpad", group: "general", label: "便签", keywords: "随手记 快捷键" },
  { id: "models", group: "models", label: "模型与渠道", keywords: "渠道 Claude GPT Codex DeepSeek Pi 登录 账号 密钥 API Key 常用预设 型号 排序 隐藏 压缩 Fast" },
  { id: "subsession", group: "models", label: "子会话", keywords: "型号 渠道 Fast 启动选项 权限 默认" },
  { id: "prompt-templates", group: "models", label: "提示词模板", keywords: "提示词 模板 prompt template 常用 新建 编辑 全局 项目" },
  { id: "quota", group: "models", label: "额度", keywords: "用量 余额 订阅 GPT Claude DeepSeek 左下角" },
  { id: "stats", group: "models", label: "用量统计", keywords: "用量 token 费用 花费 消耗" },
  { id: "mcp", group: "tools", label: "MCP", keywords: "服务 工具 stdio HTTP" },
  { id: "skills", group: "tools", label: "技能展览", keywords: "技能 Skills Agent 全局 项目 发现 来源 目录 Codex Claude ClawHub skills.sh" },
  { id: "bots", group: "tools", label: "Bots", keywords: "Bot 机器人 审核员 主聊天 记忆 技能 共有技能 专用技能 插件 启用 群组 模板 链接 Webhook" },
  { id: "git-editor", group: "tools", label: "Git 编辑器", keywords: "程序 路径 自动 检测 打开方式" },
  { id: "duty", group: "tools", label: "值守", keywords: "调度 定时 任务 自动" },
  { id: "network", group: "advanced", label: "网络", keywords: "连接 代理 proxy HTTP SOCKS 连通性" },
  { id: "features", group: "advanced", label: "功能开关", keywords: "开关 命令行 Windows 适配 中转 确认 自动发送 团队任务 Plane 原单" },
  { id: "experimental", group: "advanced", label: "测试功能", keywords: "实验 开关 开发 界面 dev UI" },
  { id: "data", group: "maintenance", label: "数据管理", keywords: "归档 恢复 删除 清理 自动删除 保留天数" },
  { id: "maintenance", group: "maintenance", label: "维护", keywords: "版本 运行方式 终端 CLI 更新 安装 Claude Codex Pi" },
] as const;
export type SettingsPage = (typeof PAGES)[number]["id"];

/** 页头说明 (2026-11-23 设置整理): the paragraph each page opened with, moved word for word under the page's title. */
const INTROS: Partial<Record<SettingsPage, string>> = {
  scratchpad: "便签是独立的小程序，跟 Studio 一起安装。Studio 重启不会关掉它，它的设置也在它自己那里（托盘图标右键 → 设置…）。",
  subsession: "设置 AI 开子会话时的默认选项，以及如何使用每个模型。",
  "prompt-templates": "管理全局和各项目的常用提示词。在输入框中输入 /，选择「提示词模板…」即可粘入。",
  quota: "Studio 能跟踪的额度：GPT、Claude 订阅的用量，和设置了余额查询的渠道（在 设置 → 模型 里给渠道选查询方式）。左下角点开能看每个窗口剩多少、什么时候重置。",
  mcp: "会话除了 Studio 自带的 amo，还能用哪些 MCP。这里是全局的默认；某个项目可以在「编辑项目」里另外开关，某个会话可以在输入框上方的「MCP」按钮里开关。改了以后，正在运行的 Claude 会话下一次调用工具就能用上 Studio 里加的；换掉本机配置的那几个，要等这一轮回复结束后从下一条消息起生效。DeepSeek 会话从下一条消息起生效。Codex 只用 Studio 里加的、全局开着的，要等 Codex 下次启动（比如重启 Studio）才生效，也不能按项目或会话开关。",
  skills: "集中浏览本机与项目中的技能，找到需要的工作方法。",
  "git-editor": "点击任务标题下的分支名，用这里选的 Git 编辑器打开该项目的仓库。",
  duty: "到点了就做一件事：开一个会话、跑一条命令，或者 Studio 自带的任务。等待和计时不用模型，只有动作是开会话时才用额度；同一项上一次还没结束，这次就跳过。Studio 退出时值守也停。",
  experimental: "还在试的新功能，默认都关着。打开后入口才出现；用着别扭、出错可以随时关掉，关掉不影响任务和会话的数据。",
  data: "已归档的项目、专题、任务和会话。恢复后回到原处；彻底删除后找不回来。项目文件夹里的文件，以及 Codex、Claude Code 自己保存的对话记录，都不会被删除。",
};

// The page last open, for the next time 设置 opens in this window.
let lastPage: SettingsPage = "ui";
let lastGroup: SettingsGroup | null = "general";
const groupFor = (page: SettingsPage): SettingsGroup => PAGES.find((p) => p.id === page)!.group;

/** Settings keeps one category expanded; search temporarily previews matching pages across all categories. */
export function SettingsDialog({ link, state, settings, page: startPage, startBotId, onClose, onOpenRemote, onOpenBotChat }: { link: HostLink; /** The window's live snapshot (值守's forms offer its tasks, projects and models). */ state: StateSnapshot; settings: StudioSettings | null; /** Opens on this page. */ page?: SettingsPage; startBotId?: string; onClose(): void; /** 远程 left 设置 for a page of its own (2026-10-29): the line on 界面 opens it. */ onOpenRemote?: () => void; onOpenBotChat?: (session: Session) => void }) {
  const [selectedPage, setPage] = useState<SettingsPage>(startPage ?? lastPage);
  const [expanded, setExpanded] = useState<SettingsGroup | null>(startPage ? groupFor(startPage) : lastGroup);
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchPage, setSearchPage] = useState<SettingsPage | null>(null);
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const pages = PAGES.filter((p) => terms.every((term) => `${GROUPS.find((g) => g.id === p.group)!.label} ${p.label} ${p.keywords}`.toLowerCase().includes(term)));
  // Search previews never overwrite the page/group to restore when it is cleared.
  const page = searching ? pages.find((p) => p.id === searchPage)?.id ?? pages.find((p) => p.id === selectedPage)?.id ?? pages[0]?.id : selectedPage;
  const [dir, setDir] = useState(settings?.commonWorkspace?.path ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const size = useDialogSize();

  useEffect(() => { lastPage = selectedPage; lastGroup = expanded; }, [selectedPage, expanded]);
  useEffect(() => setDir(settings?.commonWorkspace?.path ?? ""), [settings?.commonWorkspace?.path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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

  function open(next: SettingsPage) {
    if (searching) setSearchPage(next);
    else {
      setPage(next);
      setExpanded(groupFor(next));
    }
    setMessage(null);
  }

  function toggleGroup(group: SettingsGroup) {
    const next = expanded === group ? null : group;
    setExpanded(next);
    if (next && groupFor(selectedPage) !== next) {
      const first = PAGES.find((p) => p.group === next)!;
      setPage(first.id);
      setMessage(null);
    }
  }

  return (
    <div className="modal-backdrop settings-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal settings-modal" role="dialog" aria-modal="true" aria-label="设置" style={size.style}>
        <button type="button" className="settings-close" onClick={onClose} aria-label="关闭设置" title="关闭设置"><IconX /></button>
        <div className="settings-body">
          <div className="settings-sidebar">
            <div className="settings-sidebar-head">
              <span className="settings-title" aria-hidden="true">设置</span>
              <div className="settings-search">
                <span className="settings-search-icon" aria-hidden="true"><IconSearch /></span>
                <input
                  ref={searchInput}
                  className="field"
                  type="search"
                  aria-label="搜索设置"
                  placeholder="搜索设置"
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setSearchPage(null); }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && search) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearch("");
                    }
                  }}
                />
                {search && <button type="button" className="settings-search-clear" aria-label="清空设置搜索" onClick={() => {
                  setSearch("");
                  searchInput.current?.focus();
                }}><IconX /></button>}
              </div>
            </div>
            <nav className="settings-nav" aria-label="设置分类" onKeyDown={(e) => {
              const target = e.target as HTMLElement;
              if (!["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
              const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")].filter((b) => !b.closest("[inert]"));
              const index = buttons.indexOf(target as HTMLButtonElement);
              if (index < 0) return;
              e.preventDefault();
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                if (searching) return;
                const group = target.closest<HTMLElement>("[data-settings-group]")!.dataset.settingsGroup as SettingsGroup;
                if (e.key === "ArrowRight" && expanded !== group) toggleGroup(group);
                if (e.key === "ArrowLeft" && expanded === group) {
                  document.getElementById(`settings-group-${group}`)?.focus();
                  toggleGroup(group);
                }
                return;
              }
              const next = buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]!;
              next.focus();
              if (next.dataset.page) open(next.dataset.page as SettingsPage);
            }}>
              {GROUPS.map((group) => {
                const children = pages.filter((p) => p.group === group.id);
                if (!children.length) return null;
                const isOpen = searching || expanded === group.id;
                return <div className="settings-group" data-settings-group={group.id} key={group.id}>
                  {searching ? <div className="settings-group-label"><group.icon />{group.label}</div> : <button
                    type="button"
                    className="settings-group-toggle"
                    id={`settings-group-${group.id}`}
                    aria-expanded={isOpen}
                    aria-controls={`settings-group-pages-${group.id}`}
                    data-current={page && groupFor(page) === group.id ? "true" : undefined}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <group.icon />
                    {group.label}
                    <span className="settings-group-arrow" aria-hidden="true"><IconChevronRight /></span>
                  </button>}
                  <div className="settings-group-reveal" data-expanded={isOpen}>
                    <div className="settings-group-pages" id={`settings-group-pages-${group.id}`} inert={!isOpen} aria-hidden={!isOpen} role="tablist" aria-label={group.label} aria-orientation="vertical">
                      <div className="settings-group-tabs">
                        {children.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            role="tab"
                            id={`settings-tab-${p.id}`}
                            aria-selected={page === p.id}
                            aria-controls="settings-page"
                            data-page={p.id}
                            tabIndex={page === p.id ? 0 : -1}
                            className="settings-tab"
                            onClick={() => open(p.id)}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>;
              })}
            </nav>
          </div>
          <div className="settings-page" id="settings-page" role={page ? "tabpanel" : undefined} aria-labelledby={page ? `settings-tab-${page}` : undefined} key={page}>
            <header className="settings-page-head">
              <h2 className="settings-page-title">{page ? PAGES.find((p) => p.id === page)!.label : "搜索设置"}</h2>
              {page && <div className="settings-page-actions" ref={setActionsSlot} />}
            </header>
            <PageActionsSlot.Provider value={actionsSlot}>
              <div className="settings-page-content">
                {page ? INTROS[page] && <p className="settings-page-intro">{INTROS[page]}</p> : (
                  <div className="settings-search-empty" role="status">
                    <IconSearch />
                    <strong>没有匹配的设置</strong>
                    <span>试试其他关键词。</span>
                  </div>
                )}
                {page === "network" && <NetworkPage link={link} value={settings?.network} />}
                {page === "bots" && <BotsPage link={link} state={state} settings={settings} startBotId={startBotId} onOpenChat={onOpenBotChat} />}
                {page === "ui" && <UiPage link={link} onOpenRemote={onOpenRemote} />}

                {page === "models" && <ModelsPage link={link} settings={settings} />}
                {page === "subsession" && <SubsessionPage link={link} settings={settings} />}
                {page === "prompt-templates" && <PromptTemplateManager link={link} projects={state.workspaces.filter((w) => !isCommon(w))} />}
                {page === "quota" && <QuotaPage link={link} settings={settings} />}
                {page === "stats" && <StatsPage link={link} />}

                {page === "common" && <DefaultFolderSection />}
                {page === "git-editor" && <GitEditorPage link={link} />}
                {page === "common" && (
                  <section className="settings-section" aria-label="公共目录">
                    <span className="settings-heading">公共目录</span>
                    <span className="settings-hint">没有指定项目的任务、调度 agent，以及没选项目的专题会话都在这个文件夹里运行。默认是数据目录下的 common 文件夹。</span>
                    <div className="settings-row">
                      <input className="field" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="例如 D:\AMO\common" aria-label="公共目录" />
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
                  </section>
                )}
                {page === "common" && <FolderAccessSection link={link} />}
                {page === "features" && <FeaturesSection link={link} disabled={settings?.disabledFeatures ?? []} teamTasksEnabled={settings?.teamTasksEnabled} teamAutoSend={settings?.teamAutoSend ?? false} shellHelp={settings?.shellHelp ?? true} />}
                {page === "experimental" && (
                  <>
                    <ExperimentalSection link={link} on={settings?.experimentalFeatures ?? []} />
                    <DevUiSection link={link} dir={settings?.devUiDir ?? null} />
                  </>
                )}
                {page === "scratchpad" && <ScratchpadSettings link={link} settings={settings} />}
                {page === "data" && <DataPage link={link} />}
                {page === "duty" && <DutyPage link={link} state={state} />}
                {page === "mcp" && <McpPage link={link} />}
                {page === "skills" && <SkillsPage link={link} projects={state.workspaces.filter((w) => !isCommon(w) && !w.archivedAt)} />}
                {page === "maintenance" && <MaintenancePage link={link} />}
              </div>
            </PageActionsSlot.Provider>
          </div>
        </div>
        <span className="settings-grip" role="separator" aria-label="拖动改变设置窗口大小，双击恢复默认" title="拖动改变大小，双击恢复默认" data-testid="settings-grip" {...size.grip} />
      </div>
    </div>
  );
}

/**
 * 设置 → 界面, in three parts since 2026-11-23 (设置整理): how Studio looks, how a conversation shows, how the composer
 * sends. Everything here is kept on this machine except 建议的下一句 (the Host's chat settings).
 */
function UiPage({ link, onOpenRemote }: { link: HostLink; onOpenRemote?: () => void }) {
  const theme = useThemePref();
  const view = useTranscriptView();
  const runnerMotion = useRunnerMotion();
  const runnerMotionId = useId();
  const jumpOnSend = useScrollOnSend();
  const chat = useChatSettings(link);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <section className="settings-section" aria-label="外观">
        <span className="settings-heading">外观</span>
        <SettingField label="主题" hint="只影响这台电脑上的 Studio；Focus 悬浮窗会一起切换。">
          <div role="radiogroup" aria-label="主题" className="chips">
            {(Object.keys(THEME_LABELS) as ThemePref[]).map((p) => (
              <button key={p} type="button" role="radio" className="chip" aria-checked={theme === p} aria-pressed={theme === p} onClick={() => setThemePref(p)}>
                {THEME_LABELS[p]}
              </button>
            ))}
          </div>
        </SettingField>
        {window.amo?.uiScale && <UiScaleRow />}
        <SettingField label="工作状态小人" htmlFor={runnerMotionId} hint="会话、看板和画布共用。选择「始终播放」后，即使系统关闭动画，小人也会跑动。">
          <select id={runnerMotionId} className="field" value={runnerMotion} onChange={(event) => setRunnerMotion(event.target.value === "on" ? "on" : "system")}>
            <option value="system">跟随系统</option>
            <option value="on">始终播放</option>
          </select>
        </SettingField>
        <PetSkinRow />
      </section>
      <section className="settings-section" aria-label="对话">
        <span className="settings-heading">对话</span>
        <SettingField label="工作步骤展示" hint={`${TRANSCRIPT_VIEW_HINTS[view]}。`}>
          <div role="radiogroup" aria-label="工作步骤展示" className="chips">
            {(Object.keys(TRANSCRIPT_VIEW_LABELS) as TranscriptView[]).map((v) => (
              <button key={v} type="button" role="radio" className="chip" aria-checked={view === v} aria-pressed={view === v} title={TRANSCRIPT_VIEW_HINTS[v]} onClick={() => setTranscriptView(v)}>
                {TRANSCRIPT_VIEW_LABELS[v]}
              </button>
            ))}
          </div>
        </SettingField>
        <SettingField label="发送后跳到最新" hint="在输入框发出消息后，对话直接跳到最末尾并跟着回复往下走，不管之前看到哪里。关闭后停在原来看的位置。">
          <div role="radiogroup" aria-label="发送后跳到最新" className="chips">
            {([true, false] as const).map((on) => (
              <button key={String(on)} type="button" role="radio" className="chip" aria-checked={jumpOnSend === on} aria-pressed={jumpOnSend === on} onClick={() => setScrollOnSend(on)} data-testid={`scroll-on-send-${on ? "on" : "off"}`}>
                {on ? "开启" : "关闭"}
              </button>
            ))}
          </div>
        </SettingField>
        <SettingField label="建议的下一句" hint="Claude 会话每轮回答后，在输入框上方给出建议的下一句，点一下填进输入框。默认关闭：每轮会多一次很小的模型请求。">
          <div role="radiogroup" aria-label="建议的下一句" className="chips">
            {([true, false] as const).map((on) => (
              <button
                key={String(on)}
                type="button"
                role="radio"
                className="chip"
                aria-checked={chat.settings.promptSuggestions === on}
                aria-pressed={chat.settings.promptSuggestions === on}
                onClick={() => { setError(null); void chat.update({ promptSuggestions: on }).catch((err: unknown) => setError(err instanceof HostApiError ? err.message : String(err))); }}
              >
                {on ? "显示" : "关闭"}
              </button>
            ))}
          </div>
        </SettingField>
        {error && <span className="form-error" role="alert" data-testid="settings-message">{error}</span>}
      </section>
      <section className="settings-section" aria-label="输入">
        <span className="settings-heading">输入</span>
        <InputSettings />
      </section>
      {/* 2026-10-29: 远程 was a page of 设置 until it got its own; this line is for whoever looks for it here (a note
          under the page since 2026-11-23). */}
      <p className="settings-footnote" data-testid="settings-remote-moved">
        远程功能在顶栏的「远程」里。
        {onOpenRemote && (
          <button type="button" className="link-btn primary" onClick={onOpenRemote} data-testid="settings-open-remote">
            打开
          </button>
        )}
      </p>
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
      <SettingField label="发送与开始快捷键" htmlFor={`${fieldId}-send`} hint={todo === "ctrl" ? "Ctrl+Enter 已用于放进待办。先更改待办快捷键，即可将它用于开始或换行。" : "会话里的发送键也是新建任务的开始键。换行方式相同。"}>
        <select id={`${fieldId}-send`} className="field" value={`${enter}-${newline}`} onChange={(e) => {
          const shortcut = CHAT_SHORTCUTS.find((option) => option.id === e.target.value);
          if (shortcut && !(todo === "ctrl" && todoCtrlConflict(shortcut.mode, shortcut.newline))) setChatShortcuts(shortcut.mode, shortcut.newline);
        }}>
          {CHAT_SHORTCUTS.map(({ id, label, mode, newline }) => <option key={id} value={id} disabled={todo === "ctrl" && !!todoCtrlConflict(mode, newline)}>{label}</option>)}
        </select>
      </SettingField>
      <SettingField label="后续消息处理方式" htmlFor={`${fieldId}-followup`} hint="会话运行时，Ctrl+Shift+Enter 可让这一条消息采用另一种方式。部分模型只支持等本轮结束。">
        <select id={`${fieldId}-followup`} className="field" value={followup} onChange={(e) => setFollowup(e.target.value as typeof followup)}>
          {Object.entries(FOLLOWUP_MODES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </SettingField>
      <SettingField label="放进待办快捷键" htmlFor={`${fieldId}-todo`} hint={todoConflict ? `Ctrl+Enter 已用于${todoConflict}。可以选择其他组合键，或点击「放进待办」。` : "适用于快速新任务和新建任务。关闭快捷键后仍可点击「放进待办」。"}>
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
    <section className="settings-section" aria-label="默认路径">
      <span className="settings-heading">默认路径</span>
      <span className="settings-hint">添加项目时点「选择文件夹」，从这个文件夹开始选（比如放所有工程的目录）。不填就从系统默认的位置开始。只存在这台电脑上。</span>
      <div className="settings-row">
        <input className="field" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save(path)} placeholder="例如 G:\PROJECT" aria-label="默认路径" />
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
    </section>
  );
}

const UI_SCALE_LABELS: Array<[number, string]> = [
  [0.9, "小"],
  [1, "标准"],
  [1.1, "大"],
  [1.25, "较大"],
  [1.4, "特大"],
];

/** 界面大小 (2026-10-15): text and icons of every Studio window, Focus too, together. */
function UiScaleRow() {
  const [scale, setScale] = useState<number | null>(null);
  useEffect(() => {
    const api = window.amo?.uiScale;
    if (!api) return;
    void api.get().then(setScale);
    return api.onChange(setScale);
  }, []);
  return (
    <SettingField label="界面大小" hint="文字和图标一起放大缩小，所有 Studio 窗口（含 Focus）一起变。快捷键：Ctrl + = 放大，Ctrl + - 缩小，Ctrl + 0 恢复标准。">
      <div role="radiogroup" aria-label="界面大小" className="chips">
        {UI_SCALE_LABELS.map(([s, label]) => (
          <button
            key={s}
            type="button"
            role="radio"
            className="chip"
            aria-checked={scale !== null && Math.abs(scale - s) < 0.001}
            aria-pressed={scale !== null && Math.abs(scale - s) < 0.001}
            onClick={() => {
              setScale(s);
              void window.amo?.uiScale?.set(s);
            }}
          >
            {label} {Math.round(s * 100)}%
          </button>
        ))}
      </div>
    </SettingField>
  );
}

/** Focus 桌宠 (2026-10-15 evening): who pops up on Focus when something needs the person, and flies about when ignored. */
function PetSkinRow() {
  const skin = usePetSkin();
  return (
    <SettingField label="Focus 桌宠">
      <div className="settings-row">
        <div role="radiogroup" aria-label="Focus 桌宠" className="chips">
          {(Object.keys(PET_SKINS) as PetSkin[]).map((k) => (
            <button key={k} type="button" role="radio" className="chip" aria-checked={skin === k} aria-pressed={skin === k} onClick={() => writePetSkin(k)} data-testid={`pet-skin-${k}`}>
              {PET_SKINS[k]}
            </button>
          ))}
        </div>
        <span className="settings-pet-preview" data-testid="pet-skin-preview">
          {skin === "reader" ? <ReaderArt mood="calm" /> : skin === "mascot" ? <MascotArt mood="calm" /> : <BotArt mood="calm" />}
        </span>
      </div>
      <span className="settings-hint">有事时在 Focus 上冒出来提醒你；放着 5 分钟不管会生气、满屏乱飞。只影响这台电脑。</span>
      {skin === "mascot" && (
        <span className="settings-hint" data-testid="pet-skin-mascot-hint">
          选了 AMO 娘，左上角和窗口（标题栏、任务栏）的图标也换成她，并跟着换表情：出错或等你审批是「待命」，没额度是「睿智」，有会话在跑是「认真」，只剩等你审核是「开心」，什么都没有是她的头像。
        </span>
      )}
    </SettingField>
  );
}
