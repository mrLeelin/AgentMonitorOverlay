import { useState } from "react";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDialogHeader } from "./BotDialogHeader.js";

export function BotGroupDialog({ link, bots, group, sheet = false, initialName, initialMemberIds, onSaved, onClose }: {
  link: HostLink; bots: readonly StudioBot[]; group?: BotGroup; sheet?: boolean; initialName?: string; initialMemberIds?: readonly string[];
  onSaved(group: BotGroup): void; onClose(): void;
}) {
  // Compare against the values at open so a change in another window isn't written back by an unrelated edit.
  const [initial] = useState(group);
  const [name, setName] = useState(group?.name ?? initialName ?? "");
  const [members, setMembers] = useState<string[]>(() => {
    if (group) return group.memberIds;
    if (!initialMemberIds?.length) return [];
    const enabledIds = new Set(bots.filter((bot) => bot.enabled).map((bot) => bot.id));
    return [...new Set(initialMemberIds.filter((id) => enabledIds.has(id)))].slice(0, 30);
  });
  const initialOwner = initial?.ownerId && initial.memberIds.includes(initial.ownerId) ? initial.ownerId : initial?.memberIds[0];
  const [ownerId, setOwnerId] = useState<string | undefined>(initialOwner ?? members[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const visible = bots.filter((bot) => bot.enabled || group?.memberIds.includes(bot.id));
  const minimum = group && group.memberIds.length < 2 ? 1 : 2;
  const title = group ? "管理团队成员" : "新建团队";
  const renamed = name.trim() !== initial?.name;
  const changedMembers = !initial || initial.memberIds.length !== members.length || initial.memberIds.some((id, index) => members[index] !== id);
  const changedOwner = ownerId !== initialOwner;
  const canSave = !busy && name.trim() && (renamed || changedMembers || changedOwner) && (!changedMembers || members.length >= minimum);

  function toggleMember(botId: string, checked: boolean) {
    if (checked) {
      const next = members.filter((id) => id !== botId);
      setMembers(next);
      if (ownerId === botId) setOwnerId(next[0]);
    } else {
      const next = [...members, botId];
      setMembers(next);
      if (!ownerId) setOwnerId(botId);
    }
  }

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setError("");
    try {
      const saved = group
        ? await call(link, "PATCH /api/bot-groups/:id", { id: group.id }, {
          ...(renamed ? { name: name.trim() } : {}),
          ...(changedMembers ? { memberIds: members } : {}),
          ...(changedOwner && ownerId ? { ownerId } : {}),
        })
        : await call(link, "POST /api/bot-groups", {}, { name, memberIds: members, startWithPlan:true, ...(ownerId ? { ownerId } : {}) });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  return <Modal portal placementKey="bot-group" label={title} className={sheet ? "bot-dialog group-sheet" : "bot-dialog"} backdropClassName={sheet ? "bot-backdrop group-sheet-layer" : "bot-backdrop"} movable={!sheet} busy={busy} onClose={onClose} onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <BotDialogHeader title={title} busy={busy} onClose={onClose} />
    <label className="bot-form-field">团队名称<input className="field" autoFocus required maxLength={40} placeholder="为团队命名" value={name} disabled={busy} onChange={(event) => { setError(""); setName(event.target.value); }} /></label>
    <fieldset className="bot-member-list">
      <legend>成员</legend>
      {visible.map((bot) => {
        const checked = members.includes(bot.id);
        const isOwner = checked && ownerId === bot.id;
        return <div key={bot.id} className="bot-member" data-checked={checked || undefined}>
          <label className="bot-member-pick">
            <input type="checkbox" aria-label={bot.name} checked={checked} disabled={busy || (!checked && members.length >= 30)} onChange={() => toggleMember(bot.id, checked)} />
            <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={30} />
            <span><strong>{bot.name}</strong><small>{bot.enabled ? bot.purpose : "已停用"}</small></span>
          </label>
          {checked && (
            <button
              type="button"
              className="bot-owner-btn"
              data-owner={isOwner || undefined}
              disabled={busy || isOwner}
              aria-pressed={isOwner}
              title={isOwner ? "当前群主，可将其他成员设为群主" : `将「${bot.name}」设为群主`}
              onClick={() => setOwnerId(bot.id)}
            >
              {isOwner ? "群主" : "设为群主"}
            </button>
          )}
        </div>;
      })}
      {!visible.length && <p className="settings-hint">先创建并启用团队成员。</p>}
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-dialog-actions">
      <span className="settings-hint">已选 {members.length} 个 · 至少 {minimum} 个 Bot</span>
      <button className="btn-ghost" type="button" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn-primary" type="submit" disabled={!canSave}>{busy ? "保存中…" : group ? "保存团队" : "创建团队"}</button>
    </footer>
  </Modal>;
}
