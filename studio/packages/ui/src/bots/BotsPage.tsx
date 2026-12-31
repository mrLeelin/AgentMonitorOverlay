import { useWorkbenchEntry } from "../lib/features.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactNode } from "react";
import { DEFAULT_BOT_PREFERENCES, supportsBotMemory, supportsLeadRuntime, type BotInput, type BotSkillRef, type Session, type StateSnapshot, type StudioBot, type StudioSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { IconCheck, IconChevronDown, IconChevronRight, IconEnvironment, IconPlus } from "../chat/icons.js";
import { X } from "lucide-react";
import { Modal } from "../lib/Modal.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { botCanSeeProject } from "@amo-studio/protocol";
import "./botWork.css";
import { BotCreation, type BotCreationEntry } from "./BotCreation.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotAssignmentProjects, BotAvatarPicker, BotLocalFields, BotModelField, readBotMarkdown, type BotMarkdownField } from "./BotProfileFields.js";
import { BotSharedSkills, BotSkillsSection } from "./BotSkills.js";
import { botChatName, useBots } from "./roster.js";
import { openSettingsPage } from "../settings/navigation.js";
import { BotEntityDialog } from "./BotEntityDialog.js";
import { botSettingsSave } from "./BotSettingsSave.js";
import { BotAutomation, BotMemoryFiles, BotNotificationSettings, BotPreference, BotReceptionSettings, BotSettingsOverview, BotWorkspaceSettingsOverview, botSettingsTabs, stationDetails, type StationSurface, type StationDetail, type BotMemoryPage, type BotSettingsTab } from "./BotSettingsSections.js";
import { useSettings } from "../settings/useSettings.js";
import { automationAccess } from "./automationAccess.js";
import { useLiveResource } from "../host/live.js";
import "./BotWorkspaceSettings.css";

type BotPreferences = Partial<Pick<StudioSettings, "botsEnabled" | "confirmBotHomeReset">>;

export function BotsPage({ link, state, settings, startBotId, onOpenChat }: { link: HostLink; state: StateSnapshot; settings: StudioSettings | null; startBotId?: string; onOpenChat?(session: Session): void }) {
  const bots = useBots(link);
  const [deviceOpen, setDeviceOpen] = useState(true);
  const [editingId, edit] = useState(startBotId);
  const editing = bots.find((bot) => bot.id === editingId);
  const sharedFromBot = useRef<string>(undefined);
  const sharedHeading = useRef<HTMLHeadingElement>(null);
  const focusShared = useRef(false);
  const [shared, setShared] = useState<BotSkillRef[]>();
  const [sharedError, setSharedError] = useState("");
  const [sharedRevision, reloadShared] = useState(0);
  const narrowBack = useRef<HTMLButtonElement>(null);
  const deviceToggle = useRef<HTMLButtonElement>(null);
  const roster = useRef<HTMLDivElement>(null);
  const rosterReturn = useRef<HTMLButtonElement | null>(null);
  const [creation, setCreation] = useState<BotCreationEntry>();
  const [saving, setSaving] = useState<BotPreferences>();
  const [settingError, setSettingError] = useState("");
  const enabled = (saving?.botsEnabled ?? settings?.botsEnabled) !== false;
  const confirmReset = (saving?.confirmBotHomeReset ?? settings?.confirmBotHomeReset) !== false;

  useEffect(() => {
    let current = true;
    void call(link, "GET /api/bot-skills/shared").then(
      (skills) => { if (current) { setShared(skills); setSharedError(""); } },
      (error: unknown) => { if (current) setSharedError(error instanceof Error ? error.message : String(error)); },
    );
    return () => { current = false; };
  }, [link, bots, sharedRevision]);

  useLayoutEffect(() => {
    if (!editing?.id && focusShared.current) {
      focusShared.current = false;
      sharedHeading.current?.focus();
      sharedHeading.current?.scrollIntoView({ block: "nearest" });
    }
    if (editing?.id && narrowBack.current?.offsetWidth) narrowBack.current.focus();
    if (editing?.id) roster.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
    if (!editing?.id && rosterReturn.current) {
      (rosterReturn.current?.offsetWidth ? rosterReturn.current : deviceToggle.current)?.focus();
      rosterReturn.current = null;
    }
  }, [editing?.id]);

  async function savePreference(change: BotPreferences) {
    setSaving(change);
    setSettingError("");
    try { await call(link, "PUT /api/settings", {}, change); }
    catch (err) { setSettingError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(undefined); }
  }

  return <div className="bots-settings" data-testid="studio-bots-settings" data-editing={!!editing}>
    <div className="bot-settings-rail" role="group" aria-label="Bot 列表">
      <div className="bot-settings-create">
        <button type="button" className="btn-primary" disabled={!enabled} onClick={() => setCreation("blank")}><IconPlus /> 新建机器人</button>
        <div className="bot-settings-create-links">
          <button type="button" className="link-btn" disabled={!enabled} onClick={() => setCreation("templates")}>浏览模板</button>
          <button type="button" className="link-btn" disabled={!enabled} onClick={() => setCreation("import")}>导入机器人</button>
        </div>
      </div>
      <div className="bot-settings-directory">
        <button ref={deviceToggle} className="bot-device-toggle" type="button" aria-expanded={deviceOpen} aria-controls="bot-settings-list" onClick={() => setDeviceOpen(!deviceOpen)}>
          <IconEnvironment /><strong>个人档案</strong><small>{bots.length}</small>{deviceOpen ? <IconChevronDown /> : <IconChevronRight />}
        </button>
        <div ref={roster} id="bot-settings-list" className="bot-settings-roster" hidden={!deviceOpen}>
          {bots.map((bot) => {
            const profile = state.profiles.find((profile) => profile.id === bot.profileId)?.label ?? "Codex";
            const status = bot.enabled ? "已启用" : "已停用";
            const selected = bot.id === editingId;
            return <button key={bot.id} type="button" className="bot-settings-bot" aria-pressed={selected} aria-label={bot.name} aria-description={`${profile}，${status}`} title={`${bot.name} · ${profile} · ${status}`} onClick={() => edit(selected ? undefined : bot.id)}>
              <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={30} />
              <span><strong>{bot.name}</strong><small><span>{profile}</span><span>· {status}</span></small></span>
              {selected && <IconCheck />}
            </button>;
          })}
          {!bots.length && <p className="settings-hint">还没有 Bot。可以新建或浏览模板。</p>}
        </div>
      </div>
      <button type="button" className="bot-settings-general" aria-pressed={!editing} onClick={() => edit(undefined)}>通用设置</button>
    </div>
    {editing ? <div className="bot-editor-pane">
      <button ref={narrowBack} type="button" className="bot-editor-back link-btn" onClick={() => {
        rosterReturn.current = roster.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? deviceToggle.current;
        edit(undefined);
      }}><IconChevronRight /> 返回 Bot 列表</button>
      <BotSettingsEditor key={editing.id} bot={editing} initialSection={sharedFromBot.current === editing.id ? "access" : "overview"} link={link} state={state} enabled={enabled} confirmReset={confirmReset} shared={shared} onOpenChat={onOpenChat}
        onDelete={() => edit(undefined)} onManage={() => { sharedFromBot.current = editing.id; focusShared.current = true; edit(undefined); }} />
    </div> : <section className="bot-preferences" aria-labelledby="bot-preferences-title">
      <h3 id="bot-preferences-title">通用设置</h3>
      <p className="settings-hint">这里的设置对所有机器人生效。选左侧成员可编辑个人档案、工作范围和权限。交办任务和查看进展，请打开该成员的主聊天。</p>
      <BotPreference label="启用 Bots" hint="在本机显示 Bots，接收新消息并运行值守。" checked={enabled} disabled={!!saving || !settings} onChange={(value) => void savePreference({ botsEnabled: value })} />
      <BotPreference label="开始新的主聊天前询问" hint="清理或新建主聊天时切换到空白对话，旧记录仍可在聊天列表中打开。" checked={confirmReset} disabled={!!saving || !settings} onChange={(value) => void savePreference({ confirmBotHomeReset: value })} />
      {settingError && <p className="form-error" role="alert">{settingError}</p>}
      <BotSharedSkills link={link} shared={shared} error={sharedError} retry={() => reloadShared((n) => n + 1)} onSave={setShared} heading={sharedHeading} />
    </section>}
    {creation && <BotCreation entry={creation} link={link} bots={bots} profiles={state.profiles} workspaces={state.workspaces}
      onClose={() => setCreation(undefined)} onBot={(bot) => { setCreation(undefined); setDeviceOpen(true); edit(bot.id); }} />}
  </div>;
}

export function BotWorkspaceSettings({ surface, link, state, bot, initialSection = "overview", onBack, onDeleted, onOpenChat, onOpenConnectors, onShare, onGrowth }: {
  link: HostLink; state: StateSnapshot; bot: StudioBot; onBack(): void; onDeleted(): void;
  initialSection?: BotSettingsTab; surface: StationSurface;
  onOpenChat?(session: Session): void; onOpenConnectors?(): void; onShare?(): void; onGrowth?(): void;
}) {
  const settings = useSettings(link);
  const [shared] = useLiveResource<BotSkillRef[] | undefined>({
    initial: undefined,
    load: () => call(link, "GET /api/bot-skills/shared"),
    reloadOn: (event) => event.type === "bots.changed",
  }, [link]);
  return <BotSettingsEditor key={`${bot.id}:${initialSection}`} bot={bot} initialSection={initialSection} link={link} state={state}
    enabled={settings?.botsEnabled !== false} confirmReset={settings?.confirmBotHomeReset !== false} shared={shared}
    workspace={{ surface, onBack, onOpenConnectors, onShare, onGrowth }} onDelete={onDeleted} onOpenChat={onOpenChat}
    onManage={() => openSettingsPage("bots")} />;
}

/** Show existing grants only. The action itself is inferred from the message, never configured here. */
function HomeWorkGrants({ link, id, state }: { link: HostLink; id: string; state: StateSnapshot }) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [grants, , reload] = useLiveResource<{ workspaceId: string; kind: "execute" | "lead" }[]>({
    initial: [], reset: true,
    load: () => call(link, "GET /api/bots/:id/home-work/grants", { id }),
    reloadOn: event => event.type === "bots.changed" || event.type === "workspace.upserted",
    onError: err => setError(err instanceof Error ? err.message : String(err)),
  }, [link.url, link.token, id]);
  if (!grants.length && !error) return null;
  return <div className="employee-visible">
    <strong>已授权的主聊天工作</strong>
    <small className="settings-hint">撤销后，新委托需要重新确认。已开始的任务不会停止。</small>
    {grants.map(grant => {
      const label = (state.workspaces.find(w => w.id === grant.workspaceId)?.name ?? "原项目") + " · " + (grant.kind === "lead" ? "带队" : "独立开工");
      return <div key={grant.workspaceId + grant.kind}>{label}　<button className="link-btn" type="button" disabled={pending}
        aria-label={"撤销授权 " + label} onClick={() => {
          setPending(true); setError("");
          void call(link, "POST /api/bots/:id/home-work/revoke", { id }, grant).then(() => reload())
            .catch(err => setError(err instanceof Error ? err.message : String(err))).finally(() => setPending(false));
        }}>撤销授权</button></div>;
    })}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

function BotSettingsEditor({ bot: selected, initialSection, link, state, enabled, confirmReset, shared, onOpenChat, onDelete, onManage, workspace }: {
  bot: StudioBot; initialSection: BotSettingsTab; link: HostLink; state: StateSnapshot; enabled: boolean; confirmReset: boolean; shared?: BotSkillRef[];
  onOpenChat?(session: Session): void; onDelete(): void; onManage(): void;
  workspace?: { surface: StationSurface; onBack(): void; onOpenConnectors?(): void; onShare?(): void; onGrowth?(): void };
}) {
  const { id } = selected;
  const save = botSettingsSave(link, selected);
  const { bot, changes, saving, saved, error } = useSyncExternalStore(save.subscribe, save.read);
  const liveSettings = useSettings(link);
  const orders = useWorkbenchEntry("orders");
  const draft: BotInput = { ...bot, ...changes };
  const { change } = save;
  const [textEdit, editText] = useState<{ field: "name" | BotMarkdownField; value: string }>();
  const [section, setSection] = useState(initialSection);
  const file = workspace?.surface.file;
  const [memoryPage, setMemoryPage] = useState<BotMemoryPage>(file === "SOUL.md" ? "purpose" : file?.startsWith("memory/") ? "notes" : file?.startsWith("projects/") ? "projects" : "memory");
  const [askDelete, setAskDelete] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLElement>(null);
  const [detail, setDetail] = useState<StationDetail>();
  const origin = useRef<HTMLElement | null>(null);
  const detailBox = useRef<HTMLElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  useLayoutEffect(() => {
    if (detail || !origin.current) return;
    if (origin.current.isConnected) origin.current.focus({ preventScroll: true });
    else scroll.current?.querySelector<HTMLInputElement>("input[type=search]")?.focus({ preventScroll: true });
    origin.current = null;
  }, [detail]);
  useEffect(() => {
    if (liveSettings && !orders && (detail === "orders" || detail === "count")) setDetail(undefined);
  }, [orders, liveSettings, detail]);
  const dialog = detail && stationDetails[detail];
  const DialogIcon = dialog?.[1];
  const [chats, setChats] = useState<Session[]>([]);
  const [busy, setBusy] = useState(false);
  const [askReset, setAskReset] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const purposeId = useId();
  const memoryId = useId();
  const memoryHintId = useId();
  const receptionStatusId = useId();

  useLayoutEffect(() => { save.receive(selected); }, [save, selected]);
  useEffect(() => () => {
    save.endDocumentEdit();
    if (!save.read().error) void save.flush();
  }, [save]);

  function textField(field: "name" | BotMarkdownField) {
    return {
      value: textEdit?.field === field ? textEdit.value : draft[field],
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const { value } = event.target;
        if (field !== "name") save.beginDocumentEdit(field, draft[field]);
        editText({ field, value });
        change(field, value);
      },
      onBlur: () => {
        if (textEdit?.field !== field) return;
        editText(undefined);
        if (field !== "name") save.endDocumentEdit();
        if (!save.read().error) void save.flush();
      },
    };
  }

  function openSection(tab: BotSettingsTab, file?: BotMemoryPage) {
    setDetail(undefined);
    if (file) setMemoryPage(file);
    setSection(tab);
    scroll.current?.scrollTo({ top: 0 });
  }

  useLayoutEffect(() => {
    tabs.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [section]);

  function openDetail(key: StationDetail) {
    if (!detail && document.activeElement instanceof HTMLElement) origin.current = document.activeElement;
    if (key === "purpose" || key === "memory" || key === "notes") setMemoryPage(key);
    setDetail(key);
    setSection(stationDetails[key][2]);
  }

  function closeDetail() {
    if (busy) return;
    if (!confirmDiscard && detailBox.current?.querySelector("[data-unsaved]")) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    // 焦点可能还在文本框里。关闭前沿用失焦的文档版本和保存队列。
    if (textEdit) {
      editText(undefined);
      if (textEdit.field !== "name") save.endDocumentEdit();
    }
    if (!save.read().error) void save.flush();
    setDetail(undefined);
    setSection(initialSection);
  }

  useEffect(() => {
    if (workspace) return;
    let active = true;
    void call(link, "GET /api/bots/:id/chats", { id }).then((rows) => { if (active) setChats(rows); }).catch(() => {});
    return () => { active = false; };
  }, [id, link, selected.homeSessionId]);

  async function perform(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try { await action(); }
    catch (err) { setActionError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  async function openHome(expectedHomeSessionId?: string) {
    await perform(async () => {
      if (!await save.flush()) return;
      const home = await call(link, "POST /api/bots/:id/home", { id }, expectedHomeSessionId ? { reset: true, expectedHomeSessionId } : {});
      setAskReset(null);
      onOpenChat?.(home);
    });
  }

  function importButton(field: BotMarkdownField, label: string): ReactNode {
    return <label className="btn-ghost small bot-import">{label}<input type="file" accept=".md,.txt,text/plain,text/markdown" aria-label={label} disabled={busy} onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) void perform(async () => change(field, await readBotMarkdown(field, file)));
    }} /></label>;
  }

  const feedback = <>
    {actionError && <p className="form-error" role="alert">{actionError}</p>}
    {error ? <div className="bot-save-error">
      <p className="form-error" role="alert">{error}</p>
      <button className="link-btn" type="button" disabled={busy} onClick={() => void save.flush()}>重试</button>
      <button className="link-btn" type="button" disabled={busy} onClick={() => { editText(undefined); save.discard(); }}>放弃未保存的改动</button>
    </div> : (saving || saved || Object.keys(changes).length > 0) && <p className="settings-hint" role="status">{saving || !saved ? "正在自动保存…" : "已自动保存"}</p>}
  </>;
  const selectedProfile = state.profiles.find((profile) => profile.id === draft.profileId && !profile.unavailable);
  const supportsPlane = !selectedProfile || supportsLeadRuntime(selectedProfile.runtime);
  const activeBot = enabled && draft.enabled;
  const acceptsMessages = activeBot && preferences.receiveMessages !== false;
  const visibleProjects = state.workspaces.filter(w => botCanSeeProject({ id, preferences }, w));
  const directProject = visibleProjects.find(w => w.id === draft.workspaceId);
  const acceptsPlane = activeBot && supportsPlane && preferences.allowPlaneIntake !== false;
  const hasFeedback = Boolean(actionError || error || saving || (saved && (!workspace || detail)) || Object.keys(changes).length);
  const memorySupported = supportsBotMemory(selectedProfile?.runtime);
  const deleteBot = () => setAskDelete(true);
  const manual = section === "automation" || (section === "memory" && (memoryPage === "notes" || memoryPage === "projects"));
  const hint = detail === "computer" ? "运行位置由本机决定" : section === "automation" ? "更改计划后请保存" : manual ? "编辑文件后请保存" : "更改自动保存";
  const renderEditor = (section: BotSettingsTab, detail?: StationDetail) => <div className={workspace && !detail ? "station-inline" : "bot-editor-scroll"} ref={workspace ? undefined : scroll} key={detail}>
    <form className="bot-editor-form" aria-label={`配置 ${bot.name}`} onSubmit={(event) => {
      event.preventDefault();
      void save.flush();
    }}>
      {section === "overview" && !workspace && <BotSettingsOverview link={link} bot={selected} draft={draft} state={state} shared={shared} chats={chats} open={openSection} />}
      {section === "reception" && <BotReceptionSettings only={detail} draft={draft} enabled={enabled} disabled={busy} supportsPlane={supportsPlane} change={change} />}
      {(!workspace || section === "runtime") && <div className="bot-settings-details" hidden={section !== "runtime"}>
        {(!detail || detail === "identity") && <div className="bot-editor-identity">
          <BotAvatarPicker botId={id} draft={draft} busy={busy} change={change} run={perform} />
          <label className="bot-form-field">名称<input className="field" required maxLength={40} disabled={busy} {...textField("name")} /></label>
        </div>}
        {detail !== "identity" && <section className="bot-editor-section" aria-labelledby="bot-editor-runtime-title">
          <h4 id="bot-editor-runtime-title">运行配置</h4>
          <div className="bot-editor-runtime">
            {(!detail || detail === "model") && <BotModelField link={link} profiles={state.profiles} draft={draft} change={change} disabled={busy} />}
            {(!detail || detail === "model") && selected.homeSessionId && <small className="settings-hint">主聊天从下一轮起使用新模型。跨渠道切换时，下次发送会自动交接上下文。同渠道的 Codex 主聊天也会同步默认项目和权限。</small>}
            {(!detail || detail === "computer" || detail === "project") && <BotLocalFields only={detail} workspaces={state.workspaces} draft={draft} change={change} disabled={busy} routingConfig={liveSettings?.routingConfig} />}
          </div>
        </section>}
        {!workspace && <button className="link-btn bot-settings-delete" type="button" disabled={busy || saving} onClick={deleteBot}>删除 Bot…</button>}
      </div>}
      {(!workspace || section === "access") && <div className="bot-settings-details" hidden={section !== "access"}>
        {(!detail || detail === "scope") && <section className="bot-settings-card">
          <h4>工作范围</h4>
          <p className="settings-hint">共 {visibleProjects.length} 个项目可查找任务、设置提醒和交办。项目允许使用的机器人名单始终生效。能否修改文件由机器人权限和本次工作限制共同决定。</p>
          {!!visibleProjects.length && !preferences.workProjectIds && <details className="employee-visible"><summary>查看可见项目</summary>
            {visibleProjects.map(w => <span key={w.id}>{w.name}{w.id === draft.workspaceId && " · 默认"}</span>)}</details>}
          <div className="employee-projects">
            <label><input type="checkbox" checked={preferences.workProjectIds != null} disabled={busy}
              onChange={event => change("preferences", { ...preferences, workProjectIds: event.target.checked ? (draft.workspaceId ? [draft.workspaceId] : []) : null })}/>
              只允许选中的项目</label>
            {preferences.workProjectIds != null && <div className="pick-list">
              {state.workspaces.filter(w => !w.archivedAt && w.builtin !== "common").map(w => {
                const selected = preferences.workProjectIds ?? [];
                const eligible = botCanSeeProject({ id }, w);
                return <label key={w.id} title={w.name}><input type="checkbox" checked={selected.includes(w.id)} disabled={busy || !eligible && !selected.includes(w.id)}
                  onChange={event => change("preferences", { ...preferences, workProjectIds: event.target.checked ? [...selected, w.id] : selected.filter(key => key !== w.id) })} />
                  {w.name}{!eligible && " · 项目未授权"}</label>;
              })}
              {!preferences.workProjectIds.length && <p className="settings-hint">未选择任何项目，无法查找或交办。</p>}
            </div>}
          </div>
          {!!visibleProjects.length && state.profiles.find(p => p.id === draft.profileId)?.runtime === "codex" &&
            <BotAssignmentProjects workspaces={visibleProjects} link={link} draft={draft} change={change} disabled={busy} />}
          <BotPreference label="允许自主工作" hint={automationAccess(liveSettings).patrol
            ? "按已设置的巡视计划工作，也可在前置任务验收后执行你授权的工作。关闭后保留提醒、私聊、记忆整理和已开始的工作。"
            : "可在前置任务验收后执行你授权的工作。巡视已暂停，请在「设置 → 插件管理」中检查机器人自动化。"}
            checked={preferences.autonomousWork !== false} disabled={busy} onChange={autonomousWork => change("preferences", { ...preferences, autonomousWork })} />
          {section === "access" && <HomeWorkGrants link={link} id={id} state={state}/>}
          {preferences.directWork && !("homeWorkMode" in preferences) && <button type="button" className="link-btn" disabled={busy}
            onClick={() => change("preferences", { ...preferences, directWork: false })}>撤销旧版主聊天开工授权</button>}
          <small className="settings-hint">{!visibleProjects.length ? "请先选择可见项目。" : directProject ? `未指定项目时使用「${directProject.name}」。` :
            "没有可用的默认项目，每次交办都要写明项目。"} <button type="button" className="link-btn" onClick={() => workspace ? openDetail("project") : openSection("runtime")}>运行配置</button></small>
        </section>}
        {(!detail || detail === "ask") && <section className="bot-settings-card"><h4>访问权限</h4>
          <BotPreference label="允许同群 Bot 提问" hint="接收你指示群成员转发的问题。主动联系同伴由「允许机器人主动联系同伴」单独控制。" checked={preferences.allowGroupAsk} disabled={busy}
            onChange={(allowGroupAsk) => change("preferences", { ...preferences, allowGroupAsk })} />
          <BotPreference label="仅由我指派" hint="主控不会自动把任务或协作交给它，仍可由你亲自选择。" checked={!!preferences.manualAssignmentOnly} disabled={busy}
            onChange={(manualAssignmentOnly) => change("preferences", { ...preferences, manualAssignmentOnly })} />
          <BotPreference label="允许机器人主动联系同伴" hint="默认开启，可与同样允许协作的本机 Bot 互相提问和回答。关闭后，这个 Bot 不会主动联系同伴。要别的 Bot 交付工作，由主控派卡给它。" checked={preferences.allowPeerCollaboration !== false} disabled={busy}
            onChange={(allowPeerCollaboration) => change("preferences", { ...preferences, allowPeerCollaboration })} />
        </section>}
        {(!detail || detail === "skills") && <BotSkillsSection link={link} name={draft.name} profileId={draft.profileId} workspaceId={draft.workspaceId} shared={shared} skills={draft.skills}
          busy={busy} onChange={(skills) => change("skills", skills)} onManage={onManage} />}
      </div>}
      {(!workspace || section === "memory") && <div hidden={section !== "memory"}><BotMemoryFiles
        collection={workspace && !detail && <button type="button" onClick={() => workspace.surface.go("资料收集")}>资料收集 · {workspace.surface.collected} 项暂存资料</button>}
        link={link} botId={id} active={section === "memory"} initialPath={file} file={memoryPage} select={setMemoryPage} workspaces={state.workspaces}
        purpose={<div className="bot-form-field">
          <div className="bot-settings-file-title"><label htmlFor={purposeId}><code>SOUL.md</code></label>{importButton("purpose", "导入 SOUL.md")}</div>
          <textarea aria-label="职责" id={purposeId} className="field" rows={3} required maxLength={8000} disabled={busy} {...textField("purpose")} />
        </div>}
        memory={<div className="bot-form-field">
          <div className="bot-settings-file-title"><label htmlFor={memoryId}><code>MEMORY.md</code></label>{importButton("memory", "导入 MEMORY.md")}</div>
          <textarea aria-label="记忆" id={memoryId} className="field" rows={3} maxLength={32_000} disabled={busy} aria-describedby={memoryHintId} {...textField("memory")} />
          <small className="settings-hint" id={memoryHintId}>支持 Markdown。新聊天会读取长期记忆。</small>
        </div>} /></div>}
    </form>
    {(!workspace || section === "automation") && <div hidden={section !== "automation"}><BotAutomation bot={bot} link={link} preferences={preferences} disabled={busy}
      memorySupported={memorySupported} only={detail === "patrol" ? "patrol" : detail === "tidy" ? "memory" : undefined}
      onChange={(value) => change("preferences", value)} onManage={() => openSettingsPage("duty")} /></div>}
    {workspace && !detail && section === "automation" && <BotNotificationSettings preferences={preferences} disabled={busy} onChange={(value) => change("preferences", value)} />}
    {section === "notifications" && <BotNotificationSettings preferences={preferences} disabled={busy} onChange={(value) => change("preferences", value)} />}
    {!workspace && section === "runtime" && !!chats.length && <section className="settings-section"><h4 className="settings-heading">聊天记录</h4>
      {chats.map((chat) => <div className="settings-row" key={chat.id}>
        <button type="button" className="btn-ghost small bot-history-row" onClick={() => onOpenChat?.(chat)}>{botChatName(chat, selected.homeSessionId)}{chat.archivedAt ? "（已归档）" : ""} ↗</button>
        {chat.id !== selected.homeSessionId && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void perform(async () => {
          const route = chat.archivedAt ? "POST /api/sessions/:id/unarchive" : "POST /api/sessions/:id/archive";
          await call(link, route, { id: chat.id });
          setChats(await call(link, "GET /api/bots/:id/chats", { id }));
        })}>{chat.archivedAt ? "恢复" : "归档"}</button>}
      </div>)}
    </section>}
  </div>;
  return <div className={workspace ? "bot-settings-editor bot-settings-sections bot-workspace-settings" : "bot-settings-editor bot-settings-sections"}
    role={workspace ? "region" : undefined} aria-label={workspace ? "Bot 设置" : undefined}>
    {!workspace && <><header className="bot-editor-heading">
      <h3 title={bot.name} aria-label={bot.name}>{bot.name}<small className="employee-profile">个人档案</small></h3>
      <button type="button" className="bot-editor-reception" aria-label="接收设置" aria-describedby={receptionStatusId} onClick={() => openSection("reception")}>
        <span id={receptionStatusId} className="bot-reception-status">
          <span data-active={acceptsMessages}>{acceptsMessages ? "消息开启" : "消息暂停"}</span>
          {orders && <span data-active={acceptsPlane}>{!supportsPlane ? "接单不可用" : acceptsPlane ? "接单开启" : "接单暂停"}</span>}
        </span><IconChevronRight />
      </button>
    </header>
    <nav ref={tabs} className="bot-settings-tabs" aria-label="Bot 设置分区">
      {botSettingsTabs.map(([key, label]) => <button key={key} type="button" aria-current={section === key ? "page" : undefined} onClick={() => openSection(key)}>{key === "reception" && !orders ? "消息与运行" : label}</button>)}
    </nav></>}
    {workspace ? <>
      <div className="station-body" ref={scroll} inert={!!detail}>
        <BotWorkspaceSettingsOverview surface={workspace.surface} supportsPlane={supportsPlane} botId={id} link={link} draft={draft} state={state} enabled={enabled} shared={shared} disabled={busy}
          canDelete={!busy && !saving} memorySupported={memorySupported} open={openDetail} onConnectors={workspace.onOpenConnectors} onShare={workspace.onShare} onDelete={deleteBot} change={change} />
        {initialSection !== "overview" && <>
          <div className="station-inline-title"><strong>{botSettingsTabs.find(([key]) => key === initialSection)?.[1]}</strong><button type="button" aria-label="返回 Bot 设置" className="link-btn" onClick={workspace.onBack}>返回 Bot 设置 <IconChevronRight /></button></div>
          {renderEditor(initialSection)}
        </>}
      </div>
      {dialog && DialogIcon && <Modal portal label={dialog[0]} className={`station-detail bot-settings-sections station-detail-${section}`}
        backdropClassName="station-detail-layer" boxRef={detailBox} onClose={closeDetail} busy={busy} onKeyDown={event => {
          const box = detailBox.current;
          if (event.key !== "Tab" || event.defaultPrevented || !box?.contains(event.target as Node)) return;
          const first = box.querySelector<HTMLButtonElement>(".station-detail-header button");
          const last = box.querySelector<HTMLButtonElement>(".station-detail-footer .btn-primary");
          if (event.shiftKey ? event.target === first || event.target === box : event.target === last) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}>
        <header className="station-detail-header">
          <DialogIcon aria-hidden="true" />
          <div><h3>{dialog[0]}</h3><span><BotAvatar botId={null} name={draft.name} avatar={draft.avatar} size={18} /> {draft.name}　/　{botSettingsTabs.find(([key]) => key === section)?.[1]}</span></div>
          <button type="button" className="bot-icon-button" aria-label="返回 Bot 设置" onClick={closeDetail} disabled={busy}><X size={18} /></button>
        </header>
        {renderEditor(section, detail)}
        <footer className="station-detail-footer">
          <div>{hasFeedback && (!manual || error || actionError || saving) ? feedback : <span className="settings-hint">{hint}</span>}</div>
          {detail === "computer" && <button type="button" className="link-btn" onClick={() => openDetail("project")}>设置默认项目</button>}
          {detail === "skills" && workspace.onGrowth && <button type="button" className="link-btn" disabled={busy || saving} onClick={() => void perform(async () => {
            if (await save.flush()) workspace.onGrowth?.();
          })}>打开技能星盘</button>}
          <button className="btn-primary small" type="button" disabled={busy} onClick={closeDetail}>完成</button>
        </footer>
      </Modal>}
      {confirmDiscard && <ConfirmDialog title="放弃未保存的更改？" action="放弃更改" danger onCancel={() => setConfirmDiscard(false)} onConfirm={closeDetail}>
        <p>{section === "automation" ? "计划还没有保存。" : "笔记还没有保存。"}关闭后会丢失这次编辑的内容。</p>
      </ConfirmDialog>}
    </> : renderEditor(section)}
    {!detail && ((activeBot && !workspace) || hasFeedback) && <footer className="bot-editor-actions">
      {!askReset && feedback}
      {activeBot && !workspace && <div className="settings-row">
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void openHome()}>打开主聊天</button>
        {!!selected.homeSessionId && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => {
          if (confirmReset) { setActionError(""); setAskReset(selected.homeSessionId); }
          else void openHome(selected.homeSessionId!);
        }}>新建主聊天</button>}
      </div>}
    </footer>}
    {askReset && <ConfirmDialog title="新建主聊天" action="新建" busy={busy} onCancel={() => setAskReset(null)} onConfirm={() => void openHome(askReset)}>
      <p>接下来的主聊天消息会进入新对话。旧聊天和记忆会保留。</p>
      {feedback}
    </ConfirmDialog>}
    {askDelete && <BotEntityDialog link={link} bots={[]} edit={{ action: "delete", entity: { kind: "bot", item: selected } }} onClose={() => setAskDelete(false)} onDeleted={() => { save.discard(); onDelete(); }} />}
  </div>;
}
