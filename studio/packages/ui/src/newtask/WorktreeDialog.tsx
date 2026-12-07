import { useEffect, useId, useState } from "react";
import type { SessionForkOptions } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { IconBranch, IconCheck, IconFolder, IconWorktree } from "../chat/icons.js";
import type { WorktreeChoice } from "./draft.js";
import "./worktree.css";

export function WorktreeDialog({ link, workspaceId, choice, onClose, onApply }: {
  link: HostLink;
  workspaceId: string;
  choice: WorktreeChoice | undefined;
  onClose(): void;
  onApply(choice: WorktreeChoice | undefined): void;
}) {
  const [options, setOptions] = useState<SessionForkOptions>();
  const [newWorktree, setNewWorktree] = useState(!!choice);
  const [sparse, setSparse] = useState(choice?.sparse ?? true);
  const [branch, setBranch] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void call(link, "GET /api/workspaces/:id/git-options", { id: workspaceId }).then(
      (result) => {
        if (!active) return;
        setOptions(result);
        const savedBranch = choice?.branch;
        setBranch(savedBranch && result.git?.branches.includes(savedBranch) ? savedBranch : result.git?.branch ?? "");
      },
      (err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { active = false; };
  }, [link, workspaceId, choice, attempt]);

  const git = options?.git;
  const head = git?.head ? `${git.head.slice(0, 7)}（分离）` : "无提交";
  const currentBranch = git?.branch ?? "";
  return (
    <Modal label="分支与工作树" className="worktree-dialog" backdropClassName="worktree-backdrop" testId="draft-worktree-dialog" onClose={onClose} portal onSubmit={(e) => {
      e.preventDefault();
      if (options) onApply(newWorktree && git?.head ? { ...(branch ? { branch } : {}), sparse } : undefined);
    }}>
      <div className="modal-title">分支与工作树</div>
      {git && (
        <div className="worktree-settings">
          <label className="worktree-row">
            <IconWorktree />
            <span>新建工作树</span>
            <input className="worktree-switch" type="checkbox" role="switch" checked={newWorktree && !!git.head} disabled={!git.head} onChange={(e) => {
              setNewWorktree(e.target.checked);
              if (!e.target.checked) setBranch(currentBranch);
            }} />
          </label>
          <label className="worktree-row">
            <IconBranch />
            <span>分支</span>
            {git.head ? (
              <select aria-label="分支" title="选择其他分支会开启新建工作树" value={branch} onChange={(e) => {
                setBranch(e.target.value);
                if (e.target.value !== currentBranch) setNewWorktree(true);
              }}>
                {!git.branch && <option value="">{head}</option>}
                {git.branches.map((name) => <option value={name} key={name}>{name}</option>)}
              </select>
            ) : (
              <span className="worktree-value" title={git.branch ?? head}>{git.branch ?? head}</span>
            )}
          </label>
          {newWorktree && git.head && (
            <label className="worktree-row">
              <IconFolder />
              <span>检出方式</span>
              <select aria-label="检出方式" value={sparse ? "sparse" : "full"} onChange={(e) => setSparse(e.target.value === "sparse")}>
                <option value="sparse">稀疏检出</option>
                <option value="full">完整检出</option>
              </select>
            </label>
          )}
        </div>
      )}
      {options && (
        <div className="worktree-hint">
          {!git?.head ? "这个项目没有可用于新建工作树的 Git 提交。" : !newWorktree ? "任务将在项目当前目录中开始。" : sparse ? "先检出项目说明和首句引用的项目文件，其他文件可按需追加。" : "从所选提交检出全部跟踪文件。"}
        </div>
      )}
      {!options && !error && <div className="worktree-hint" role="status">正在读取分支设置…</div>}
      {error && <div className="worktree-error" role="alert">{error}</div>}
      <div className="worktree-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        {error ? (
          <button type="button" className="btn-primary" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>重试</button>
        ) : (
          <button type="submit" className="btn-primary" disabled={!options}>应用</button>
        )}
      </div>
    </Modal>
  );
}

/** The local lead and its cards share the selected project's checkout. */
export function LeadWorktreeDialog({ link, workspaceId, enabled, selectedBranch, onClose, onApply }: {
  link: HostLink;
  workspaceId?: string;
  enabled: boolean;
  selectedBranch?: string;
  onClose(): void;
  onApply(enabled: boolean, branch?: string): void;
}) {
  const [next, setNext] = useState(enabled);
  const [options, setOptions] = useState<SessionForkOptions>();
  const [selection, setSelection] = useState(selectedBranch);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const group = useId();
  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    void call(link, "GET /api/workspaces/:id/git-options", { id: workspaceId }).then(
      (result) => { if (active) setOptions(result); },
      (err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { active = false; };
  }, [link, workspaceId, attempt]);

  const git = options?.git;
  const branches = git?.branches ?? [];
  const current = git?.branch ?? "";
  const branch = selection ?? current;
  const unavailable = !!selection && !!options && !branches.includes(selection);
  const ready = (!workspaceId || !!options) && !unavailable;
  const switchesBranch = !!branch && branch !== current;
  const headLabel = git?.head ? `当前提交 · ${git.head.slice(0, 7)}` : "当前目录";
  return (
    <Modal label="分支与工作树" className="worktree-dialog" backdropClassName="worktree-backdrop" testId="draft-worktree-dialog" onClose={onClose} portal onSubmit={(e) => {
      e.preventDefault();
      if (ready) onApply(next, branch && branches.includes(branch) && (next || switchesBranch) ? branch : undefined);
    }}>
      <div className="modal-title">分支与工作树</div>
      <div className="worktree-settings">
        {!!branches.length && (
          <fieldset className="worktree-branches">
            <legend>起始分支</legend>
            <div className="worktree-branch-list">
              {(branches.includes(current) ? branches : [current, ...branches]).map((name) => (
                <label className="worktree-branch-option" key={name}>
                  <input type="radio" name={group} checked={!unavailable && branch === name} onChange={() => setSelection(name)} />
                  <IconBranch />
                  <span title={name || headLabel}>{name || headLabel}</span>
                  {!unavailable && branch === name && <IconCheck />}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <label className="worktree-row">
          <IconWorktree />
          <span>使用独立工作树</span>
          <input className="worktree-switch" type="checkbox" role="switch" checked={next} onChange={(e) => setNext(e.target.checked)} data-testid="draft-lead-worktree" />
        </label>
      </div>
      {workspaceId && !options && !error && <div className="worktree-hint" role="status">正在读取分支…</div>}
      {options && !branches.length && !unavailable && <div className="worktree-hint">这个项目没有可选的本地分支。</div>}
      {unavailable && (
        <div className="worktree-error" role="alert">
          所选分支「{selection}」已不存在。
          <button type="button" className="btn-ghost" onClick={() => setSelection(undefined)}>使用当前{current ? "分支" : "目录"}</button>
        </div>
      )}
      {error && <div className="worktree-error" role="alert">{error}</div>}
      <div className="worktree-hint">
        {next ? "从所选分支创建主控与执行任务共用的工作树。原目录的未提交改动留在原处。" : switchesBranch ? `开始任务时，项目原目录将切换到「${branch}」。` : "主控和执行任务都在项目原目录中运行。"}
      </div>
      <div className="worktree-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        {error ? (
          <button type="button" className="btn-primary" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>重试</button>
        ) : (
          <button type="submit" className="btn-primary" disabled={!ready}>应用</button>
        )}
      </div>
    </Modal>
  );
}
