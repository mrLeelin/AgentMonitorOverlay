import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isCommon, projectWorkspaces, type DshStatus, type FolderAccessStatus, type Id, type ModelProfile, type Workspace } from "@amo-studio/protocol";
import { dshDesktopIn } from "@amo-studio/locate";
import { DSH_ACCOUNT_OPTIONS_KEY, DSH_AUTH_KEY, DSH_CHECK_KEY, DSH_DESKTOP_PATH_KEY, DSH_KEY_CREDENTIAL, DSH_OPTIONS_KEY, DSH_PATH_KEY, DSH_SOURCE_KEY, describeDsh, dshStatus, readDshSource } from "../../runtime/dsh/install.js";
import { checkDeepSeekKey } from "../../runtime/deepseek/api.js";
import { DEEPSEEK_MAX_OUTPUT_MAX, DEEPSEEK_MAX_OUTPUT_MIN, setDeepSeekMaxOutput } from "../../runtime/deepseek/settings.js";
import type { DshRuntime } from "../../runtime/dsh/dsh-runtime.js";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";

/**
 * 设置 → 模型 → DeepSeek Harness (stage 17): what DeepSeek · DSH sessions run on — the desktop app when it is installed
 * (2026-10-26), or a source clone (where it is, what version and commit it has, whether it is built) — and 「检查」.
 */
export class DshFeature extends Feature {
  status(): DshStatus {
    return dshStatus(this.store, process.env, this.keySaved());
  }

  /** Whether the built-in DeepSeek's key is saved. */
  private keySaved(): boolean {
    const id = (this.profiles.find((p) => p.id === "dsh-deepseek") ?? this.profiles.find((p) => p.runtime === "dsh" && !p.custom))?.credentialId ?? DSH_KEY_CREDENTIAL;
    try {
      return !!this.options.credentials?.read(id);
    } catch {
      return false;
    }
  }

  /**
   * 设置's changes: `source` ("auto": the desktop app when installed; "clone"), `desktopPath` (the desktop app's folder
   * when it is installed somewhere else, null: look for it), `path` (the clone's folder) and/or `auth` (how the
   * built-in DeepSeek signs in: "account" in the desktop app, or "key"), and/or `maxOutputTokens` (API 直连 一轮回复最多输出
   * 多少 token, null: the default; 2026-11-30 the person: 撞到上限要能自己调).
   */
  update(body: { source?: unknown; path?: unknown; desktopPath?: unknown; auth?: unknown; maxOutputTokens?: unknown }): DshStatus {
    // API 直连的「单次回复上限」独立于 DSH 那几项：单独改它时只存这一个值（2026-11-30）。
    if (body.maxOutputTokens !== undefined) {
      this.setMaxOutputTokens(body.maxOutputTokens);
      if (body.source === undefined && body.path === undefined && body.desktopPath === undefined && body.auth === undefined) return this.status();
    }
    if (body.auth !== undefined) {
      if (body.auth !== "account" && body.auth !== "key") throw new HostError("bad_request", 'auth must be "account" or "key"');
      this.store.setKv(DSH_AUTH_KEY, body.auth);
      // The account and the key offer different models: the next 「检查」 or session tells them again. Sessions already
      // running keep their process until it ends (a new message after that starts it the new way).
      this.forgetOptions();
      this.profilesChanged();
      if (body.source === undefined && body.path === undefined && body.desktopPath === undefined) return this.status();
    }
    if (body.desktopPath !== undefined) {
      this.setDesktopPath(body.desktopPath);
      if (body.source === undefined && body.path === undefined) return this.status();
    }
    if (body.source !== undefined) {
      if (body.source !== "auto" && body.source !== "clone" && body.source !== "api") throw new HostError("bad_request", 'source must be "auto", "clone" or "api"');
      this.store.setKv(DSH_SOURCE_KEY, body.source);
      if (body.path === undefined) {
        this.forgetOptions();
        this.profilesChanged();
        return this.status();
      }
    }
    return this.setPath(body.path);
  }

  /** The desktop app's folder (2026-11-02, the user: people install it elsewhere); null or "" goes back to looking for it. */
  private setDesktopPath(value: unknown): void {
    if (value === null || value === "") {
      this.store.setKv(DSH_DESKTOP_PATH_KEY, "");
    } else {
      if (typeof value !== "string" || value.length > 1000) throw new HostError("bad_request", "desktopPath must be a folder path or null");
      const path = resolve(value.trim());
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new HostError("bad_request", `找不到文件夹 ${path}`);
      if (!dshDesktopIn(path)) throw new HostError("bad_request", `${path} 里没有 DeepSeek Harness 桌面版（要有 DeepSeek Harness.exe 和 resources\\app.asar）`);
      this.store.setKv(DSH_DESKTOP_PATH_KEY, path);
    }
    // Another install may offer other models: the next 「检查」 or session tells them again.
    this.forgetOptions();
    this.profilesChanged();
  }

  /** Sets the clone's folder (null clears it). The DSH profile shows in the pickers once the clone is built. */
  setPath(value: unknown): DshStatus {
    if (value === null || value === "") {
      this.store.setKv(DSH_PATH_KEY, "");
    } else {
      if (typeof value !== "string" || value.length > 1000) throw new HostError("bad_request", "path must be a folder path or null");
      const path = resolve(value.trim());
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new HostError("bad_request", `找不到文件夹 ${path}`);
      if (!describeDsh(path)) throw new HostError("bad_request", `${path} 不是 DSH 源码克隆（里面没有 apps/cli）`);
      this.store.setKv(DSH_PATH_KEY, path);
    }
    // Models of another clone may differ: the next 「检查」 or session tells them again.
    this.forgetOptions();
    this.profilesChanged();
    return this.status();
  }

  /** API 直连的「单次回复上限」：整数 token 数，或 null 改回默认值。 */
  private setMaxOutputTokens(value: unknown): void {
    if (value === null || value === "") {
      setDeepSeekMaxOutput(this.store, null);
      return;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < DEEPSEEK_MAX_OUTPUT_MIN || value > DEEPSEEK_MAX_OUTPUT_MAX) throw new HostError("bad_request", `单次回复上限要在 ${DEEPSEEK_MAX_OUTPUT_MIN} 到 ${DEEPSEEK_MAX_OUTPUT_MAX} 之间`);
    setDeepSeekMaxOutput(this.store, value);
  }

  async check(): Promise<DshStatus> {
    if (readDshSource(this.store) === "api") {
      const key = this.options.credentials?.read(DSH_KEY_CREDENTIAL);
      if (!key) throw new HostError("bad_request", "请先保存 DeepSeek API Key");
      try {
        await checkDeepSeekKey(key);
        this.store.setKv(DSH_CHECK_KEY, JSON.stringify({ kind: "api", ok: true, at: new Date().toISOString(), version: null, commit: null, message: "API Key 可用 · 已连接官方模型列表（未调用模型）" }));
      } catch (error) {
        this.store.setKv(DSH_CHECK_KEY, JSON.stringify({ kind: "api", ok: false, at: new Date().toISOString(), version: null, commit: null, message: error instanceof Error ? error.message : "连接失败" }));
      }
      this.profilesChanged();
      return this.status();
    }
    const runtime = this.options.dsh;
    if (!runtime) throw new HostError("read_only", "这个 Host 没有 DSH 运行时");
    await runtime.check();
    this.profilesChanged();
    return this.status();
  }

  /** 「修复文件夹权限」 on a DSH session's notice (2026-10-23): the fix runs on; the notice shows how it went. */
  async fixFolderAccess(sessionId: Id): Promise<{ ok: true }> {
    const runtime = this.options.dsh;
    const session = this.store.getSession(sessionId);
    if (!session) throw new HostError("not_found", `session ${sessionId} not found`);
    if (!runtime || session.runtime !== "dsh") throw new HostError("bad_request", "只有 DSH 会话有这个修复");
    try {
      await runtime.fixFolderAccess(sessionId);
    } catch (err) {
      throw new HostError("bad_request", err instanceof Error ? err.message : String(err));
    }
    return { ok: true };
  }

  /** 设置 → 项目与目录: each project's folder as DSH's write sandbox finds it. */
  async folders(): Promise<{ available: boolean; folders: FolderAccessStatus[] }> {
    const runtime = this.options.dsh;
    if (!runtime?.foldersAvailable) return { available: false, folders: [] };
    // The common space too: tasks without a project run their sessions there.
    const all = this.store.listWorkspaces();
    const list = [...all.filter((w) => isCommon(w)), ...projectWorkspaces(all)];
    const folders = await Promise.all(list.map(async (w) => ({ workspaceId: w.id, name: isCommon(w) ? "公共目录" : w.name, path: w.path, ...(await runtime.folderStatus(w.path)) })));
    // Archived projects whose folder still has the setup (2026-10-30): listed after the rest, to be put back.
    const archived = all.filter((w) => w.archivedAt && !isCommon(w) && !list.some((x) => x.path.toLowerCase() === w.path.toLowerCase()));
    const left = await Promise.all(archived.map(async (w): Promise<FolderAccessStatus> => ({ workspaceId: w.id, name: w.name, path: w.path, archived: true, ...(await runtime.folderStatus(w.path)) })));
    return { available: true, folders: [...folders, ...left.filter((f) => f.state === "ready" || f.labelled || f.state === "running")] };
  }

  /** One project's folder (the hint under 工程内写 asks before a DSH session starts there). */
  async folder(workspaceId: Id): Promise<FolderAccessStatus> {
    const { runtime, w } = this.folderTarget(workspaceId, true);
    return { workspaceId: w.id, name: isCommon(w) ? "公共目录" : w.name, path: w.path, ...(w.archivedAt ? { archived: true } : {}), ...(await runtime.folderStatus(w.path)) };
  }

  /** Sets one project's folder up; GET follows it. */
  async setupFolder(workspaceId: Id): Promise<FolderAccessStatus> {
    const { runtime, w } = this.folderTarget(workspaceId);
    runtime.setupFolder(w.path);
    return this.folder(workspaceId);
  }

  /** 恢复原来的权限: undoes the setup on a project's folder; GET follows it. */
  async revertFolder(workspaceId: Id): Promise<FolderAccessStatus> {
    // An archived project's folder too (2026-10-30).
    const { runtime, w } = this.folderTarget(workspaceId, true);
    runtime.revertFolder(w.path);
    return this.folder(workspaceId);
  }

  /** Scans a set-up folder for new .exe files; GET follows it. */
  async scanFolder(workspaceId: Id): Promise<FolderAccessStatus> {
    const { runtime, w } = this.folderTarget(workspaceId);
    try {
      runtime.scanFolder(w.path);
    } catch (err) {
      throw new HostError("bad_request", err instanceof Error ? err.message : String(err));
    }
    return this.folder(workspaceId);
  }

  private folderTarget(workspaceId: Id, archivedToo = false): { runtime: DshRuntime; w: Workspace } {
    const runtime = this.options.dsh;
    const w = this.store.getWorkspace(workspaceId);
    if (!w || (w.archivedAt && !archivedToo)) throw new HostError("not_found", `project ${workspaceId} not found`);
    if (!runtime?.foldersAvailable) throw new HostError("not_found", "这台机器上 Studio 不处理文件夹权限（只在 Windows 上）");
    return { runtime, w };
  }

  /** Models DSH offered, with a key and on the account: the next 「检查」 or session tells them again. */
  private forgetOptions(): void {
    this.store.setKv(DSH_OPTIONS_KEY, "null");
    this.store.setKv(DSH_ACCOUNT_OPTIONS_KEY, "null");
  }

  private profilesChanged(): void {
    this.options.channels?.refresh();
    this.publish({ type: "profiles.updated", profiles: this.host.allProfiles() });
  }
}
