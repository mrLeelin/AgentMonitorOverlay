import { useState } from "react";
import type { StudioBot } from "@amo-studio/protocol";
import { Modal } from "../lib/Modal.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import { BOT_FOLDER_COLORS, type BotFolder } from "./botFolders.js";

export type BotFolderDialogState =
  | { mode: "create"; initialBotId?: string }
  | { mode: "edit"; folder: BotFolder };

export function BotFolderDialog({ state, bots, folders, onSave, onClose }: {
  state: BotFolderDialogState;
  bots: readonly StudioBot[];
  folders: readonly BotFolder[];
  onSave(data: { name: string; color: string; botIds: string[] }): void;
  onClose(): void;
}) {
  const editing = state.mode === "edit" ? state.folder : undefined;
  const [name, setName] = useState(editing?.name ?? "");
  const [color, setColor] = useState<string>(editing?.color ?? BOT_FOLDER_COLORS[folders.length % BOT_FOLDER_COLORS.length]!.hex);
  const [selected, setSelected] = useState<Set<string>>(() => {
    if (state.mode === "edit") return new Set(state.folder.botIds);
    return state.initialBotId ? new Set([state.initialBotId]) : new Set();
  });

  const title = editing ? "编辑文件夹" : "新建文件夹";

  function toggleBot(botId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    onSave({ name: trimmed, color, botIds: [...selected] });
    onClose();
  }

  return (
    <Modal portal label={title} className="bot-dialog bot-folder-dialog" backdropClassName="bot-backdrop" onClose={onClose} onSubmit={submit}>
      <BotDialogHeader title={title} onClose={onClose} />
      <p className="bot-folder-hint">文件夹仅用于侧栏收纳和卫星轨道归类，与多人「群组」相互独立。</p>
      <label className="bot-form-field">
        文件夹名称
        <input className="field" autoFocus required maxLength={24} placeholder="例如：界面交互、核心研发"
          value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="bot-form-field">
        <span>文件夹色标</span>
        <div className="bot-folder-swatches" role="radiogroup" aria-label="文件夹色标">
          {BOT_FOLDER_COLORS.map((swatch) => (
            <button key={swatch.id} type="button" role="radio" aria-checked={color === swatch.hex}
              aria-label={swatch.label} title={swatch.label}
              className="bot-folder-swatch" data-selected={color === swatch.hex || undefined}
              style={{ "--swatch-color": swatch.hex } as React.CSSProperties}
              onClick={() => setColor(swatch.hex)} />
          ))}
        </div>
      </div>
      <div className="bot-form-field">
        <span>包含机器人（已选 {selected.size}）</span>
        <div className="bot-folder-picker" role="group" aria-label="选择放入文件夹的机器人">
          {bots.map((bot) => {
            const checked = selected.has(bot.id);
            const other = folders.find((f) => f.id !== editing?.id && f.botIds.includes(bot.id));
            return (
              <label key={bot.id} className="bot-folder-pick-row" data-checked={checked || undefined}>
                <input type="checkbox" checked={checked} onChange={() => toggleBot(bot.id)} />
                <BotAvatar botId={null} name={bot.name} avatar={bot.avatar} size={22} />
                <span className="bot-folder-pick-name">{bot.name}</span>
                {other && <small className="bot-folder-pick-other">当前在「{other.name}」</small>}
              </label>
            );
          })}
          {!bots.length && <p className="bot-folder-empty">还没有机器人，创建后可随时右键机器人移入。</p>}
        </div>
      </div>
      <footer className="bot-dialog-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        <button type="submit" className="btn-primary" disabled={!name.trim()}>{editing ? "保存" : "创建"}</button>
      </footer>
    </Modal>
  );
}
