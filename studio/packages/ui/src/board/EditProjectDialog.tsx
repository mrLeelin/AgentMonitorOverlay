import { useEffect, useRef, useState } from "react";
import type { Id, StudioBot, Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { ProjectMcp } from "../mcp/ProjectMcp.js";
import { Modal } from "../lib/Modal.js";
import { ProjectEditSharedTrees } from "../worktrees/ProjectSharedTrees.js";

/**
 * 编辑项目 (2026-10-14): the name a project has in Studio (two folders with the same name can be told apart; the folder
 * itself is not renamed) and a note on it, which agents read through project_context.
 * 可接卡的 Bot (Bot 持卡 step 5, 2026-12-11): which Bots may hold this project's cards; none ticked means every Bot may.
 * Saved with 保存, like the name, since it goes in the same PATCH.
 */
export function EditProjectDialog({ link, workspace, onClose, onManageWorktrees }: { link: HostLink; workspace: Workspace; onClose(): void; onManageWorktrees?: () => void }) {
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description ?? "");
  const [bots, setBots] = useState<StudioBot[] | null>(null);
  const [allowed, setAllowed] = useState<ReadonlySet<Id>>(() => new Set(workspace.allowedBotIds ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.select(), []);
  useEffect(() => {
    let current = true;
    call(link, "GET /api/bots").then((value) => { if (current) setBots(value); }, () => { if (current) setBots([]); });
    return () => { current = false; };
  }, [link]);
  // A Bot deleted since the list was saved is dropped on 保存: Host refuses ids that are not live Bots.
  const goneBots = bots ? [...allowed].filter((id) => !bots.some((bot) => bot.id === id)).length : 0;

  async function save() {
    if (!name.trim()) return setError("名字不能为空");
    setBusy(true);
    setError("");
    try {
      // Until the Bots are read the list is left as it is (not sent), so a slow read cannot clear it.
      const allowedBotIds = bots ? bots.filter((bot) => allowed.has(bot.id)).map((bot) => bot.id) : undefined;
      await call(link, "PATCH /api/workspaces/:id", { id: workspace.id }, { name: name.trim(), description: description.trim(), allowedBotIds });
      onClose();
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      portal
      backdropClassName="confirm-backdrop"
      className="confirm-modal edit-project"
      labelledBy="edit-project-title"
      testId="edit-project"
      busy={busy}
      onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <span className="modal-title" id="edit-project-title">
        编辑项目
      </span>
      <label className="stack-field">
        在 AMO 里显示的名字
        <input ref={first} className="field" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} data-testid="edit-project-name" />
      </label>
      <label className="stack-field">
        说明（给自己和 agent 看，可以留空）
        <textarea
          className="field"
          rows={4}
          value={description}
          maxLength={2000}
          placeholder="例如：Unity 主工程；策划表在 Docs/，美术资源走 BatchTextureImporter。"
          onChange={(e) => setDescription(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void save();
            }
          }}
          data-testid="edit-project-description"
        />
      </label>
      <div className="stack-field" data-testid="edit-project-bots">
        <span>可接卡的 Bot</span>
        <span className="settings-hint">都不勾表示所有 Bot 都能接这个项目的卡。名单只管以后新接的卡，Bot 已经在持的卡不会收回。</span>
        <div className="edit-project-bots">
          {!bots && <span className="settings-hint">正在读取…</span>}
          {bots?.length === 0 && <span className="settings-hint">还没有 Bot。</span>}
          {bots?.map((bot) => (
            <label key={bot.id} className="edit-project-bot">
              <input
                type="checkbox"
                checked={allowed.has(bot.id)}
                onChange={(e) => setAllowed((prev) => { const next = new Set(prev); if (e.target.checked) next.add(bot.id); else next.delete(bot.id); return next; })}
              />
              <span className="edit-project-bot-name">{bot.name}</span>
              <span className="settings-hint">{bot.model || "默认模型"}{bot.enabled ? "" : " · 已停用"}</span>
            </label>
          ))}
        </div>
        {goneBots > 0 && <span className="settings-hint">名单里有 {goneBots} 个已删除的 Bot，保存时去掉。</span>}
      </div>
      <ProjectMcp link={link} workspace={workspace} />
      <div className="edit-project-folder">
        <span className="settings-hint">文件夹</span>
        <code>{workspace.path}</code>
        <span className="settings-hint">只改 AMO 里的名字，文件夹本身不会改名。</span>
      </div>
      <ProjectEditSharedTrees
        link={link}
        workspaceId={workspace.id}
        onManage={onManageWorktrees ? () => { onClose(); onManageWorktrees(); } : undefined}
      />
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" onClick={onClose} disabled={busy}>
          取消
        </button>
        <button type="submit" className="btn-primary small" disabled={busy || !name.trim()} data-testid="edit-project-save">
          保存
        </button>
      </div>
    </Modal>
  );
}
