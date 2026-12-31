import { useEffect, useRef, useState } from "react";
import type { Workspace } from "@amo-studio/protocol";
import { IconFolder, IconX } from "../chat/icons.js";
import { pickDirectory } from "../folders/FolderPicker.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import { defaultFolder } from "../lib/profiles.js";
import "../lib/create-dialog.css";
import "./create-project.css";

export async function registerProject(link: HostLink, path: string, name?: string): Promise<Workspace> {
  try {
    return await call(link, "POST /api/workspaces", {}, { path, name });
  } catch (err) {
    if (!(err instanceof HostApiError)) throw err;
    if (err.message.startsWith("workspace already registered:")) throw new Error("这个文件夹已经在项目列表中，无需重复添加。");
    if (err.message.startsWith("not a directory:")) throw new Error("文件夹不存在或已无法访问，请检查路径后重试。");
    throw err;
  }
}

export function CreateProjectDialog({ link, onClose, onCreate }: { link: HostLink; onClose(): void; onCreate(project: Workspace): void }) {
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // New key 2026-12-09: sizes saved while the dialog used the oversized first layout would keep it large.
  const size = useDialogSize("amo.createProject.size.v2", 360, 250, true);
  const nameInput = useRef<HTMLInputElement>(null);
  const folderButton = useRef<HTMLButtonElement>(null);
  const nameEdited = useRef(false);
  const canPick = !!(window.amo?.folders || window.amo?.pickDirectory);
  const busy = picking || saving;

  useEffect(() => { nameInput.current?.focus(); }, []);

  async function pick() {
    if (busy) return;
    setPicking(true);
    try {
      const dir = await pickDirectory(path || defaultFolder() || null, { allowTypedPath: true });
      if (!dir) return;
      setPath(dir);
      setError("");
      if (!nameEdited.current || !name.trim()) {
        const folderName = dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
        nameEdited.current = false;
        setName(folderName || dir);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
      folderButton.current?.focus({ preventScroll: true });
    }
  }

  async function save() {
    if (busy || !name.trim() || !path.trim()) return;
    setSaving(true);
    setError("");
    let project: Workspace;
    try {
      project = await registerProject(link, path.trim(), name.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
      return;
    }
    onCreate(project);
  }

  return (
    <Modal portal placementKey="create-project" labelledBy="create-project-title" className="create-dialog" backdropClassName="create-dialog-backdrop" style={size.style} busy={busy} onClose={onClose}
      onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div data-dialog-grip="" className="create-dialog-head">
        <h2 id="create-project-title">新建项目</h2>
        <button type="button" className="create-dialog-close" aria-label="关闭" disabled={busy} onClick={onClose}><IconX /></button>
      </div>
      <div className="create-dialog-body">
        <input ref={nameInput} className="field create-dialog-input" aria-label="项目名称" placeholder="输入项目名称" value={name} maxLength={80} readOnly={busy}
          onChange={(e) => { nameEdited.current = true; setName(e.target.value); }} />
        <div className="create-project-folder">
          <p>
            {canPick ? <>项目可用于整理你的任务列表，请先<button ref={folderButton} type="button" className="create-project-folder-link" aria-disabled={busy} onClick={() => void pick()}><IconFolder />关联电脑上的文件夹</button>，让 AMO Studio 会话参考已有资料，默认在关联文件夹内工作。</>
              : "输入电脑上的文件夹路径，AMO Studio 会话默认在关联文件夹内工作。"}
          </p>
          {canPick ? path && <p className="create-project-path" title={path}>已关联：{path}</p> : (
            <input className="field create-dialog-input" aria-label="项目路径" value={path} readOnly={busy} onChange={(e) => { setPath(e.target.value); setError(""); }} />
          )}
        </div>
      </div>
      {error && <p className="form-error create-dialog-error" role="alert">{error}</p>}
      <div className="create-dialog-actions">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="btn-primary" disabled={busy || !name.trim() || !path.trim()}>{saving ? "保存中…" : "保存"}</button>
      </div>
      <button type="button" className="create-dialog-grip" aria-label="调整新建项目弹窗大小" title="拖动或按方向键调整大小，双击或按回车恢复默认"
        disabled={busy} {...size.grip} onClick={(e) => { if (e.detail === 0) size.reset(); }} />
    </Modal>
  );
}
