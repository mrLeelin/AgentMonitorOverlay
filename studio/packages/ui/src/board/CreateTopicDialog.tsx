import { useEffect, useRef, useState } from "react";
import { projectWorkspaces, type Topic, type Workspace } from "@amo-studio/protocol";
import { IconX } from "../chat/icons.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";
import { CreateProjectDialog } from "./CreateProjectDialog.js";
import "../lib/create-dialog.css";
import "./create-topic.css";

/**
 * 新建专题 (2026-12-09, 用户选了五版里的 C): the fields of 编辑专题 — name, note, 常用项目 — in the shell of 新建项目, in place
 * of the name-only form in the left column. 「+ 添加项目」 opens 新建项目 over it and picks the project it registers.
 */
export function CreateTopicDialog({ link, workspaces, onClose, onCreate }: { link: HostLink; workspaces: readonly Workspace[]; onClose(): void; onCreate(topic: Topic): void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [picked, setPicked] = useState<readonly string[]>([]);
  // Registered from here before the workspace list catches up: shown at once.
  const [registered, setRegistered] = useState<readonly Workspace[]>([]);
  const [addingProject, setAddingProject] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const size = useDialogSize("amo.createTopic.size", 400, 300, true);
  const nameInput = useRef<HTMLInputElement>(null);
  const known = new Set(workspaces.map((w) => w.id));
  const projects = projectWorkspaces([...workspaces, ...registered.filter((w) => !known.has(w.id))]);

  useEffect(() => { nameInput.current?.focus(); }, []);

  async function save() {
    if (saving || !title.trim()) return;
    setSaving(true);
    setError("");
    let topic: Topic;
    try {
      topic = await call(link, "POST /api/topics", {}, { title: title.trim(), workspaceIds: [...picked] });
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
      setSaving(false);
      return;
    }
    // POST takes no note (2026-12-09: kept the Host as it is, so the running Studio needs no Host restart); a second step writes it.
    const note = description.trim();
    if (note) {
      try {
        topic = await call(link, "PATCH /api/topics/:id", { id: topic.id }, { description: note });
      } catch {
        showToast({ text: "专题已创建，说明没保存上，可以在「编辑专题」里补上。", error: true });
      }
    }
    onCreate(topic);
  }

  return (
    <>
      <Modal portal placementKey="create-topic" labelledBy="create-topic-title" className="create-dialog" backdropClassName="create-dialog-backdrop" style={size.style} busy={saving} testId="create-topic" onClose={onClose}
        onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div data-dialog-grip="" className="create-dialog-head">
          <h2 id="create-topic-title">新建专题</h2>
          <button type="button" className="create-dialog-close" aria-label="关闭" disabled={saving} onClick={onClose}><IconX /></button>
        </div>
        <div className="create-dialog-body">
          <label className="create-topic-label" htmlFor="create-topic-name">名称</label>
          <input ref={nameInput} id="create-topic-name" className="field create-dialog-input" aria-label="专题名称" placeholder="输入专题名称" value={title} maxLength={100} readOnly={saving}
            onChange={(e) => setTitle(e.target.value)} />
          <label className="create-topic-label" htmlFor="create-topic-note">说明<span>（给自己和 agent 看，可以留空）</span></label>
          <textarea id="create-topic-note" className="field create-topic-note" aria-label="专题说明" rows={3} value={description} maxLength={2000} readOnly={saving}
            placeholder="例如：第三章的数值调整；目标是让中期掉落更平滑，改动先在测试服验证。"
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void save();
              }
            }} />
          <span className="create-topic-label" id="create-topic-projects">常用项目<span>（新建任务选了这个专题时排在最前）</span></span>
          <div className="pick-row create-topic-projects" role="group" aria-labelledby="create-topic-projects">
            {projects.map((w) => (
              <button key={w.id} type="button" className="chip small" aria-pressed={picked.includes(w.id)} title={w.path} disabled={saving}
                onClick={() => setPicked((cur) => (cur.includes(w.id) ? cur.filter((x) => x !== w.id) : [...cur, w.id]))}>
                {w.name}
              </button>
            ))}
            <button type="button" className="chip small add" disabled={saving} onClick={() => setAddingProject(true)}>+ 添加项目</button>
          </div>
        </div>
        {error && <p className="form-error create-dialog-error" role="alert">{error}</p>}
        <div className="create-dialog-actions">
          <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={saving || !title.trim()}>{saving ? "创建中…" : "创建"}</button>
        </div>
        <button type="button" className="create-dialog-grip" aria-label="调整新建专题弹窗大小" title="拖动或按方向键调整大小，双击或按回车恢复默认"
          disabled={saving} {...size.grip} onClick={(e) => { if (e.detail === 0) size.reset(); }} />
      </Modal>
      {addingProject && <CreateProjectDialog link={link} onClose={() => setAddingProject(false)} onCreate={(project) => {
        setAddingProject(false);
        setRegistered((cur) => [...cur, project]);
        setPicked((cur) => [...cur, project.id]);
        nameInput.current?.focus({ preventScroll: true });
      }} />}
    </>
  );
}
