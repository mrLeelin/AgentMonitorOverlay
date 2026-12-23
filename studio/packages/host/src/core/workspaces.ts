import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Id, Workspace } from "@amo-studio/protocol";
import { HostError } from "./shared.js";
import type { WorkspaceHost } from "./feature.js";
import type { Store } from "../store/store.js";

export function registerWorkspace(host: Pick<WorkspaceHost, "store" | "publish">, input: { path: string; name?: string }): Workspace {
  if (!input.path?.trim()) throw new HostError("bad_request", "path is required");
  const path = resolve(input.path.trim());
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new HostError("bad_request", `not a directory: ${path}`);
  const known = host.store.findWorkspaceByPath(path);
  if (known?.archivedAt) throw new HostError("conflict", `这个文件夹是已归档的项目「${known.name}」，到 设置 → 数据管理 里恢复它`);
  if (known) throw new HostError("conflict", `workspace already registered: ${path}`);
  const ws = host.store.addWorkspace({ path, name: input.name?.trim() || basename(path) || path });
  host.publish({ type: "workspace.upserted", workspace: ws });
  return ws;
}

export function requireWorkspace(store: Store, id: Id): Workspace {
  const ws = store.getWorkspace(id);
  if (!ws) throw new HostError("not_found", `workspace ${id} not found`);
  return ws;
}

/** A project new work can go to: not archived. */
export function requireLiveWorkspace(store: Store, id: Id): Workspace {
  const ws = requireWorkspace(store, id);
  if (ws.archivedAt) throw new HostError("read_only", `project ${ws.name} is archived`);
  return ws;
}
