import { isLocalRuntime, readOnlyBotPermission, supportsReadOnlyBotRuntime, type LocalRuntime, type PermissionOption, type ProfileChoices, type TaskPlanExecutionPermission } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { ANTIGRAVITY_PERMISSIONS, claudePermissions, codexPermissions, DEEPSEEK_PERMISSIONS, DSH_PERMISSIONS, PI_PERMISSIONS } from "./choices.js";

export const PEER_PERMISSION_LEVELS = ["read-only", "write", "full"] as const;
export type PermissionLevel = typeof PEER_PERMISSION_LEVELS[number];

interface PermissionPolicy {
  options: (claudeBaseUrl?: string) => readonly PermissionOption[];
  dispatchWrite: string;
  /** session_start may ask for less access than an approved managed task. */
  peerWrite: string | null;
  full: string;
  /** Narrowest first. This is permission order, not display order. */
  order: readonly string[];
}

const policies: Record<LocalRuntime, PermissionPolicy> = {
  codex: {
    options: () => codexPermissions(null), dispatchWrite: "workspace-write", peerWrite: "workspace-write", full: "full-auto",
    order: ["read-only", "ask", "workspace-write", "auto-review", "on-request", "full-auto"],
  },
  claude: {
    options: claudePermissions, dispatchWrite: "bypassPermissions", peerWrite: "auto", full: "bypassPermissions",
    order: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"],
  },
  dsh: {
    options: () => DSH_PERMISSIONS, dispatchWrite: "workspace-write", peerWrite: "workspace-write", full: "full-access",
    order: ["read-only", "workspace-write", "full-access"],
  },
  deepseek: {
    options: () => DEEPSEEK_PERMISSIONS, dispatchWrite: "full-access", peerWrite: null, full: "full-access",
    order: ["read-only", "full-access"],
  },
  pi: {
    options: () => PI_PERMISSIONS, dispatchWrite: "full-access", peerWrite: null, full: "full-access",
    order: ["full-access"],
  },
  antigravity: {
    options: () => ANTIGRAVITY_PERMISSIONS, dispatchWrite: "full-access", peerWrite: "ask", full: "full-access",
    order: ["sandbox", "ask", "full-access"],
  },
};

export function botPermissionOptions(runtime: string, claudeBaseUrl?: string): readonly PermissionOption[] {
  return isLocalRuntime(runtime) ? policies[runtime].options(claudeBaseUrl) : [];
}

export function dispatchPermissionId(runtime: string, scope: TaskPlanExecutionPermission): string {
  if (!isLocalRuntime(runtime)) throw new HostError("bad_request", "执行任务需要本机模型渠道。");
  return scope === "read-only" ? readOnlyBotPermission(runtime) : policies[runtime].dispatchWrite;
}

export function supportsDispatchPermission(runtime: string, permissions: readonly PermissionOption[], scope: TaskPlanExecutionPermission): boolean {
  if (!isLocalRuntime(runtime) || (scope === "read-only" && !supportsReadOnlyBotRuntime(runtime))) return false;
  const id = dispatchPermissionId(runtime, scope);
  return permissions.some((option) => option.id === id && !option.unavailable);
}

export function peerPermissionLevel(value: unknown): PermissionLevel | null {
  if (value == null || value === "") return null;
  const level = PEER_PERMISSION_LEVELS.find((item) => item === value);
  if (!level) throw new HostError("bad_request", `permission must be one of: ${PEER_PERMISSION_LEVELS.join(", ")}`);
  return level;
}

function permissionLevel(runtime: LocalRuntime, permission: string): number {
  return permission === readOnlyBotPermission(runtime) ? 0 : permission === policies[runtime].full ? 2 : 1;
}

type Caller = { runtime: LocalRuntime; permission: string };

/** Same CLI uses the full ordering. Different CLIs compare read, write and full access. */
function widerPermission(runtime: LocalRuntime, permission: string, caller: Caller): boolean {
  if (runtime === caller.runtime) {
    const order = policies[runtime].order;
    const [a, b] = [order.indexOf(permission), order.indexOf(caller.permission)];
    if (a >= 0 && b >= 0) return a > b;
  }
  return permissionLevel(runtime, permission) > permissionLevel(caller.runtime, caller.permission);
}

/** Undefined means the model's default. Lead-only modes must not grant an ordinary session access. */
export function peerPermission(caller: Caller | null, runtime: LocalRuntime, level: PermissionLevel | null, choices: Pick<ProfileChoices, "permissions" | "defaultPermission"> | null): string | undefined {
  const policy = policies[runtime];
  const options = choices?.permissions.length ? choices.permissions : policy.options();
  const usable = (id: string) => options.some((p) => p.id === id && !p.unavailable);
  const checked = (id: string) => {
    if (!usable(id)) throw new HostError("bad_request", `目标模型渠道不支持权限 ${id}，请选择可用的权限或模型。`);
    return id;
  };
  if (runtime === "pi") {
    if (level && level !== "full") throw new HostError("bad_request", "Pi 暂不支持只读或工作区沙箱权限，请选择支持这些权限的模型；Pi 只能使用完全访问。");
    if (caller && permissionLevel(caller.runtime, caller.permission) < 2) throw new HostError("bad_request", `你自己的权限是 ${caller.permission}，开的 Pi 会话不能比你宽；Pi 只能使用完全访问，请选择支持只读或工作区沙箱的模型。`);
    return caller || level ? checked(policy.full) : undefined;
  }
  if (runtime === "antigravity") {
    if (level === "read-only") throw new HostError("bad_request", "Antigravity 首版暂不支持只读权限，请选择支持只读权限的模型。");
    if (caller && permissionLevel(caller.runtime, caller.permission) === 0) throw new HostError("bad_request", `你自己的权限是 ${caller.permission}，开的 Antigravity 会话不能比你宽；Antigravity 首版暂不支持只读权限，请选择支持只读的模型。`);
  }
  const forLevel = (requested: PermissionLevel) => {
    if (requested === "read-only") return supportsReadOnlyBotRuntime(runtime) ? readOnlyBotPermission(runtime) : null;
    if (requested === "full") return policy.full;
    // An alternate Claude endpoint has no approval classifier. Don't widen to bypassPermissions.
    if (runtime === "claude" && policy.peerWrite && !usable(policy.peerWrite)) return "acceptEdits";
    return policy.peerWrite;
  };
  const resolve = (requested: PermissionLevel) => {
    const id = forLevel(requested);
    if (!id) throw new HostError("bad_request", `目标模型渠道不支持 ${requested} 权限，请选择其他权限或模型。`);
    return checked(id);
  };
  if (level) {
    const permission = resolve(level);
    if (caller && widerPermission(runtime, permission, caller)) {
      const allowed = PEER_PERMISSION_LEVELS.filter((l) => {
        const id = forLevel(l);
        return id && usable(id) && !widerPermission(runtime, id, caller);
      });
      throw new HostError("bad_request", `你自己的权限是 ${caller.permission}，开的会话不能比你宽：permission ${allowed.length ? `用 ${allowed.join(" 或 ")}，或者` : ""}不填（沿用你的）`);
    }
    return permission;
  }
  if (!caller) return undefined;
  if (caller.runtime === runtime) {
    // A peer can inherit auto across two Claude channels even though only the source has the classifier.
    if (runtime === "claude" && caller.permission === policy.peerWrite && !usable(caller.permission)) return resolve("write");
    return checked(caller.permission);
  }
  const fallback = choices?.defaultPermission;
  // Without a catalog do not let the target default silently widen a read-only caller.
  if (!fallback) return permissionLevel(caller.runtime, caller.permission) === 0 ? resolve("read-only") : undefined;
  if (!widerPermission(runtime, fallback, caller)) return undefined;
  return resolve(PEER_PERMISSION_LEVELS[permissionLevel(caller.runtime, caller.permission)]!);
}
