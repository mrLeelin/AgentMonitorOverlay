import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { GORILLA_CHAT_WRITES, supportsIsolatedReply, type GorillaChatPolicy, type GorillaChatStatus, type GorillaProjectPermissions, type ModelProfile, type Session, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../../host/client.js";
import { BotAvatar } from "../../bots/BotAvatar.js";
import { SettingCard, SettingSwitch } from "../../settings/SettingField.js";
import { teamBoardMessage } from "../../teamtasks/SharedTeamBoard.js";
import { ProjectPermissions } from "./ProjectPermissions.js";
import { revealAttention } from "./navigation.js";

export const chatStateLabel: Record<GorillaChatStatus["state"], string> = {
  unpaired: "未配对", setup: "待完成设置", paused: "已暂停", connecting: "连接中", online: "在线接收", reconnect: "重连中", expired: "凭据失效",
};

type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "warn"; text: string } | { kind: "error"; text: string };
type ChatPage = "settings" | "activity" | "profile";

interface Draft {
  botId: string;
  description: string;
  capabilities: string[];
  rules: string;
  audience: "owner" | "everyone";
  groupAccess: "all" | "selected" | "off";
  groupIdsText: string;
  sendGroupMessage: "off" | "confirm" | "allow";
  readChatAttachments: boolean;
  readGroupHistory: boolean;
  webSearch: boolean;
  projects: GorillaProjectPermissions[];
}

function draftFromPolicy(policy: GorillaChatPolicy | null | undefined, fallbackBotId: string): Draft {
  if (!policy) {
    return {
      botId: fallbackBotId, description: "", capabilities: [], rules: "",
      audience: "owner", groupAccess: "all", groupIdsText: "",
      sendGroupMessage: "off", readChatAttachments: false, readGroupHistory: false, webSearch: false,
      projects: [],
    };
  }
  return {
    botId: policy.botId,
    description: policy.description,
    capabilities: [...policy.capabilities],
    rules: policy.rules,
    audience: policy.audience,
    groupAccess: policy.groupAccess ?? "all",
    groupIdsText: policy.groupIds?.join("\n") ?? "",
    sendGroupMessage: policy.sendGroupMessage ?? "off",
    readChatAttachments: !!policy.readChatAttachments,
    readGroupHistory: !!policy.readGroupHistory,
    webSearch: !!policy.webSearch,
    projects: policy.projects,
  };
}

function buildPolicy(draft: Draft): GorillaChatPolicy {
  return {
    botId: draft.botId.trim(),
    description: draft.description.trim(),
    capabilities: draft.capabilities.map((item) => item.trim()).filter(Boolean),
    audience: draft.audience,
    ...(draft.groupAccess !== "all" ? { groupAccess: draft.groupAccess } : {}),
    ...(draft.groupAccess === "selected" ? { groupIds: [...new Set(draft.groupIdsText.split(/\s+/u).filter(Boolean))] } : {}),
    ...(draft.sendGroupMessage !== "off" ? { sendGroupMessage: draft.sendGroupMessage } : {}),
    ...(draft.readChatAttachments ? { readChatAttachments: true } : {}),
    ...(draft.readGroupHistory ? { readGroupHistory: true } : {}),
    ...(draft.webSearch ? { webSearch: true } : {}),
    projects: draft.projects.map(({ fileRoots, docRoots, ...project }) => {
      const roots = fileRoots?.map((path) => path.trim()).filter(Boolean);
      const docs = docRoots?.map((path) => path.trim()).filter(Boolean);
      return { ...project, ...(roots?.length ? { fileRoots: roots } : {}), ...(docs?.length ? { docRoots: docs } : {}) };
    }),
    rules: draft.rules.trim(),
  };
}

function validateDraft(draft: Draft, candidates: readonly StudioBot[], workspaces: readonly Workspace[]): string | null {
  if (!draft.botId || !candidates.some((bot) => bot.id === draft.botId)) return "请选择处理消息的 Studio Bot";
  if (!draft.description.trim()) return "请先在「资料与连接」填写一句介绍";
  if (!draft.capabilities.some((item) => item.trim())) return "请先在「资料与连接」添加至少 1 个能力标签";
  const peers = candidates.filter((bot) => bot.id !== draft.botId && bot.preferences?.receiveMessages !== false && bot.preferences?.allowGroupAsk !== false);
  for (const project of draft.projects) {
    const live = workspaces.find((workspace) => workspace.id === project.workspaceId && !workspace.archivedAt && !workspace.builtin);
    if (!live) return "请先移除已归档或不可用的项目";
    const reviewers = project.consultBotIds ?? [];
    if (project.write["bot-consult"] && (!reviewers.length || reviewers.some((peerId) => !peers.some((bot) => bot.id === peerId)))) {
      return `「${live.name}」请选择 1 至 3 个参与评审的 Bot`;
    }
  }
  return null;
}

export function ChatSettings({ link, initialBotId, profiles, workspaces, currentSession, onStatus, attentionId }: {
  attentionId?: string;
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
  const [replacing, setReplacing] = useState(false);
  const [page, setPage] = useState<ChatPage>(attentionId ? "activity" : "settings");
  const [conversation, setConversation] = useState("");
  const [capInput, setCapInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const [draft, setDraft] = useState<Draft>(() => draftFromPolicy(null, initialBotId ?? ""));

  const initializedRef = useRef(false);
  const serverPolicyRef = useRef<GorillaChatPolicy | null>(null);
  const savingRef = useRef(false);
  const queuedRef = useRef<Draft | null>(null);
  const debounceRef = useRef<number | undefined>(undefined);
  const fadeRef = useRef<number | undefined>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; queuedRef.current = null; };
  }, []);

  const candidates = bots.filter((bot) => bot.enabled && profiles.some((profile) => profile.id === bot.profileId && supportsIsolatedReply(profile.runtime)));
  const peers = candidates.filter((bot) => bot.id !== draft.botId && bot.preferences?.receiveMessages !== false && bot.preferences?.allowGroupAsk !== false);
  const candidatesRef = useRef(candidates);
  const workspacesRef = useRef(workspaces);
  candidatesRef.current = candidates;
  workspacesRef.current = workspaces;

  useEffect(() => {
    let current = true;
    let pending = false;
    const refresh = () => {
      if (pending) return;
      pending = true;
      void call(link, "GET /api/gorilla/chat").then((value) => {
        if (!current) return;
        setStatus(value);
        onStatus(value);
        if (!savingRef.current && !queuedRef.current && debounceRef.current === undefined) {
          serverPolicyRef.current = value.policy;
          if (!initializedRef.current) {
            initializedRef.current = true;
            setDraft(draftFromPolicy(value.policy, initialBotId ?? ""));
            if (!attentionId && value.robot && !value.policy) setPage("profile");
          }
        }
      }, (cause) => { if (current) setError(teamBoardMessage(cause)); }).finally(() => { pending = false; });
    };
    refresh();
    void call(link, "GET /api/bots").then((value) => {
      if (!current) return;
      setBots(value);
      setDraft((prev) => prev.botId ? prev : {
        ...prev,
        botId: initialBotId || value.find((bot) => bot.enabled && profiles.some((profile) => profile.id === bot.profileId && supportsIsolatedReply(profile.runtime)))?.id || "",
      });
    }, (cause) => { if (current) setError(teamBoardMessage(cause)); });
    const timer = window.setInterval(refresh, 4000);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.clearTimeout(debounceRef.current);
      window.clearTimeout(fadeRef.current);
    };
  }, [link, onStatus, initialBotId, profiles, attentionId]);

  async function flushSave(nextDraft: Draft) {
    if (!mounted.current) return;
    const issue = validateDraft(nextDraft, candidatesRef.current, workspacesRef.current);
    if (issue) {
      setSaveState({ kind: "warn", text: issue });
      return;
    }
    if (savingRef.current) {
      queuedRef.current = nextDraft;
      return;
    }
    savingRef.current = true;
    setSaveState({ kind: "saving" });
    setError("");
    try {
      const policy = buildPolicy(nextDraft);
      const value = await call(link, "PUT /api/gorilla/chat/policy", {}, { ...policy, expectedPolicy: serverPolicyRef.current });
      if (!mounted.current) return;
      serverPolicyRef.current = value.policy;
      setStatus(value);
      onStatus(value);
      if (queuedRef.current) {
        const queued = queuedRef.current;
        queuedRef.current = null;
        savingRef.current = false;
        void flushSave(queued);
        return;
      }
      setSaveState({ kind: "saved" });
      window.clearTimeout(fadeRef.current);
      fadeRef.current = window.setTimeout(() => setSaveState((prev) => prev.kind === "saved" ? { kind: "idle" } : prev), 2000);
    } catch (cause) {
      queuedRef.current = null;
      const message = teamBoardMessage(cause);
      setSaveState({ kind: "error", text: message });
      setError(message);
    } finally {
      savingRef.current = false;
    }
  }

  function mutate(updater: (prev: Draft) => Draft, immediate = true) {
    setDraft((prev) => {
      const next = updater(prev);
      window.clearTimeout(debounceRef.current);
      if (immediate) {
        debounceRef.current = undefined;
        void flushSave(next);
      } else {
        const issue = validateDraft(next, candidatesRef.current, workspacesRef.current);
        if (issue) setSaveState({ kind: "warn", text: issue });
        else setSaveState({ kind: "saving" });
        debounceRef.current = window.setTimeout(() => {
          debounceRef.current = undefined;
          void flushSave(next);
        }, 420);
      }
      return next;
    });
  }

  async function runAction(operation: () => Promise<GorillaChatStatus>, after?: (value: GorillaChatStatus) => void) {
    setBusy(true);
    setError("");
    try {
      const value = await operation();
      if (!mounted.current) return;
      setStatus(value);
      onStatus(value);
      after?.(value);
    } catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  }

  function addCapabilities(raw: string) {
    const items = raw.split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    if (!items.length) return;
    setCapInput("");
    mutate((prev) => ({ ...prev, capabilities: [...new Set([...prev.capabilities, ...items])].slice(0, 12) }), true);
  }

  const receiving = !!status && ["connecting", "online", "reconnect"].includes(status.state);
  const pairing = status && (!status.robot || status.state === "expired" || replacing);
  const handler = candidates.find((bot) => bot.id === draft.botId) ?? bots.find((bot) => bot.id === draft.botId);
  const conversations = [...new Set(status?.recent.map((item) => item.conversation))];
  const filter = conversations.includes(conversation) ? conversation : "";
  const recent = status?.recent.filter((item) => !filter || item.conversation === filter) ?? [];
  const selectedGroupIds = draft.groupIdsText.split(/\s+/u).filter(Boolean);

  return <div className="gorilla-chat gc-root" aria-label="机器人聊天设置">
    {pairing && <SettingCard title="机器人聊天">
      <form className="gorilla-chat-form" onSubmit={(event) => {
        event.preventDefault();
        void runAction(() => call(link, "POST /api/gorilla/chat/pair", {}, { code }), (value) => {
          serverPolicyRef.current = value.policy;
          initializedRef.current = true;
          const fallbackBot = initialBotId || candidates[0]?.id || "";
          setDraft(draftFromPolicy(value.policy, fallbackBot));
          setCode("");
          setReplacing(false);
          setSaveState({ kind: "idle" });
          setPage(value.policy ? "settings" : "profile");
        });
      }}>
        <label htmlFor={`${id}-pair`}>机器人配对码</label>
        <div className="gorilla-chat-inline">
          <input id={`${id}-pair`} className="field" autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX" value={code} onChange={(event) => setCode(event.target.value)} required />
          <button className="btn-primary small" type="submit" disabled={busy || !code.trim()}>验证连接</button>
          {replacing && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => { setReplacing(false); setCode(""); }}>取消</button>}
        </div>
        <span className="settings-hint">在猩球办公的机器人接入页生成配对码。配对后填写资料即可自动保存并上线。</span>
      </form>
    </SettingCard>}

    {status?.robot && status.state !== "expired" && !pairing && <>
      <header className="gc-header">
        <div className="gc-identity">
          <BotAvatar botId={handler?.id} name={handler?.name ?? status.robot.name} avatar={handler?.avatar} size={34} />
          <div className="gc-identity-text">
            <strong>{status.robot.name}</strong>
            <span>{handler?.name ?? "未选择处理 Bot"} · 已授权 {draft.projects.length} 个项目</span>
          </div>
        </div>
        <div className="gc-header-actions">
          <span className={`gc-save-pill${saveState.kind !== "idle" ? ` is-${saveState.kind}` : ""}`} role={saveState.kind === "warn" || saveState.kind === "error" ? "alert" : "status"}>
            {saveState.kind === "saving" ? "保存中…" : saveState.kind === "saved" ? "已自动保存" : saveState.kind === "warn" || saveState.kind === "error" ? saveState.text : ""}
          </span>
          <button type="button" className="gc-status-btn" disabled={busy || !status.policy} title={status.policy ? "点击切换在线或暂停接收" : "请先在「资料与连接」完善机器人资料"} onClick={() => void runAction(() => call(link, "PUT /api/gorilla/chat/reception", {}, { enabled: !receiving }))}>
            <span className={`gc-dot${status.state === "online" ? " online" : receiving ? " connecting" : ""}`} />
            <span>{chatStateLabel[status.state]}</span>
          </button>
        </div>
      </header>

      <nav className="gc-tabs" aria-label="机器人聊天功能">
        <button type="button" aria-pressed={page === "settings"} onClick={() => setPage("settings")}>权限设置</button>
        <button type="button" aria-pressed={page === "activity"} onClick={() => setPage("activity")}>
          待办与记录{!!status.requests.length && <span className="gc-tab-badge">{status.requests.length}</span>}
        </button>
        <button type="button" aria-pressed={page === "profile"} onClick={() => setPage("profile")}>资料与连接</button>
      </nav>

      <div className="gc-body">
        {page === "settings" && <>
          <section className="gc-section" aria-labelledby={`${id}-scope-title`}>
            <div className="gc-section-head">
              <h2 id={`${id}-scope-title`}>对话范围</h2>
              <span>决定谁能呼叫机器人以及群聊和扩展能力</span>
            </div>
            <div className="gc-card">
              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>谁可以叫它</strong>
                  <p>本地 Bot 评审等高成本能力仍仅限主人私聊</p>
                </div>
                <div className="gc-seg" role="group" aria-label="谁可以叫它">
                  <button type="button" disabled={busy} aria-pressed={draft.audience === "owner"} onClick={() => mutate((prev) => ({ ...prev, audience: "owner" }), true)}>仅我本人</button>
                  <button type="button" disabled={busy} aria-pressed={draft.audience === "everyone"} onClick={() => mutate((prev) => ({ ...prev, audience: "everyone" }), true)}>私聊和群里的人</button>
                </div>
              </div>

              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>接收群消息</strong>
                  <p>控制机器人在哪些猩球群里响应 @ 消息</p>
                </div>
                <div className="gc-seg" role="group" aria-label="接收群消息">
                  <button type="button" disabled={busy} aria-pressed={draft.groupAccess === "all"} onClick={() => mutate((prev) => ({ ...prev, groupAccess: "all" }), true)}>全部群</button>
                  <button type="button" disabled={busy} aria-pressed={draft.groupAccess === "selected"} onClick={() => mutate((prev) => ({ ...prev, groupAccess: "selected" }), true)}>指定群</button>
                  <button type="button" disabled={busy} aria-pressed={draft.groupAccess === "off"} onClick={() => mutate((prev) => ({ ...prev, groupAccess: "off" }), true)}>关闭</button>
                </div>
              </div>

              {draft.groupAccess === "selected" && <div className="gc-sub-band">
                {!!status.groups?.length && <div className="gc-chips">
                  {status.groups.map((group) => {
                    const selected = selectedGroupIds.includes(group.id);
                    return <button key={group.id} type="button" className={`gc-chip${selected ? " selected" : ""}`} aria-pressed={selected} onClick={() => {
                      const next = selected ? selectedGroupIds.filter((item) => item !== group.id) : [...selectedGroupIds, group.id];
                      mutate((prev) => ({ ...prev, groupIdsText: next.join("\n") }), true);
                    }}>{group.name ?? group.id}</button>;
                  })}
                </div>}
                <label className="gc-row-label" htmlFor={`${id}-group-ids`}>
                  <span>已授权群 ID（每行一个）</span>
                </label>
                <textarea id={`${id}-group-ids`} className="field" rows={2} value={draft.groupIdsText} placeholder="每行一个群 ID" onChange={(event) => mutate((prev) => ({ ...prev, groupIdsText: event.target.value }), false)} />
              </div>}

              {draft.groupAccess !== "off" && <div className="gc-row">
                <label className="gc-row-label" htmlFor={`${id}-group-history`}>
                  <strong>读取近期群聊</strong>
                  <p>允许读取本群近期消息用于总结讨论并更新方案文档</p>
                </label>
                <SettingSwitch id={`${id}-group-history`} checked={draft.readGroupHistory} disabled={busy} onChange={(checked) => mutate((prev) => ({ ...prev, readGroupHistory: checked }), true)} />
              </div>}

              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>主动发送群消息</strong>
                  <p>允许从私聊或获准的群将原文转发到获准群</p>
                </div>
                <div className="gc-seg" role="group" aria-label="主动发送群消息">
                  <button type="button" disabled={busy} aria-pressed={draft.sendGroupMessage === "off"} onClick={() => mutate((prev) => ({ ...prev, sendGroupMessage: "off" }), true)}>关闭</button>
                  <button type="button" disabled={busy} data-tone="confirm" aria-pressed={draft.sendGroupMessage === "confirm"} onClick={() => mutate((prev) => ({ ...prev, sendGroupMessage: "confirm" }), true)}>需确认</button>
                  <button type="button" disabled={busy} data-tone="allow" aria-pressed={draft.sendGroupMessage === "allow"} onClick={() => mutate((prev) => ({ ...prev, sendGroupMessage: "allow" }), true)}>直接执行</button>
                </div>
              </div>

              {draft.sendGroupMessage !== "off" && <div className="gc-sub-band gc-sub-inline">
                <span>用法示例：<code>向群「群名」发送：正文</code></span>
              </div>}

              <div className="gc-row">
                <label className="gc-row-label" htmlFor={`${id}-attachments`}>
                  <strong>读取来信附件</strong>
                  <p>允许模型参考猩球提取的图片说明与文档文本</p>
                </label>
                <SettingSwitch id={`${id}-attachments`} checked={draft.readChatAttachments} disabled={busy} onChange={(checked) => mutate((prev) => ({ ...prev, readChatAttachments: checked }), true)} />
              </div>

              <div className="gc-row">
                <label className="gc-row-label" htmlFor={`${id}-websearch`}>
                  <strong>联网查资料</strong>
                  <p>允许只读搜索公开资料。当前猩球聊天仅保存授权，独立回复暂不支持联网搜索。</p>
                </label>
                <SettingSwitch id={`${id}-websearch`} checked={draft.webSearch} disabled={busy} onChange={(checked) => mutate((prev) => ({ ...prev, webSearch: checked }), true)} />
              </div>
            </div>
          </section>

          <ProjectPermissions
            projects={draft.projects}
            workspaces={workspaces}
            peers={peers}
            busy={busy}
            onChange={(projects, immediate = true) => mutate((prev) => ({ ...prev, projects }), immediate)}
          />
        </>}

        {page === "activity" && <>
          <section className="gc-section">
            <div className="gc-section-head">
              <h2>待确认的操作</h2>
              <span>需你在 Studio 确认后才执行</span>
            </div>
            <div className="gc-card">
              {!status.requests.length ? <div className="gc-empty">当前没有待确认的操作</div> : status.requests.map((request) => (
                <div key={request.id} className="gc-approval" data-attention-target={request.id === attentionId || undefined} ref={request.id === attentionId ? revealAttention : undefined}>
                  <div className="gc-approval-head">
                    <div className="gc-row-label">
                      <strong>{request.operation === "group-send" ? "主动发送群消息" : GORILLA_CHAT_WRITES[request.operation].name} · {request.target}</strong>
                      <p>{request.workspace} · {request.conversation}{request.actor && " · "+request.actor}{request.actorTag && "（身份 "+request.actorTag+"）"}</p>
                      {!request.canApprove && <p>{request.approvalIssue || "无法核对原申请，请让发起人重新申请。"}</p>}
                    </div>
                    <div className="gorilla-chat-inline">
                      <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void runAction(() => call(link, "POST /api/gorilla/chat/decisions", {}, { eventId: request.id, approve: false }))}>拒绝</button>
                      <button className="btn-primary small" type="button" disabled={busy || !request.canApprove} onClick={() => void runAction(() => call(link, "POST /api/gorilla/chat/decisions", {}, { eventId: request.id, approve: true }))}>确认执行</button>
                    </div>
                  </div>
                  <pre className="gc-approval-diff">{request.change}</pre>
                </div>
              ))}
            </div>
          </section>

          {status.policy && <section className="gc-section">
            <div className="gc-section-head">
              <h2>主人私聊绑定</h2>
              <span>仅配对账号本人私聊生效</span>
            </div>
            <div className="gc-card">
              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>{status.ownerSession ? `已绑定：${status.ownerSession.title}` : "未绑定本地会话"}</strong>
                  <p>绑定后，主人私聊可参考该会话近期文字，收发记录也会同步显示在该会话</p>
                </div>
                <div className="gorilla-chat-inline">
                  {currentSession?.kind === "main" && currentSession.runtime !== "remote" && !currentSession.archivedAt && currentSession.id !== status.ownerSession?.id && (
                    <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void runAction(() => call(link, "PUT /api/gorilla/chat/binding", {}, { sessionId: currentSession.id }))}>绑定当前会话</button>
                  )}
                  {status.ownerSession && (
                    <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void runAction(() => call(link, "PUT /api/gorilla/chat/binding", {}, { sessionId: null }))}>解除绑定</button>
                  )}
                </div>
              </div>
            </div>
          </section>}

          <section className="gc-section">
            <div className="gc-section-head">
              <h2>最近收到的消息</h2>
              {conversations.length > 1 && <select aria-label="筛选对话" className="field gc-filter-select" value={filter} onChange={(event) => setConversation(event.target.value)}>
                <option value="">全部对话</option>
                {conversations.map((name) => <option key={name}>{name}</option>)}
              </select>}
            </div>
            <div className="gc-card">
              {recent.length ? <ul className="gorilla-chat-receipts">
                {recent.map((receipt) => <li key={receipt.id}><details>
                  <summary><span>{receipt.conversation}</span><span>{receipt.question}</span></summary>
                  <p>{receipt.question}</p>
                  <p><strong>回复</strong>　{receipt.reply || "暂无回复"}</p>
                </details></li>)}
              </ul> : <div className="gc-empty">暂无消息</div>}
            </div>
          </section>
        </>}

        {page === "profile" && <>
          <section className="gc-section">
            <div className="gc-section-head">
              <h2>基础资料</h2>
              <span>展示在猩球里的机器人名片与处理模型，修改自动保存</span>
            </div>
            <div className="gc-card">
              <div className="gc-row">
                <label className="gc-row-label" htmlFor={`${id}-bot`}>
                  <strong>处理消息的 Studio Bot</strong>
                  <p>{candidates.length ? "负责在本地生成回复与整理方案文档" : "请先启用一个 Codex 或 Claude Bot"}</p>
                </label>
                <div className="gc-bot-picker-wrap">
                  <select id={`${id}-bot`} className="field gorilla-bot-select" value={handler?.id ?? ""} disabled={busy || !candidates.length} onChange={(event) => mutate((prev) => ({ ...prev, botId: event.target.value }), true)}
                    onKeyDown={(event) => { if (event.key === "Escape" && event.currentTarget.matches(":open")) event.stopPropagation(); }}>
                    <button type="button" title={handler?.name}>
                      {handler && <BotAvatar botId={handler.id} name={handler.name} avatar={handler.avatar} size={26} />}
                      <span className="gorilla-bot-name">{handler?.name ?? (candidates.length ? "选择 Studio Bot" : "暂无可用的 Bot")}</span>
                    </button>
                    <option value="" disabled hidden>选择 Studio Bot</option>
                    {candidates.map((bot) => <option key={bot.id} value={bot.id} title={bot.name}>
                      <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={26} />
                      <span className="gorilla-bot-name">{bot.name}</span>
                    </option>)}
                  </select>
                </div>
              </div>

              <div className="gc-row gc-row-stack">
                <label className="gc-row-label" htmlFor={`${id}-description`}><strong>一句介绍</strong></label>
                <input id={`${id}-description`} className="field" placeholder="例如：协助讨论需求、查进度并自动维护项目方案文档" value={draft.description} maxLength={300} onChange={(event) => mutate((prev) => ({ ...prev, description: event.target.value }), false)} />
              </div>

              <div className="gc-row gc-row-stack">
                <label className="gc-row-label" htmlFor={`${id}-capabilities`}><strong>能力标签</strong></label>
                <div className="gc-chips">
                  {draft.capabilities.map((cap, index) => (
                    <span key={`${cap}-${index}`} className="gc-cap-tag">
                      {cap}
                      <button type="button" aria-label={`移除 ${cap}`} onClick={() => mutate((prev) => ({ ...prev, capabilities: prev.capabilities.filter((_, idx) => idx !== index) }), true)}>×</button>
                    </span>
                  ))}
                  <input id={`${id}-capabilities`} className="field gc-cap-input" placeholder="输入标签按回车添加" value={capInput}
                    onChange={(event) => setCapInput(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCapabilities(capInput); } }}
                    onBlur={() => { if (capInput.trim()) addCapabilities(capInput); }} />
                </div>
              </div>

              <div className="gc-row gc-row-stack">
                <label className="gc-row-label" htmlFor={`${id}-rules`}>
                  <strong>额外禁止事项</strong>
                  <p>用于约束回复口径；实际读写权限由「权限设置」强制拦截</p>
                </label>
                <textarea id={`${id}-rules`} className="field" rows={2} value={draft.rules} maxLength={4000} placeholder="例如：不向群里公开客户姓名" onChange={(event) => mutate((prev) => ({ ...prev, rules: event.target.value }), false)} />
              </div>
            </div>
          </section>

          <section className="gc-section">
            <div className="gc-section-head">
              <h2>连接与启动</h2>
            </div>
            <div className="gc-card">
              <div className="gc-row">
                <label className="gc-row-label" htmlFor={`${id}-startup`}>
                  <strong>随 Studio 启动自动连接</strong>
                  <p>机器人处于在线状态时，Host 下次启动后自动恢复接收</p>
                </label>
                <SettingSwitch id={`${id}-startup`} checked={status.startup} disabled={busy} onChange={(startup) => void runAction(() => call(link, "PUT /api/gorilla/chat/startup", {}, { startup }))} />
              </div>
              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>猩球配对凭据</strong>
                  <p>当前已配对「{status.robot.name}」，凭据保存在本机凭据管理器</p>
                </div>
                <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setReplacing(true); setCode(""); }}>重新配对</button>
              </div>
            </div>
          </section>
        </>}
      </div>
    </>}

    {(error || status?.error) && <p className="form-error" role="alert">{error || status?.error}</p>}
  </div>;
}
