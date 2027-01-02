import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Session, Task, TaskResult, Workspace } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { recordedWorktrees, worktreePathKey } from "../checkout/registry.js";

/** Explicit local links and inline file references in the submitted record. Never fetch a URL or discover files from prose. */
export function deliveryLinks(result:TaskResult) {
  const refs=new Map<string,{path:string;image:boolean}>();
  const fields=[result.summary,result.verification,result.deliveryBody,...(result.acceptanceChecks??[]).map(c=>c.detail)];
  for (const field of fields) {
    if (!field) continue;
    for (const match of field.matchAll(/\[[^\]\r\n]*\]\(([^)\r\n]+)\)|\x60([^\x60\r\n]+)\x60/gu)) {
      const value=(match[1]??match[2]!).replace(/^<|>$/g,"").split(/[?#]/)[0]!;
      let raw=value;
      try { raw=decodeURIComponent(value); } catch { /* A malformed URL can still be a literal local filename. */ }
      const path=raw.replace(/^file:\/\/\/(?=[a-z]:)/iu,"").replace(/^\/(?=[a-z]:[\\/])/iu,"");
      if (!/\.(png|jpe?g|webp|gif|md|markdown|html?)$/i.test(path)) continue;
      refs.set(path,{path,image:/\.(png|jpe?g|webp|gif)$/i.test(path)});
      if (refs.size>24) return [...refs.values()];
    }
  }
  return [...refs.values()];
}

export function insideOutcomeRoot(root: string, full: string) {
  const path = relative(root, full);
  return path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path) && !path.includes(":") ? path : undefined;
}

export function privateOutcomePath(path: string) {
  return path.split(/[\\/]/u).some(part => part.startsWith(".") || /^(?:credentials?|secrets?|id_(?:rsa|ed25519)|appsettings\.local)(?:\.|$)/iu.test(part) ||
    /\.(?:pem|key|pfx|p12|jks|keystore)$/iu.test(part));
}

export function foreignOutcomePath(root: string, path: string, otherRoots: readonly string[]) {
  const key = worktreePathKey(root);
  return otherRoots.some(other => {
    const otherKey = worktreePathKey(other);
    return key === otherKey || !!insideOutcomeRoot(root, other) && (otherKey === worktreePathKey(path) || !!insideOutcomeRoot(other, path));
  });
}

export function outcomeFileScope(host: FeatureHost<"taskPlans">, project: Workspace) {
  const projectPath = worktreePathKey(resolve(project.path));
  const allDirect = recordedWorktrees(host.store);
  const allManaged = host.taskPlans.worktrees.managedCheckouts();
  const direct = allDirect.filter(({ record }) => (record.kind === "task" || record.kind === "fork") && !record.releasedAt && record.workspaceId === project.id &&
    worktreePathKey(resolve(record.projectPath)) === projectPath &&
    (worktreePathKey(record.checkout) === worktreePathKey(record.cwd) || !!insideOutcomeRoot(record.checkout, record.cwd)));
  const managed = allManaged.filter(entry => entry.workspaceId === project.id && entry.ready && !entry.busy);
  const otherRoots = host.store.listWorkspaces().filter(w => w.id !== project.id).flatMap(w => {
    try { return [w.path, realpathSync(w.path)]; } catch { return [w.path]; }
  });
  const checkoutRoots = [...allDirect.map(({ record }) => record.cwd), ...allManaged.map(entry => entry.cwd)];
  const members = new Map<string, Set<string>>();

  const exclusions = new Map<string, string[]>();
  function excludedRoots(root: string) {
    const key = worktreePathKey(root);
    // Only equal or nested roots can exclude a file. Scope lives for one request.
    let roots = exclusions.get(key);
    if (!roots) {
      roots = [...otherRoots, ...checkoutRoots.filter(path => worktreePathKey(path) !== key)]
        .filter(other => worktreePathKey(other) === key || insideOutcomeRoot(root, other));
      exclusions.set(key, roots);
    }
    return roots;
  }

  function worktree(task: Task, session: Session) {
    if (session.taskId !== task.id || session.workspaceId !== project.id || task.workspaceId !== project.id ||
        session.runtime === "remote" || !session.cwd || !isAbsolute(session.cwd)) return;
    const cwd = worktreePathKey(session.cwd);
    if (cwd === projectPath) return;
    const ownDirect = direct.some(({ record }) => record.taskId === task.id && worktreePathKey(record.cwd) === cwd);
    const ownManaged = managed.some(entry => {
      if (worktreePathKey(entry.cwd) !== cwd) return false;
      if (!members.has(entry.key)) members.set(entry.key, new Set(host.taskPlans.worktrees.checkoutMembers(entry.key).map(t => t.id)));
      return members.get(entry.key)!.has(task.id);
    });
    if (!ownDirect && !ownManaged) return;
    try {
      // A registered checkout is an authority boundary. A replacement junction must never redefine its root.
      if (worktreePathKey(realpathSync(session.cwd)) !== cwd ||
          otherRoots.some(root => worktreePathKey(resolve(root)) === cwd || !!insideOutcomeRoot(root, session.cwd!))) return;
      return session.cwd;
    } catch { return undefined; }
  }

  function source(task: Task, session: Session, raw: string) {
    if (!raw || raw.length > 2000 || /[\x00-\x1f\x7f]/u.test(raw) || /^[\\/]{2}/u.test(raw) ||
        /^(?![a-z]:[\\/])[a-z][a-z\d+.-]*:/iu.test(raw)) return;
    const checkout = worktree(task, session);
    const root = session.cwd && worktreePathKey(resolve(session.cwd)) !== projectPath ? checkout : project.path;
    if (!root && !isAbsolute(raw)) return;
    const full = resolve(root ?? project.path, raw);
    for (const base of checkout ? [checkout, project.path] : [project.path]) {
      const path = insideOutcomeRoot(base, full);
      if (path && !privateOutcomePath(path) && !foreignOutcomePath(base, full, excludedRoots(base))) return { root: base, path };
    }
  }
  return { source, otherRoots, excludedRoots };
}

export function realOutcomeFile(root: string, path: string, otherRoots: readonly string[]) {
  const base = realpathSync(root);
  if (worktreePathKey(base) !== worktreePathKey(resolve(root))) return;
  const expected = resolve(base, path);
  const full = realpathSync(expected);
  if (!insideOutcomeRoot(base, full) || worktreePathKey(full) !== worktreePathKey(expected) ||
      privateOutcomePath(path) || foreignOutcomePath(base, full, otherRoots)) return;
  return full;
}
