import { useEffect, useId, useRef, useState } from "react";
import type { SessionForkOptions, WorktreeCheckoutMode, WorktreeProjectOverride } from "@amo-studio/protocol";
import { CheckoutModePicker, checkoutHint } from "../worktrees/CheckoutModePicker.js";
import { WorktreeSettingsPending } from "../settings/worktreeSettings.js";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { IconBranch, IconCheck, IconChevronDown, IconFolder, IconSearch, IconWorktree } from "../chat/icons.js";
import type { WorktreeChoice } from "./draft.js";
import "./worktree.css";

function CheckoutRow({ mode, select }: { mode?: WorktreeCheckoutMode; select(value?: WorktreeCheckoutMode): void }) {
  return <div className="worktree-row worktree-checkout-row">
    <IconFolder /><span>检出方式</span>
    <CheckoutModePicker label="检出方式" inherit="跟随设置" value={mode} onChange={select} />
  </div>;
}

export function WorktreeDialog({ link, workspaceId, project, globalMode, settingsPending, choice, onClose, onApply }: {
  link: HostLink;
  workspaceId: string;
  project?: WorktreeProjectOverride;
  globalMode?: WorktreeCheckoutMode;
  settingsPending: boolean;
  choice: WorktreeChoice | undefined;
  onClose(): void;
  onApply(choice: WorktreeChoice | undefined): void;
}) {
  const [options, setOptions] = useState<SessionForkOptions>();
  const [newWorktree, setNewWorktree] = useState(!!choice);
  const [mode, setMode] = useState<WorktreeCheckoutMode | undefined>(choice?.sparse === undefined ? undefined : choice.sparse ? "sparse" : "full");
  const sparse = (mode ?? project?.checkoutMode ?? globalMode) !== "full";
  const always = project?.sparsePolicy?.alwaysInclude?.length;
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
  const pending = settingsPending && newWorktree && !!git?.head;
  const head = git?.head ? `${git.head.slice(0, 7)}（分离）` : "无提交";
  const currentBranch = git?.branch ?? "";
  return (
    <Modal label="分支与工作树" className="worktree-dialog" backdropClassName="worktree-backdrop" testId="draft-worktree-dialog" onClose={onClose} portal onSubmit={(e) => {
      e.preventDefault();
      if (options && !pending) onApply(newWorktree && git?.head ? { ...(branch ? { branch } : {}), ...(mode && { sparse }) } : undefined);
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
          <div className="worktree-row">
            <IconBranch />
            <span>分支</span>
            {git.head ? (
              <BranchPicker branches={git.branch ? git.branches : ["", ...git.branches]} value={branch} headLabel={head} onPick={(name) => {
                setBranch(name);
                if (name !== currentBranch) setNewWorktree(true);
              }} />
            ) : (
              <span className="worktree-value" title={git.branch ?? head}>{git.branch ?? head}</span>
            )}
          </div>
          {newWorktree && git.head && !pending && <CheckoutRow mode={mode} select={setMode} />}
        </div>
      )}
      {pending && <WorktreeSettingsPending link={link} />}
      {options && !pending && (
        <div className="worktree-hint" aria-live="polite">
          {newWorktree && git?.head && globalMode && <strong>{checkoutHint(mode, project?.checkoutMode, globalMode)}。</strong>}
          {!git?.head ? "这个项目没有可用于新建工作树的 Git 提交。" : !newWorktree ? "任务将在项目当前目录中开始。" : sparse
            ? `先检出项目说明和首句引用的项目文件${always ? "，另含项目指定的 " + always + " 条路径" : ""}，其他文件可按需追加。`
            : "从所选提交检出全部跟踪文件。"}
        </div>
      )}
      {!options && !error && <div className="worktree-hint" role="status">正在读取分支设置…</div>}
      {error && <div className="worktree-error" role="alert">{error}</div>}
      <div className="worktree-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        {error ? (
          <button type="button" className="btn-primary" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>重试</button>
        ) : (
          <button type="submit" className="btn-primary" disabled={!options || pending}>应用</button>
        )}
      </div>
    </Modal>
  );
}

/** The local lead and its cards share the selected project's checkout. */
export function LeadWorktreeDialog({ link, workspaceId, project, globalMode, enabled, selectedBranch, selectedMode, onClose, onApply }: {
  link: HostLink;
  workspaceId?: string;
  project?: WorktreeProjectOverride;
  globalMode?: WorktreeCheckoutMode;
  selectedMode?: WorktreeCheckoutMode;
  enabled: boolean;
  selectedBranch?: string;
  onClose(): void;
  onApply(enabled: boolean | undefined, branch?: string, mode?: WorktreeCheckoutMode): void;
}) {
  const [next, setNext] = useState(enabled);
  const [mode, setMode] = useState(selectedMode);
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
  const canCheckout = !!git?.head || !!branch && branches.includes(branch);
  const headLabel = git?.head ? `当前提交 · ${git.head.slice(0, 7)}` : "当前目录";
  return (
    <Modal label="分支与工作树" className="worktree-dialog" backdropClassName="worktree-backdrop" testId="draft-worktree-dialog" onClose={onClose} portal onSubmit={(e) => {
      e.preventDefault();
      if (ready) onApply(!next ? false : canCheckout && globalMode ? true : undefined, branch && branches.includes(branch) && (next || switchesBranch) ? branch : undefined, next && canCheckout && globalMode ? mode : undefined);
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
        {next && canCheckout && globalMode && <CheckoutRow mode={mode} select={setMode} />}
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
      <div className="worktree-hint" aria-live="polite">
        {next && options && !canCheckout ? "当前分支没有可用的 Git 提交，主控和执行卡将在原目录工作。"
          : next ? "从所选分支创建主控与执行任务共用的工作树。原目录的未提交改动留在原处。" : switchesBranch ? `开始任务时，项目原目录将切换到「${branch}」。` : "主控和执行任务都在项目原目录中运行。"}
        {next && canCheckout && globalMode && <strong>{checkoutHint(mode, project?.checkoutMode, globalMode)}。</strong>}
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

function BranchPicker({ branches, value, headLabel, onPick }: {
  branches: readonly string[];
  value: string;
  headLabel: string;
  onPick(name: string): void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const keyword = query.trim().toLowerCase();
  const matches = open ? branches.filter((name) => (name || headLabel).toLowerCase().includes(keyword)) : [];
  const activeId = matches[active] === undefined ? undefined : `${id}-option-${active}`;

  useEffect(() => {
    if (activeId) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, activeId, query]);

  function close() {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  function pick(name: string) {
    onPick(name);
    close();
  }

  return <>
    <button ref={trigger} type="button" className="worktree-branch-trigger" popoverTarget={id} aria-expanded={open} aria-controls={id}
      aria-haspopup="dialog" aria-label={`分支：${value || headLabel}`} title={value || headLabel}
      onClick={() => {
        if (!panel.current?.matches(":popover-open")) {
          setQuery("");
          setActive(Math.max(0, branches.indexOf(value)));
        }
      }}>
      <span>{value || headLabel}</span><IconChevronDown />
    </button>
    <div ref={panel} id={id} popover="auto" className="worktree-branch-picker" role="dialog" aria-label="选择分支"
      onToggle={(e) => {
        const shown = e.newState === "open";
        setOpen(shown);
        if (shown) search.current?.focus({ preventScroll: true });
      }}
      onBlur={(e) => {
        if (e.relatedTarget && e.relatedTarget !== trigger.current && !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.hidePopover();
      }}>
      <div className="worktree-branch-search">
        <IconSearch />
        <input ref={search} type="text" role="combobox" autoComplete="off" spellCheck={false}
          aria-label="搜索分支" aria-expanded={open} aria-controls={`${id}-list`} aria-activedescendant={activeId} aria-autocomplete="list"
          placeholder="搜索分支…" value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) { e.stopPropagation(); return; }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (matches.length) setActive((active + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
            } else if (e.key === "Enter" || e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Escape") close();
              else if (matches[active] !== undefined) pick(matches[active]);
            }
          }} />
      </div>
      <div ref={list} id={`${id}-list`} className="worktree-branch-list" role="listbox" aria-label="分支">
        {matches.map((name, index) => (
          <button key={name} id={`${id}-option-${index}`} type="button" role="option" tabIndex={-1}
            className="worktree-branch-option" aria-selected={name === value} data-active={index === active}
            title={name || headLabel} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(name)}>
            <IconBranch /><span>{name || headLabel}</span>{name === value && <IconCheck />}
          </button>
        ))}
      </div>
      {open && !matches.length && <div className="worktree-branch-empty" role="status">没有匹配的分支</div>}
    </div>
  </>;
}
