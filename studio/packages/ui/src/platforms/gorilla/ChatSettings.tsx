import { useEffect, useId, useState, type FormEvent } from "react";
import { GORILLA_CHAT_WRITES, supportsIsolatedReply, type GorillaChatPolicy, type GorillaChatStatus, type GorillaProjectPermissions, type ModelProfile, type Session, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { SettingCard, SettingField, SettingSwitch } from "../../settings/SettingField.js";
import { teamBoardMessage } from "../../teamtasks/SharedTeamBoard.js";
import { IconAgent, IconPlan, IconShield } from "../../chat/icons.js";
import { ProjectPermissions } from "./ProjectPermissions.js";

export const chatStateLabel: Record<GorillaChatStatus["state"], string> = {
  unpaired: "未配对", setup: "待设置权限", paused: "未接收", connecting: "连接中", online: "在线", reconnect: "重连中", expired: "凭据失效",
};

export function ChatSettings({ link, initialBotId, profiles, workspaces, currentSession, onStatus }: {
  link: HostLink;
  initialBotId?: string;
  profiles: readonly ModelProfile[];
  workspaces: readonly Workspace[];
  currentSession?: Session;
  onStatus(status: GorillaChatStatus): void;
}) {
  const id = useId();
  const [status, setStatus] = useState<GorillaChatStatus>();
  const [bots, setBots] = useState<StudioBot[]>([]);
  const [code, setCode] = useState("");
  const [editing, setEditing] = useState(false);
  const [page, setPage] = useState<"overview" | "permissions" | "messages">("overview");
  const [conversation, setConversation] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [pairRevision, setPairRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [validation, setValidation] = useState("");
  const [draftProjects, setDraftProjects] = useState<GorillaProjectPermissions[]>([]);
  const [groupAccess, setGroupAccess] = useState<"all" | "off" | "selected">("all");
  const [groupIds, setGroupIds] = useState("");
  const [sendGroupMessage, setSendGroupMessage] = useState<"off" | "confirm" | "allow">("off");
  const [readChatAttachments, setReadChatAttachments] = useState(false);
  const [editingPolicy, setEditingPolicy] = useState<GorillaChatPolicy | null>(null);
  const [botId, setBotId] = useState(initialBotId ?? "");
  const candidates = bots.filter((bot) => bot.enabled && profiles.some((profile) => profile.id === bot.profileId && supportsIsolatedReply(profile.runtime)));
  const peers = candidates.filter((bot) => bot.id !== botId && bot.preferences?.allowGroupAsk !== false);

  useEffect(() => {
    let current = true;
    let pending = false;
    const refresh = () => {
      if (pending) return;
      pending = true;
      void call(link, "GET /api/gorilla/chat").then((value) => {
        if (current) { setStatus(value); onStatus(value); }
      }, (cause) => { if (current) setError(teamBoardMessage(cause)); }).finally(() => { pending = false; });
    };
    refresh();
    void call(link, "GET /api/bots").then((value) => { if (current) setBots(value); }, (cause) => { if (current) setError(teamBoardMessage(cause)); });
    const timer = window.setInterval(refresh, 4000);
    return () => { current = false; window.clearInterval(timer); };
  }, [link, onStatus]);

  async function update(operation: () => Promise<GorillaChatStatus>, after?: () => void) {
    setBusy(true);
    setError("");
    try {
      const value = await operation();
      setStatus(value);
      onStatus(value);
      after?.();
    } catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  }

  function savePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Reveal the invalid field before the browser tries to focus it across pages.
    const invalid = event.currentTarget.querySelector<HTMLElement>(":invalid");
    if (invalid) {
      setPage(invalid.id === id + "-audience" ? "permissions" : "overview");
      const form = event.currentTarget;
      requestAnimationFrame(() => form.reportValidity());
      return;
    }
    const values = new FormData(event.currentTarget);
    const audience = values.get("audience");
    if (audience !== "owner" && audience !== "everyone") return;
    const read = (name: string) => String(values.get(name) ?? "").trim();
    const policy: GorillaChatPolicy = {
      botId: read("botId"), description: read("description"), capabilities: read("capabilities").split(/[,，、]/).map((label) => label.trim()).filter(Boolean),
      audience, ...(groupAccess !== "all" ? { groupAccess } : {}),
      ...(groupAccess === "selected" ? { groupIds: [...new Set(groupIds.split(/\s+/u).filter(Boolean))] } : {}),
      ...(sendGroupMessage !== "off" ? { sendGroupMessage } : {}),
      ...(readChatAttachments ? { readChatAttachments } : {}),
      projects: draftProjects.map(({ fileRoots, docRoots, ...project }) => {
        const roots = fileRoots?.map((path) => path.trim()).filter(Boolean);
        const docs = docRoots?.map((path) => path.trim()).filter(Boolean);
        return { ...project, ...(roots?.length ? { fileRoots: roots } : {}), ...(docs?.length ? { docRoots: docs } : {}) };
      }), rules: read("rules"),
    };
    for (const project of policy.projects) {
      const name = workspaces.find(({ id }) => id === project.workspaceId)?.name ?? "项目已移除";
      if (project.read.includes("markdown-read") && !project.docRoots?.length) return setValidation(`「${name}」请填写本地文档目录。`);
      const reviewers = project.consultBotIds ?? [];
      if (project.write["bot-consult"] && (!reviewers.length || reviewers.some((id) => !peers.some((bot) => bot.id === id)))) {
        return setValidation(`「${name}」请选择 1 至 3 个可咨询的 Bot，不能选择处理消息的 Bot。`);
      }
    }
    void update(() => call(link, "PUT /api/gorilla/chat/policy", {}, { ...policy, expectedPolicy: editingPolicy }), () => { setEditing(false); setPage("overview"); });
  }

  const receiving = !!status && ["connecting", "online", "reconnect"].includes(status.state);
  const pairing = status && (!status.robot || status.state === "expired" || replacing);
  const policy = status?.policy;
  const editingForm = !policy || editing;
  const conversations = [...new Set(status?.recent.map((item) => item.conversation))];
  const filter = conversations.includes(conversation) ? conversation : "";
  const recent = status?.recent.filter((item) => !filter || item.conversation === filter) ?? [];

  function beginEdit() {
    if (!policy || editing) return;
    setBotId(policy.botId);
    setEditingPolicy(policy);
    setDraftProjects(policy.projects);
    setGroupAccess(policy.groupAccess ?? "all");
    setGroupIds(policy.groupIds?.join("\n") ?? "");
    setSendGroupMessage(policy.sendGroupMessage ?? "off");
    setReadChatAttachments(!!policy.readChatAttachments);
    setEditing(true);
  }

  const activity = status && <>
    {!!status?.requests.length && <SettingCard title="待确认的操作">
      {status.requests.map((request) => <SettingField key={request.id} label={`${request.operation === "group-send" ? "主动发送群消息" : GORILLA_CHAT_WRITES[request.operation].name} · ${request.target}`} hint={<span className="gorilla-approval-change">{`${request.workspace} · ${request.actor ?? request.conversation}\n${request.change}`}</span>}>
        <div className="gorilla-chat-inline">
          <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void update(() => call(link, "POST /api/gorilla/chat/decisions", {}, { eventId: request.id, approve: false }))}>拒绝</button>
          <button className="btn-primary small" type="button" disabled={busy} onClick={() => void update(() => call(link, "POST /api/gorilla/chat/decisions", {}, { eventId: request.id, approve: true }))}>确认执行</button>
        </div>
      </SettingField>)}
    </SettingCard>}
    <SettingCard title="最近收到的消息" extra={conversations.length > 1 && <select aria-label="筛选对话" className="field" value={filter} onChange={(event) => setConversation(event.target.value)}>
      <option value="">全部对话</option>{conversations.map((name) => <option key={name}>{name}</option>)}
    </select>}>
      {recent.length ? <ul className="gorilla-chat-receipts">
        {recent.map((receipt) => <li key={receipt.id}><details>
          <summary><span>{receipt.conversation}</span><span>{receipt.question}</span></summary>
          <p>{receipt.question}</p><p><strong>回复</strong>　{receipt.reply || "暂无回复"}</p>
        </details></li>)}
      </ul> : <div className="settings-card-row settings-hint">暂无消息</div>}
    </SettingCard>
  </>;

  const overview = status?.robot && <div className="gorilla-activity">
    <SettingCard title="启动与接收" extra={policy && <button className={receiving ? "btn-ghost small" : "btn-primary small"} type="button" disabled={busy} onClick={() => void update(() => call(link, "PUT /api/gorilla/chat/reception", {}, { enabled: !receiving }))}>{receiving ? "暂停接收" : "上线接收"}</button>}>
      <SettingField label="随 Studio 启动连接" htmlFor={`${id}-startup`} hint="机器人已上线时，Host 下次启动后恢复接收。">
        <SettingSwitch id={`${id}-startup`} checked={status.startup} disabled={busy} onChange={(startup) => void update(() => call(link, "PUT /api/gorilla/chat/startup", {}, { startup }))} />
      </SettingField>
      {policy && <SettingField label="主人私聊" hint={status.ownerSession ? `已绑定：${status.ownerSession.title}。配对账号的私聊可使用该会话近期文字，收发记录也会显示在这里。` : "绑定后，配对账号的私聊可以使用当前会话近期文字，并在该会话显示收发记录。"}>
        <div className="gorilla-chat-inline">
          {currentSession?.kind === "main" && currentSession.runtime !== "remote" && !currentSession.archivedAt && currentSession.id !== status.ownerSession?.id && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void update(() => call(link, "PUT /api/gorilla/chat/binding", {}, { sessionId: currentSession.id }))}>绑定当前会话</button>}
          {status.ownerSession && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void update(() => call(link, "PUT /api/gorilla/chat/binding", {}, { sessionId: null }))}>解除绑定</button>}
        </div>
      </SettingField>}
    </SettingCard>
    {activity}
  </div>;

  return <div className="gorilla-platform-fields gorilla-chat" aria-label="机器人聊天设置">
    {status?.robot && !pairing && <div className="gorilla-project-toolbar">
      <nav className="gorilla-chat-tabs" aria-label="机器人聊天功能">
        <button type="button" aria-pressed={page === "overview"} onClick={() => setPage("overview")}><IconAgent />机器人概览</button>
        <button type="button" aria-pressed={page === "permissions"} onClick={() => { beginEdit(); setPage("permissions"); }}><IconShield />聊天与权限</button>
        <button type="button" aria-pressed={page === "messages"} onClick={() => setPage("messages")}><IconPlan />消息与审批{!!status.requests.length && <small>{status.requests.length}</small>}</button>
      </nav>
      <div className="gorilla-chat-inline"><strong>{status.robot.name}</strong><span className={`settings-pill${status.state === "online" ? " ok" : ""}`}>{chatStateLabel[status.state]}</span></div>
    </div>}
    {pairing && <SettingCard title="机器人聊天">
      <form className="gorilla-chat-form" onSubmit={(event) => {
        event.preventDefault();
        void update(() => call(link, "POST /api/gorilla/chat/pair", {}, { code }), () => { setPairRevision((revision) => revision + 1); setBotId(initialBotId ?? ""); setCode(""); setValidation(""); setReplacing(false); setPage("overview"); setEditing(false); setEditingPolicy(null); setDraftProjects([]); setGroupAccess("all"); setGroupIds(""); setSendGroupMessage("off"); setReadChatAttachments(false); });
      }}>
        <label htmlFor={`${id}-pair`}>机器人配对码</label>
        <div className="gorilla-chat-inline">
          <input id={`${id}-pair`} className="field" autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX" value={code} onChange={(event) => setCode(event.target.value)} required />
          <button className="btn-primary small" type="submit" disabled={busy || !code.trim()}>验证连接</button>
          {replacing && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => { setReplacing(false); setCode(""); }}>取消</button>}
        </div>
        <span className="settings-hint">在猩球办公的机器人接入页生成配对码。配对后请设置权限，再上线接收。</span>
      </form>
    </SettingCard>}
    {status?.robot && status.state !== "expired" && <div hidden={!!pairing}>
      {editingForm ? <form key={pairRevision} className="gorilla-policy" noValidate onChange={() => setValidation("")} onSubmit={savePolicy}>
        <div hidden={page !== "overview"}>
          <div className="gorilla-columns">
            <div className="gorilla-profile-fields">
              <div className="gorilla-project-toolbar">
                <h3>机器人资料</h3>
                {!policy && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setReplacing(true); setCode(""); }}>重新配对</button>}
              </div>
              <label htmlFor={`${id}-bot`}>处理消息的 Studio Bot</label>
              <select id={`${id}-bot`} name="botId" className="field" value={botId} onChange={(event) => setBotId(event.target.value)} required>
                <option value="">请选择已启用的 Codex 或 Claude Bot</option>{candidates.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
              <label htmlFor={`${id}-description`}>一句介绍</label><input id={`${id}-description`} name="description" className="field" placeholder="例如：回答 AmoStudio 的使用问题" defaultValue={editingPolicy?.description} required maxLength={300} />
              <label htmlFor={`${id}-capabilities`}>能力标签</label><input id={`${id}-capabilities`} name="capabilities" className="field" placeholder="例如：使用答疑、查任务状态" defaultValue={editingPolicy?.capabilities.join("、")} required />
              <label htmlFor={`${id}-rules`}>额外禁止事项</label><textarea id={`${id}-rules`} name="rules" className="field" rows={2} defaultValue={editingPolicy?.rules} placeholder="例如：不向群里公开客户姓名" maxLength={4000} />
            </div>
            {page === "overview" && overview}
          </div>
        </div>
        <div hidden={page !== "permissions"}>
          <div className="gorilla-columns">
            <div className="gorilla-profile-fields">
              <h3>聊天设置</h3>
              <label htmlFor={`${id}-audience`}>谁可以叫它</label><select id={`${id}-audience`} name="audience" className="field" defaultValue={editingPolicy?.audience ?? ""} required><option value="">请选择</option><option value="owner">仅我本人</option><option value="everyone">所在的私聊和群里的人</option></select>
              <label htmlFor={`${id}-groups`}>接收群消息</label><select id={`${id}-groups`} className="field" value={groupAccess} onChange={(event) => setGroupAccess(event.target.value as typeof groupAccess)}><option value="all">所在的全部群</option><option value="selected">指定群</option><option value="off">关闭</option></select>
              {groupAccess === "selected" && <>
                {status.groups?.map((group) => <label key={group.id}><input type="checkbox" checked={groupIds.split(/\s+/u).includes(group.id)} onChange={(event) => {
                  const selected = groupIds.split(/\s+/u).filter(Boolean);
                  setGroupIds((event.target.checked ? [...selected, group.id] : selected.filter((groupId) => groupId !== group.id)).join("\n"));
                }} /> {group.name ?? group.id}</label>)}
                <label htmlFor={`${id}-group-ids`}>已授权群 ID</label><textarea id={`${id}-group-ids`} className="field" rows={2} value={groupIds} onChange={(event) => setGroupIds(event.target.value)} placeholder="每行一个群 ID" />
              </>}
              <label htmlFor={`${id}-send-group`}>主动发送群消息</label><select id={`${id}-send-group`} className="field" value={sendGroupMessage} onChange={(event) => setSendGroupMessage(event.target.value as typeof sendGroupMessage)}><option value="off">关闭</option><option value="confirm">每次确认</option><option value="allow">直接执行</option></select>
              {sendGroupMessage !== "off" && <span className="settings-hint">可从私聊或获准的群发送原文到获准群。用法：向群「群名」发送：正文</span>}
              <label htmlFor={`${id}-read-attachments`}>读取来信附件</label><select id={`${id}-read-attachments`} className="field" value={readChatAttachments ? "allow" : "off"} onChange={(event) => setReadChatAttachments(event.target.value === "allow")}><option value="off">关闭</option><option value="allow">允许读取猩球提取的内容</option></select>
            </div>
            <ProjectPermissions projects={draftProjects} workspaces={workspaces} peers={peers} busy={busy} onChange={(projects) => { setValidation(""); setDraftProjects(projects); }} />
          </div>
        </div>
        {page === "messages" && <div className="gorilla-activity">{activity}</div>}
        <div className="gorilla-chat-inline gorilla-save">
          {validation ? <span className="form-error" role="alert">{validation}</span> : <span className="settings-hint">资料和权限一起保存</span>}
          {editing && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => { setEditing(false); setPage("overview"); setError(""); setValidation(""); }}>取消</button>}
          <button className="btn-primary small" type="submit" disabled={busy}>保存权限</button>
        </div>
      </form> : page === "messages" ? <div className="gorilla-activity">{activity}</div> : <div className="gorilla-columns">
        <div className="gorilla-profile-fields">
          <h3>机器人资料</h3>
          <span className="settings-hint">处理消息的 Studio Bot</span><strong>{bots.find((bot) => bot.id === policy.botId)?.name ?? "不可用"}</strong>
          <span className="settings-hint">一句介绍</span><span>{policy.description}</span>
          <span className="settings-hint">能力标签</span><span>{policy.capabilities.join("、")}</span>
          <span className="settings-hint">额外禁止事项</span><span>{policy.rules || "无"}</span>
          <span className="settings-hint">可用范围 · {policy.audience === "owner" ? "仅我本人" : "所在的私聊和群里的人"}</span>
          <span>{policy.projects.length ? `已配置 ${policy.projects.length} 个项目的权限` : "仅公开答疑"}</span>
          <div className="gorilla-chat-inline">
            <button type="button" className="btn-ghost small" disabled={busy} onClick={beginEdit}>编辑资料</button>
            <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setReplacing(true); setCode(""); }}>重新配对</button>
          </div>
        </div>
        {overview}
      </div>}
    </div>}
    {(error || status?.error) && <p className="form-error" role="alert">{error || status?.error}</p>}
  </div>;
}
