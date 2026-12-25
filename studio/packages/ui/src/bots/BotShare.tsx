import { useEffect, useState } from "react";
import { DEFAULT_BOT_PREFERENCES, supportsFast, supportsReadOnlyBotRuntime, type BotInput, type DutyItem, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { activeModel, loadChoices } from "../lib/choices.js";
import { showToast } from "../lib/toast.js";
import { scheduleText } from "../settings/DutyPage.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import { botProfiles, newBotDraft } from "./roster.js";
import { botPatrols, botSharePackageFileName, copyName, createBotSharePackage, matchSharedSkills, shareLink, shareText, type BotSharePackage, type SharedPatrol } from "./sharePackage.js";
import "./BotShare.css";

function PatrolList({ items }: { items: SharedPatrol[] }) {
  return <div className="bot-share-patrols">{items.map((item, index) => <details key={index}>
    <summary>{item.title} · {scheduleText(item.schedule)}</summary><pre>{item.prompt}</pre>
  </details>)}</div>;
}

export function BotShare({ bot, runtime, jobs, onClose }: { bot: StudioBot; runtime?: string; jobs: DutyItem[]; onClose(): void }) {
  const [memory, setMemory] = useState(false);
  const [patrol, setPatrol] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Freeze the reviewed text while the dialog is open. A background memory update must not change what is sent.
  const [snapshot] = useState(() => ({ bot, runtime, patrols: botPatrols(bot, jobs) }));
  const { patrols } = snapshot;
  const [purpose, setPurpose] = useState(snapshot.bot.purpose);
  const [experience, setExperience] = useState(snapshot.bot.memory);
  const data = createBotSharePackage({ ...snapshot.bot, purpose, memory: experience }, snapshot.runtime, memory, patrol ? patrols : []);
  function download(text: string, name: string, mime: string) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const anchor = document.createElement("a");
    anchor.download = name;
    anchor.href = url;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  async function send(method: "link" | "file" | "soul") {
    setError("");
    setNotice("");
    try {
      if (!purpose.trim()) throw new Error("请填写要分享的职责。");
      if (method === "soul") return download(purpose, "SOUL.md", "text/markdown");
      const text = shareText(data);
      if (method === "file") return download(text, botSharePackageFileName(data.name), "application/json");
      const link = shareLink(text);
      await copyText(link);
      setNotice(link.length > 2048 ? "已复制离线链接。链接较长，若发送受限请改用分享包。" : "已复制离线链接。");
    } catch (err) { setError(err instanceof Error ? err.message : "分享失败，请重试。"); }
  }
  return <Modal portal label="分享 Bot" className="bot-dialog bot-share" backdropClassName="bot-backdrop" onClose={onClose}>
    <BotDialogHeader title="分享机器人" onClose={onClose} />
    <div className="bot-share-card">
      <div className="bot-share-identity"><BotAvatar botId={snapshot.bot.id} avatar={data.avatar} name={data.name} size={42} />
        <div><strong>{data.name}</strong><p className="settings-hint">{[data.model?.runtime, data.model?.model, data.model?.effort, data.model?.fast ? "Fast" : ""].filter(Boolean).join(" · ") || "使用接收方的本机模型"}</p></div>
      </div>
      <label className="bot-form-field">职责 · 仅修改此次分享
        <textarea className="field" rows={3} maxLength={8000} value={purpose} onChange={event => { setPurpose(event.target.value); setNotice(""); }} />
      </label>
      {!!data.skills.length && <p className="settings-hint">专用技能仅分享名称和来源，接收方需已安装。<br />{data.skills.map(s => s.name).join("、")}</p>}
    </div>
    <div className="bot-share-options">
      <label><input type="checkbox" disabled={!snapshot.bot.memory.trim()} checked={memory} onChange={event => { setMemory(event.target.checked); setNotice(""); }} />包含长期记忆 <small>{experience.length} 字</small></label>
      {memory && <textarea className="field" aria-label="本次分享的长期记忆" rows={3} maxLength={32000} value={experience} onChange={event => { setExperience(event.target.value); setNotice(""); }} />}
      <label><input type="checkbox" disabled={!patrols.length} checked={patrol} onChange={event => { setPatrol(event.target.checked); setNotice(""); }} />包含巡视指令和时间 <small>{patrols.length} 项</small></label>
      {patrol && <PatrolList items={patrols} />}
    </div>
    <p className="settings-hint">分享包和离线链接均含明文资料，请先检查敏感信息。聊天记录、项目绑定、账号和权限留在本机。</p>
    <p className="settings-hint">接收方点击机器人列表旁的加号，选择「导入机器人」，粘贴链接或选择分享包。</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="bot-share-notice" role="status">{notice}</p>}
    <footer className="bot-dialog-actions">
      <button className="link-btn left" type="button" onClick={() => void send("soul")}>下载职责文件</button>
      <button className="btn-ghost" type="button" onClick={() => void send("link")}>复制离线链接</button>
      <button className="btn-primary" type="button" onClick={() => void send("file")}>下载分享包</button>
    </footer>
  </Modal>;
}

export async function sharedDraft(link: HostLink, data: BotSharePackage, profiles: readonly ModelProfile[], bots: readonly StudioBot[]) {
  const choices = botProfiles(profiles);
  const hint = data.model;
  const profile = choices.find(p => p.runtime === hint?.runtime && supportsReadOnlyBotRuntime(p.runtime)) ??
    choices.find(p => supportsReadOnlyBotRuntime(p.runtime));
  const draft: BotInput = { ...newBotDraft([]), profileId: profile?.id ?? "", name: copyName(data.name, bots), avatar: data.avatar,
    purpose: data.purpose, memory: data.memory ?? "", preferences: { ...DEFAULT_BOT_PREFERENCES, allowGroupAsk: false, allowPlaneIntake: false } };
  if (profile && hint && profile.runtime === hint.runtime) {
    const catalog = await loadChoices(link, profile.id).catch(() => null);
    const model = catalog && activeModel(catalog, { model: hint.model ?? undefined });
    if (catalog && model && catalog.models.includes(model)) {
      draft.model = hint.model;
      if (hint.effort && model.efforts.includes(hint.effort)) draft.effort = hint.effort;
      if (model.fast && supportsFast(profile.runtime)) draft.fast = hint.fast;
    }
  }
  return draft;
}

export function useSharedSkills(link: HostLink, data: BotSharePackage | undefined, draft: BotInput) {
  const { profileId, workspaceId } = draft;
  const [result, setResult] = useState<{ key: string; data: BotSharePackage; skills: ReturnType<typeof matchSharedSkills>; note?: string }>();
  const key = JSON.stringify([profileId, workspaceId]);
  const needed = data?.skills.length && profileId;
  useEffect(() => {
    if (!needed || !data) return;
    let stale = false;
    void call(link, "POST /api/bot-skills/catalog", {}, { profileId, workspaceId }).then(catalog => {
      if (!stale) setResult({ key, data, skills: matchSharedSkills(data.skills, catalog.skills), note: catalog.note });
    }, () => {
      if (!stale) setResult({ key, data, skills: matchSharedSkills(data.skills, []), note: "未能读取本机技能，可在创建后手动添加。" });
    });
    return () => { stale = true; };
  }, [data, key, profileId, workspaceId, needed, link.url, link.token]);
  if (!needed) return { skills: { matched: [], missing: [] }, note: "" };
  return result?.key === key && result.data === data ? result : undefined;
}

export function SharePreview({ data, result, patrol, onPatrol, disabled }: {
  data: BotSharePackage; result: ReturnType<typeof useSharedSkills>; patrol: boolean; onPatrol(value: boolean): void; disabled: boolean;
}) {
  return <div className="bot-share-card">
    <strong>确认后创建独立副本</strong>
    <p className="settings-hint">请核对职责、记忆和本机权限。主动协作默认开启，接单保持关闭。</p>
    {data.model && <p>原模型 · {[data.model.runtime, data.model.model ?? "渠道默认", data.model.effort, data.model.fast ? "Fast" : ""].filter(Boolean).join(" · ")}。以当前选择为准。</p>}
    {!result && <p>正在匹配本机技能…</p>}
    {result?.note && <p>{result.note}</p>}
    {!!result?.skills.matched.length && <p>将添加 · {result.skills.matched.map(s => s.name).join("、")}</p>}
    {!!result?.skills.missing.length && <p>未找到唯一可用的同来源技能，将跳过 · {result.skills.missing.join("、")}</p>}
    {!!data.patrols.length && <>
      <label><input type="checkbox" checked={patrol} disabled={disabled} onChange={e => onPatrol(e.target.checked)} />导入 {data.patrols.length} 项巡视，保持关闭</label>
      <PatrolList items={data.patrols} />
    </>}
  </div>;
}

export async function importPatrols(link: HostLink, bot: StudioBot, items: SharedPatrol[]) {
  const failures: string[] = [];
  for (const { title, schedule, prompt } of items) {
    try {
      await call(link, "POST /api/duty/items", {}, { title, schedule, enabled: false, action: { kind: "bot", botId: bot.id, prompt } });
    } catch { failures.push(title); }
  }
  if (failures.length) showToast({ text: "机器人已创建，部分巡视未确认导入，请到自动化中核对。" + failures.join("、"), error: true, sticky: true });
}
