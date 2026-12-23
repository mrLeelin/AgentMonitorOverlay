import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { MAX_HTML_PREVIEW_BYTES, MAX_TEXT_FILE_BYTES, PAGE_ASSET_TYPES, PREVIEW_IMAGE_TYPES, PREVIEW_VIDEO_TYPES, type GitEditorOpenResult, type GitEditorState, type Id, type OpenInApp, type OpenInApps, type OpenInRequest, type OpenInResult, type PageBase, type TextFile } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { WorkspaceFeature } from "../../core/feature.js";
import { checkedGitEditorPath, detectGitEditors, GIT_EDITOR_KEY, gitEditorArgs, gitEditorName, gitRepositoryRoot, startGitEditor } from "./git-editor.js";

const APPS: readonly OpenInApp[] = ["vscode", "explorer", "default"];
/** Bytes looked at to tell a binary file (a NUL among them). */
const SNIFF_BYTES = 8000;

/** How VS Code is started: its own CLI script when the install has one (what `code` runs), else Code.exe itself. */
interface VsCode {
  exe: string;
  cli: string | null;
}

/** A program start, recorded instead of run in test mode. */
export interface OpenInLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Opens files outside Studio (stage 12): in VS Code at a line, in Explorer with the file selected, or in its default
 * program; and reads one for a quick look. Programs start detached through execFile/spawn, never a shell.
 */
export class OpenInFeature extends WorkspaceFeature {
  /** Test runs (AMO_STUDIO_TEST=1) only record launches. */
  readonly launches: OpenInLaunch[] = [];
  private vscode: Promise<VsCode | null> | null = null;
  /** 页面旁边的文件: key → the folder it serves, and the way back (lowercased: Windows paths). */
  private readonly pageRoots = new Map<string, string>();
  private readonly pageKeyOf = new Map<string, string>();

  private get dryRun(): boolean {
    return process.env.AMO_STUDIO_TEST === "1";
  }

  async apps(): Promise<OpenInApps> {
    return { vscode: (await this.findVsCode()) !== null };
  }

  async gitEditor(): Promise<GitEditorState> {
    const configuredPath = this.store.getKv(GIT_EDITOR_KEY)?.value || null;
    const detected = await detectGitEditors();
    // Preserve a missing configured path in the form, so the person can repair it after uninstalling/moving it.
    const selected = configuredPath ? { name: gitEditorName(configuredPath), path: configuredPath } : detected[0] ?? null;
    return { configuredPath, detected, selected };
  }

  async setGitEditor(path: unknown): Promise<GitEditorState> {
    const checked = checkedGitEditorPath(path);
    this.store.setKv(GIT_EDITOR_KEY, checked ?? "");
    return this.gitEditor();
  }

  async openGit(workspaceId: Id): Promise<GitEditorOpenResult> {
    const workspace = this.requireWorkspace(workspaceId);
    const editor = (await this.gitEditor()).selected;
    if (!editor) throw new HostError("bad_request", "没有检测到 Git 编辑器，请先到设置 → Git 编辑器选择程序");
    checkedGitEditorPath(editor.path);
    const path = await gitRepositoryRoot(workspace.path);
    const args = gitEditorArgs(editor.path, path);
    if (this.dryRun) this.launches.push({ command: editor.path, args });
    else await startGitEditor(editor.path, args, path);
    return { path, editor: editor.name, dryRun: this.dryRun };
  }

  async open(input: Partial<OpenInRequest>): Promise<OpenInResult> {
    const app = input.app;
    if (!app || !APPS.includes(app)) throw new HostError("bad_request", `app must be one of ${APPS.join(", ")}`);
    const path = this.resolve(input.path, input.workspaceId);
    if (!existsSync(path)) throw new HostError("not_found", `${path} does not exist`);
    const isDir = (await stat(path)).isDirectory();
    let launch: OpenInLaunch;
    if (app === "vscode") {
      const code = await this.findVsCode();
      if (!code) throw new HostError("not_found", "VS Code was not found on this machine");
      const line = positive(input.line);
      const column = positive(input.column);
      const target = isDir ? [path] : line ? ["--goto", `${path}:${line}${column ? `:${column}` : ""}`] : [path];
      launch = code.cli ? { command: code.exe, args: [code.cli, ...target], env: { ELECTRON_RUN_AS_NODE: "1" } } : { command: code.exe, args: target };
    } else if (app === "explorer") {
      // Explorer reads `/select,"path"` itself; a Windows path cannot contain a quote, so the verbatim form is safe.
      launch = { command: "explorer.exe", args: isDir ? [`"${path}"`] : [`/select,"${path}"`] };
    } else {
      launch = { command: "explorer.exe", args: [`"${path}"`] };
    }
    this.launch(launch, app !== "vscode");
    return { app, path, dryRun: this.dryRun };
  }

  async readText(pathIn: unknown, workspaceId: unknown, htmlPreview = false): Promise<TextFile> {
    const path = this.resolve(pathIn, workspaceId);
    const info = await stat(path).catch(() => null);
    if (!info) throw new HostError("not_found", `${path} does not exist`);
    if (info.isDirectory()) throw new HostError("bad_request", `${path} is a folder`);
    if (!info.isFile()) throw new HostError("bad_request", `${path} is not a regular file`);
    const base = { path, size: info.size, modifiedAt: info.mtime.toISOString() };
    const max = htmlPreview && /^\.html?$/i.test(extname(path)) ? MAX_HTML_PREVIEW_BYTES : MAX_TEXT_FILE_BYTES;
    if (info.size > max) return { ...base, tooLarge: true };
    const file = await open(path, "r").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new HostError("not_found", `${path} does not exist`);
      if (err.code === "EISDIR") throw new HostError("bad_request", `${path} is a folder`);
      throw err;
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      // Read one byte beyond the limit to catch a file that grows after stat.
      for await (const chunk of file.createReadStream({ start: 0, end: max, autoClose: false })) {
        chunks.push(chunk);
        size += chunk.length;
      }
      if (size > max) return { ...base, size: Math.max(size, (await file.stat()).size), tooLarge: true };
      const text = decode(Buffer.concat(chunks, size));
      return text === null ? { ...base, size, binary: true } : { ...base, size, text };
    } finally {
      await file.close();
    }
  }

  /** Local preview files served as bytes. */
  previewMedia(pathIn: unknown, workspaceId: unknown): { path: string; mime: string; size: number } {
    const path = this.resolve(pathIn, workspaceId);
    const ext = extname(path).toLowerCase();
    const mime = PREVIEW_IMAGE_TYPES[ext] ?? PREVIEW_VIDEO_TYPES[ext] ?? ([".blend", ".fbx", ".obj", ".xlsx", ".xls", ".xlsm", ".csv", ".tsv"].includes(ext) ? "application/octet-stream" : undefined);
    if (!mime) throw new HostError("bad_request", "unsupported preview format");
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new HostError("not_found", `${path} is not a file`);
    return { path, mime, size: info.size };
  }

  /**
   * 页面旁边的文件 (2026-11-06; the user: DSH's pages keep their CSS beside them): the viewer shows an HTML file in a
   * sandboxed frame whose relative addresses would resolve against the viewer's own, so its stylesheets, scripts,
   * pictures and fonts did not load. The page gets `<base>` at `/api/fs/page/<key>/<dir>`; the key stands for the project
   * the page is in (`../assets/x.css` works), else its own folder. Random, per root, per Host run; only the token holder
   * gets one (this route), the files behind it are served without a token (servePage).
   */
  pageBase(pathIn: unknown, workspaceId: unknown): PageBase {
    const page = this.resolve(pathIn, workspaceId);
    const real = realOrNull(page);
    if (!real) throw new HostError("not_found", `${page} does not exist`);
    const project = this.store
      .listWorkspaces()
      .map((w) => realOrNull(w.path))
      .filter((p): p is string => !!p && inside(real, p))
      .sort((a, b) => b.length - a.length)[0];
    const root = project ?? dirname(real);
    let key = this.pageKeyOf.get(root.toLowerCase());
    if (!key) {
      key = randomBytes(16).toString("hex");
      this.pageKeyOf.set(root.toLowerCase(), key);
      this.pageRoots.set(key, root);
    }
    const dir = relative(root, dirname(real)).split(sep).filter(Boolean);
    return { key, dir: dir.length ? `${dir.join("/")}/` : "" };
  }

  /** GET /api/fs/page/<key>/<rel>: a file under the key's root, of a type in PAGE_ASSET_TYPES (links and junctions resolved first). */
  servePage(key: string, rel: string): { path: string; mime: string } {
    const root = this.pageRoots.get(key);
    if (!root) throw new HostError("not_found", "not found");
    // Already decoded by the router; a part that climbs out or names a drive is refused before the resolved check.
    const parts = rel.split("/").filter((p) => p && p !== ".");
    if (!parts.length || parts.some((p) => p === ".." || /[\\:]/.test(p))) throw new HostError("not_found", "not found");
    const mime = PAGE_ASSET_TYPES[extname(parts[parts.length - 1] ?? "").toLowerCase()];
    if (!mime) throw new HostError("not_found", "only a page's stylesheets, scripts, pictures and fonts are served here");
    const real = realOrNull(join(root, ...parts));
    if (!real || !inside(real, root) || !statSync(real).isFile()) throw new HostError("not_found", "not found");
    return { path: real, mime };
  }

  /** An absolute path, or one relative to the project. */
  resolve(pathIn: unknown, workspaceId: unknown): string {
    if (typeof pathIn !== "string" || !pathIn.trim()) throw new HostError("bad_request", "path is required");
    let p = pathIn.trim();
    if (/^file:\/\//i.test(p)) p = decodeURIComponent(p.replace(/^file:\/\/\/?/i, ""));
    if (isAbsolute(p)) return normalize(p);
    if (typeof workspaceId !== "string" || !workspaceId) throw new HostError("bad_request", "a relative path needs workspaceId");
    return normalize(join(this.requireWorkspace(workspaceId as Id).path, p));
  }

  private launch(l: OpenInLaunch, verbatim: boolean): void {
    if (this.dryRun) {
      this.launches.push(l);
      return;
    }
    const child = spawn(l.command, l.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      windowsVerbatimArguments: verbatim,
      env: { ...process.env, ...l.env },
    });
    child.on("error", () => undefined); // a missing program was checked before; nothing to tell the caller afterwards
    child.unref();
  }

  private findVsCode(): Promise<VsCode | null> {
    this.vscode ??= locateVsCode();
    return this.vscode;
  }
}

const positive = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** A path with its links and junctions resolved, or null when it does not exist. */
const realOrNull = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};

/** Is `p` the folder `root` or under it (both resolved; Windows paths compare without case)? */
const inside = (p: string, root: string): boolean => {
  const r = relative(root.toLowerCase(), p.toLowerCase());
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/** UTF-8 (BOM dropped) or UTF-16 with a BOM; null for binary data. */
export function decode(data: Buffer): string | null {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString("utf16le");
  if (data[0] === 0xfe && data[1] === 0xff) {
    const swapped = Buffer.from(data.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (data.subarray(0, SNIFF_BYTES).includes(0)) return null;
  const text = data.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Windows: App Paths (user, then machine), the usual install folders, then `code` on PATH. */
async function locateVsCode(): Promise<VsCode | null> {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  for (const hive of ["HKCU", "HKLM"]) {
    const value = await regDefault(`${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe`);
    if (value) candidates.push(value);
  }
  const env = process.env;
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
  for (const pf of [env.ProgramFiles, env["ProgramFiles(x86)"]]) if (pf) candidates.push(join(pf, "Microsoft VS Code", "Code.exe"));
  for (const dir of (env.PATH ?? "").split(";")) if (dir && existsSync(join(dir, "code.cmd"))) candidates.push(join(dir, "..", "Code.exe"));
  const exe = candidates.map((c) => normalize(c.replace(/^"|"$/g, ""))).find((c) => existsSync(c));
  return exe ? { exe, cli: cliScript(exe) } : null;
}

/** The CLI script `bin/code.cmd` runs (`<install>\<commit>\resources\app\out\cli.js` in current installs). */
export function cliScript(exe: string): string | null {
  const root = dirname(exe);
  try {
    const cmd = readFileSync(join(root, "bin", "code.cmd"), "utf8");
    const m = /%~dp0\.\.\\([^"\r\n]*cli\.js)/i.exec(cmd);
    if (m) {
      const cli = join(root, m[1]!);
      if (existsSync(cli)) return cli;
    }
  } catch {
    // no bin/code.cmd: fall through
  }
  const flat = join(root, "resources", "app", "out", "cli.js");
  return existsSync(flat) ? flat : null;
}

function regDefault(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("reg", ["query", key, "/ve"], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(stdout);
      resolve(m ? m[1]!.trim().replace(/%([^%]+)%/g, (_, n: string) => process.env[n] ?? `%${n}%`) : null);
    });
  });
}
