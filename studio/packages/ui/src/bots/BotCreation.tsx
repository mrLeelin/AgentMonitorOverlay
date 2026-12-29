import { useRef, useState } from "react";
import type { BotDraftContent, BotGroup, BotInput, ModelProfile, StudioBot, Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { BotAvatarPicker, BotLocalFields, BotModelField, readBotMarkdown, type BotMarkdownField } from "./BotProfileFields.js";
import { randomBotMascot } from "./BotAvatar.js";
import { BotTemplatesDialog } from "./BotTemplatesDialog.js";
import { newBotDraft, rememberCreatedBot } from "./roster.js";
import { importPatrols, sharedDraft, SharePreview, useSharedSkills } from "./BotShare.js";
import { maxLinkLength, parseShareLink, readBotSharePackage, SHARE_PREFIX, type BotSharePackage } from "./sharePackage.js";

export type BotCreationEntry = "blank" | "group" | "templates" | "import";

export function BotCreation({ entry, link, bots, profiles, workspaces, onBot, onGroup, onClose, seed, training, train }: {
  train?(input:BotInput):Promise<StudioBot>;
  seed?: Pick<BotInput,"purpose"|"workspaceId"|"preferences">; training?:string;
  entry: BotCreationEntry; link: HostLink; bots: readonly StudioBot[]; profiles: readonly ModelProfile[]; workspaces: readonly Workspace[];
  onBot(bot: StudioBot): void; onGroup?(group: BotGroup): void; onClose(): void;
}) {
  const [page, setPage] = useState(entry);
  const [draft, setDraft] = useState<BotInput>(() => ({ ...newBotDraft(profiles), avatar: randomBotMascot(), ...seed }));
  const [source, setSource] = useState("");
  const [share, setShare] = useState("");
  const [files, setFiles] = useState<{ file: File; field: BotMarkdownField }[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pkg, setPackage] = useState<BotSharePackage>();
  const [patrol, setPatrol] = useState(false);
  const matched = useSharedSkills(link, pkg, draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const change = <K extends keyof BotInput>(field: K, value: BotInput[K]) => setDraft((current) => ({ ...current, [field]: value }));

  function open(next: BotCreationEntry) {
    setError("");
    setPage(next);
  }

  function useContent(content: BotDraftContent, from: string) {
    setDraft((current) => ({ ...current, ...content }));
    setSource(from);
    open("blank");
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  async function preview(data: BotSharePackage) {
    setDraft(await sharedDraft(link, data, profiles, bots));
    setPackage(data);
    setSource("AMO 分享包");
    open("blank");
  }

  const canCreate = !!matched && !busy && !!draft.name.trim() && !!draft.purpose.trim() && !!draft.profileId;
  const create = () => {
    if (canCreate) void run(async () => {
      const bot = train ? await train(draft) : await call(link, "POST /api/bots", {}, pkg ? { ...draft, skills: matched.skills.matched } : draft);
      rememberCreatedBot(link, bot);
      if (pkg && patrol) await importPatrols(link, bot, pkg.patrols);
      onBot(bot);
    });
  };
  const closeButton = <button className="btn-ghost" type="button" disabled={busy} onClick={onClose}>取消</button>;
  const problem = error && <p className="form-error" role="alert">{error}</p>;

  if (page === "group") return <BotGroupDialog link={link} bots={bots} onSaved={(group) => { onGroup?.(group); onClose(); }} onClose={onClose} />;
  if (page === "templates") return <BotTemplatesDialog onUse={(template) => useContent({ name: template.name, purpose: template.purpose, memory: "" }, template.title)} onBlank={() => open("blank")} onImport={() => open("import")} onClose={onClose} />;
  if (page === "import") {
    const conflict = files.length === 2 && files[0]!.field === files[1]!.field;
    function chooseFiles(input: HTMLInputElement) {
      const selection = Array.from(input.files ?? []);
      input.value = "";
      if (!selection.length) return;
      setFiles([]);
      setError("");
      setShare("");
      if (selection.some(file => /\.json$/i.test(file.name))) {
        if (selection.length !== 1) return setError("一次只能预览一个分享包，请单独选择 JSON 文件。");
        void run(async () => preview(await readBotSharePackage(selection[0]!)));
        return;
      }
      if (selection.length > 2 || selection.some(file => !/\.(md|txt)$/i.test(file.name))) {
        return setError("请选择一个分享包，或最多两份 Markdown、TXT 文件。");
      }
      setFiles(selection.map(file => ({ file, field: /^memory\.|记忆/i.test(file.name) ? "memory" : "purpose" })));
    }
    return <Modal portal label="导入机器人" className="bot-dialog bot-link-dialog" backdropClassName="bot-backdrop" busy={busy} onClose={onClose} onSubmit={event => {
      event.preventDefault();
      if (conflict) return;
      void run(async () => {
        if (files.length) {
          const imported: Partial<Record<BotMarkdownField, string>> = {};
          for (const { file, field } of files) {
            const value = await readBotMarkdown(field, file);
            if (!value.trim()) throw new Error(file.name + " 没有可导入的文字。");
            imported[field] = value;
          }
          return useContent({ name: draft.name, purpose: imported.purpose ?? draft.purpose, memory: imported.memory ?? draft.memory }, "本机文件");
        }
        const url = share.trim();
        if (url.startsWith(SHARE_PREFIX)) return preview(parseShareLink(url));
        if (!/^https:\/\//i.test(url) || url.length > 2048) throw new Error("请粘贴 Orca 分享链接或 AMO 离线链接。");
        useContent(await call(link, "POST /api/bots/import-link", {}, { url }), "Orca 分享");
      });
    }}>
      <BotDialogHeader title="导入机器人" busy={busy} onClose={onClose} />
      <p className="settings-hint">粘贴链接或选择本机文件。下一步可编辑资料，确认创建后才会保存。</p>
      <label className="bot-form-field">分享链接
        <input className="field" autoFocus type="text" inputMode="url" maxLength={maxLinkLength} placeholder="AMO 离线链接或 Orca 分享链接" value={share} disabled={busy}
          onChange={event => { setShare(event.target.value); setFiles([]); setError(""); }} />
      </label>
      <input ref={fileInput} hidden aria-label="本机文件" type="file" multiple accept=".json,.md,.txt" disabled={busy} onChange={event => chooseFiles(event.currentTarget)} />
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => fileInput.current?.click()}>
        {files.length ? `已选 ${files.length} 份文件 · 重新选择` : "选择本机文件"}
      </button>
      <small className="settings-hint">支持 AMO 分享包（JSON），也可同时选择职责（SOUL.md）和记忆（MEMORY.md）或 TXT 文件。</small>
      {files.map(({ file, field }, index) => <label className="bot-form-field" key={index}>{file.name}
        <select className="field" value={field} disabled={busy} onChange={event => {
          const next = event.target.value === "memory" ? "memory" : "purpose";
          setFiles(files.map((entry, i) => i === index ? { ...entry, field: next } : entry));
          setError("");
        }}><option value="purpose">职责</option><option value="memory">长期记忆</option></select>
      </label>)}
      {conflict && <p className="form-error" role="alert">请把两份文件分别指定为职责和长期记忆。</p>}
      {problem}
      <footer className="bot-dialog-actions">{closeButton}<button className="btn-primary" type="submit" disabled={busy || conflict || (!files.length && !share.trim())}>{busy ? "读取中…" : "继续"}</button></footer>
    </Modal>;
  }

  return <Modal portal label="新建机器人" className="bot-dialog bot-create-dialog" backdropClassName={training ? "bot-backdrop ex-extra" : "bot-backdrop"} busy={busy} onClose={onClose}
    onSubmit={(event) => { event.preventDefault(); create(); }}
    onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        create();
      }
    }}
  >
    <BotDialogHeader title="新建机器人" busy={busy} onClose={onClose} />
    {training && <p className="bot-source">创建后学习本项目经验「{training}」。不会复制原会话、权限或交付成绩。</p>}
    <div className="bot-create-identity">
      <BotAvatarPicker draft={draft} busy={busy} change={change} run={run} />
      <label className="bot-form-field">名称<input className="field" autoFocus required maxLength={40} placeholder="给机器人起个名字" value={draft.name} disabled={busy} onChange={(event) => change("name", event.target.value)} /></label>
    </div>
    {source && <p className="bot-source" role="status">来源 · {source}</p>}
    <label className="bot-form-field">职责<textarea className="field" rows={4} required maxLength={8000} placeholder="它负责什么，怎样给出结果" value={draft.purpose} disabled={busy} onChange={(event) => change("purpose", event.target.value)} /></label>
    {source && (pkg || draft.memory || source === "Orca 分享" || source === "本机文件") && <label className="bot-form-field">记忆
      <textarea className="field" rows={3} maxLength={32_000} value={draft.memory} disabled={busy} onChange={(event) => change("memory", event.target.value)} />
    </label>}
    <BotLocalFields only="project" workspaces={workspaces} draft={draft} change={change} disabled={busy || !!training} />
    <BotModelField link={link} profiles={profiles} draft={draft} change={change} disabled={busy} />
    <p className="settings-hint">默认项目决定主聊天的工作目录。聊天和接单使用机器人的执行权限。带队时只管理与验收。</p>
    {pkg && <SharePreview data={pkg} result={matched} patrol={patrol} onPatrol={setPatrol} disabled={busy} />}
    {problem}
    <footer className="bot-dialog-actions">
      {!pkg && !training && <button type="button" className="btn-ghost left" disabled={busy} onClick={() => open("templates")}>模板</button>}
      {closeButton}
      <button type="submit" className="btn-primary" disabled={!canCreate}>{busy ? "创建中…" : "创建"}</button>
    </footer>
  </Modal>;
}
