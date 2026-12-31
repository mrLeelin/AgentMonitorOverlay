import { useRef, useState } from "react";
import { FolderGit2, Plus, SlidersHorizontal, Trash2, X } from "lucide-react";
import type { SparseCheckoutPolicy } from "@amo-studio/protocol";
import { Modal } from "../lib/Modal.js";

export function sparseSummary(policy: SparseCheckoutPolicy) {
  return [
    policy.alwaysInclude && "必带 " + policy.alwaysInclude.length + " 条路径",
    policy.preventWholeDirectory && "限制 " + policy.preventWholeDirectory.length + " 个目录",
    policy.groups && Object.keys(policy.groups).length + " 个文件组",
    policy.maxFiles && "最多 " + policy.maxFiles.toLocaleString() + " 个文件",
    policy.maxMiB && "最多 " + policy.maxMiB.toLocaleString() + " MiB",
  ].filter(Boolean).join(" · ");
}

const lines = (text: string) => text.split(/\r?\n/).map(path => path.trim()).filter(Boolean);

export function SparsePolicyDialog({ policy, projectName, disabled, onClose, onSave }: {
  policy?: SparseCheckoutPolicy;
  projectName?: string;
  disabled: boolean;
  onClose(): void;
  onSave(policy?: SparseCheckoutPolicy): Promise<string | undefined>;
}) {
  const nextGroupId = useRef(0);
  const [always, setAlways] = useState(policy?.alwaysInclude?.join("\n") ?? "");
  const [protectedDirs, setProtectedDirs] = useState(policy?.preventWholeDirectory?.join("\n") ?? "");
  const [groups, setGroups] = useState(() => Object.entries(policy?.groups ?? {}).map(([name, paths]) => ({ id: ++nextGroupId.current, name, files: paths.join("\n") })));
  const [maxFiles, setMaxFiles] = useState(policy?.maxFiles?.toString() ?? "");
  const [maxMiB, setMaxMiB] = useState(policy?.maxMiB?.toString() ?? "");
  const [error, setError] = useState("");

  async function submit() {
    const next: SparseCheckoutPolicy = {};
    if (always.trim()) next.alwaysInclude = lines(always);
    if (protectedDirs.trim()) next.preventWholeDirectory = lines(protectedDirs);
    if (maxFiles) next.maxFiles = Number(maxFiles);
    if (maxMiB) next.maxMiB = Number(maxMiB);
    if (groups.length) {
      const entries = groups.map(({ name, files }) => [name.trim(), lines(files)] as const);
      if (entries.some(([name, paths]) => !name || !paths.length)) return setError("每个文件组都需要名称和至少一条路径。");
      if (new Set(entries.map(([name]) => name)).size !== entries.length) return setError("文件组名称不能重复。");
      next.groups = Object.fromEntries(entries);
    }
    const problem = await onSave(Object.keys(next).length ? next : undefined);
    if (problem) setError(problem);
    else onClose();
  }

  function editGroup(index: number, patch: { name?: string; files?: string }) {
    setGroups(current => current.map((group, i) => i === index ? { ...group, ...patch } : group));
  }

  return <Modal label="按需检出规则" className="sparse-policy-dialog" backdropClassName="confirm-backdrop sparse-policy-layer"
    busy={disabled} portal closeOnBackdrop={false} onClose={onClose} onSubmit={e => { e.preventDefault(); e.stopPropagation(); void submit(); }}>
    <div data-dialog-grip="" className="sparse-policy-header">
      <div className="sparse-policy-header-lead">
        <span className="sparse-head-badge" aria-hidden="true"><SlidersHorizontal size={16} /></span>
        <div className="sparse-header-titles">
          <span className="modal-title">按需检出规则</span>
          <small>配置始终检出路径、受保护目录、常用文件组与容量上限</small>
        </div>
        {projectName && <span className="sparse-policy-project" title={projectName}><FolderGit2 size={12} aria-hidden="true" />{projectName}</span>}
      </div>
      <button type="button" className="bot-icon-button" aria-label="关闭" disabled={disabled} onClick={onClose}><X size={16} /></button>
    </div>
    <div className="sparse-policy-body" onChange={() => setError("")}>
      <div className="sparse-policy-help">从项目根目录填写相对路径。每行一条，每栏最多 100 条，不能用通配符。</div>
      <div className="sparse-policy-columns">
        <label>始终检出
          <textarea className="field" rows={3} spellCheck={false} disabled={disabled} value={always} placeholder={"BUILDING.md\nconfig/base.json"} onChange={e => setAlways(e.target.value)} />
        </label>
        <label>禁止整目录检出
          <textarea className="field" rows={3} spellCheck={false} disabled={disabled} value={protectedDirs} placeholder={"datasets\nvendor"} onChange={e => setProtectedDirs(e.target.value)} />
        </label>
      </div>
      <div className="sparse-policy-section">
        <div className="sparse-policy-title">
          <strong>文件组</strong>
          <button type="button" className="btn-ghost small worktree-action-btn" disabled={disabled || groups.length >= 32}
            onClick={() => setGroups([...groups, { id: ++nextGroupId.current, name: "", files: "" }])}><Plus size={14} aria-hidden="true" />添加文件组</button>
        </div>
        <div className="sparse-policy-help">把常用路径放在一起，执行任务时可按组追加。每个项目最多 32 组。</div>
        {groups.map(({ id, name, files }, i) => (
          <div className="sparse-policy-group-card" key={id}>
            <div className="sparse-policy-group-head">
              <span>文件组 {i + 1}</span>
              <button type="button" className="btn-ghost small" disabled={disabled} aria-label={"移除文件组 " + (i + 1)} title="移除文件组" onClick={() => setGroups(groups.filter((_, index) => index !== i))}><Trash2 size={14} /></button>
            </div>
            <div className="sparse-policy-group">
              <input type="text" className="field" aria-label={"文件组名称 " + (i + 1)} placeholder="例如，支付服务单测" maxLength={64} required
                disabled={disabled} autoFocus={i === groups.length - 1 && !name} value={name} onChange={e => editGroup(i, { name: e.target.value })} />
              <textarea className="field" aria-label={"文件组路径 " + (i + 1)} rows={3} placeholder={"services/pay/src\nservices/pay/tests\nlibs/money"}
                spellCheck={false} required disabled={disabled} value={files} onChange={e => editGroup(i, { files: e.target.value })} />
            </div>
          </div>
        ))}
      </div>
      <div className="sparse-policy-section">
        <strong>整棵工作树的检出上限</strong>
        <div className="sparse-policy-help">累计统计已选文件。体积按 Git 内容估算，不含额外下载和构建缓存。</div>
        <div className="sparse-policy-columns">
          <label>文件数
            <input className="field" type="number" min={1} max={10_000_000} placeholder="不设置" value={maxFiles} disabled={disabled} onChange={e => setMaxFiles(e.target.value)} />
          </label>
          <label>体积（MiB）
            <input className="field" type="number" min={1} max={10_485_760} placeholder="不设置" value={maxMiB} disabled={disabled} onChange={e => setMaxMiB(e.target.value)} />
          </label>
        </div>
      </div>
    </div>
    {error && <div role="alert" className="form-error">{error}</div>}
    <div className="sparse-policy-actions">
      <button type="button" className="btn-ghost" disabled={disabled} onClick={onClose}>取消</button>
      <button type="submit" className="btn-primary" disabled={disabled}>保存规则</button>
    </div>
  </Modal>;
}
