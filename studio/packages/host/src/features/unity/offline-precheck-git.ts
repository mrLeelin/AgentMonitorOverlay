import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitConfig, gitEnv } from "../repository/review-repository.js";

const exec = promisify(execFile);
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export type PrecheckTarget = {
  root: string;
  directory: string;
  commit: string;
  base?: string;
  editor?: string;
  buildTarget?: string;
  cacheRoot: string;
  checkout?: string;
};

export class PrecheckLimit extends Error {}

export function gitDirectory(directory: string) {
  if (!directory || directory === ".") return "";
  const normalized = directory.replaceAll("\\", "/");
  if (normalized.split("/").some(p => !p || p === "." || p === ".." || /[:*?[\]\r\n\0]/.test(p)))
    throw new PrecheckLimit("无法定位冻结工程目录。");
  return normalized + "/";
}

/** Worktrees share objects. No read here should consult the staged, working or checked-out version of a file. */
export class FrozenInputs {
  readonly prefix: string;
  private readonly expires = Date.now() + 15_000;
  constructor(readonly target: PrecheckTarget) {
    this.prefix = gitDirectory(target.directory);
    if (!objectId.test(target.commit)) throw new PrecheckLimit("缺少有效的冻结提交。");
  }

  private async git(args: string[], maxBuffer: number, stdin?: string) {
    const timeout = Math.min(this.expires - Date.now(), 8000);
    if (timeout <= 0 || args.join(" ").length > 24000) throw new PrecheckLimit("冻结检查已达到本轮的读取上限。");
    const running = exec("git", [...gitConfig, "--no-replace-objects", ...args], {
      cwd: this.target.root, encoding: "buffer", windowsHide: true, timeout, maxBuffer, env: gitEnv({ GIT_NO_LAZY_FETCH: "1" }),
    });
    if (stdin) {
      running.child.stdin?.on("error", () => {}); // A missing commit or an aborted Git read can close its pipe early.
      running.child.stdin?.end(stdin);
    }
    try { return (await running).stdout; }
    catch (error) {
      if (args[0] === "grep" && (error as { code?: number }).code === 1) return Buffer.alloc(0);
      throw new PrecheckLimit("冻结文件缺失、过大或 Git 读取超时，需由 Unity 复核。");
    }
  }

  private async names(args: string[]) {
    const raw = await this.git(args, 256 * 1024);
    if (!isUtf8(raw)) throw new PrecheckLimit("冻结文件名编码无法确认。");
    return raw.toString().split("\0").filter(Boolean);
  }

  async changed(base = this.target.base) {
    if (!base || !objectId.test(base) || base === this.target.commit) throw new PrecheckLimit("未取得与候选不同的有效比较基线。");
    return this.names(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z",
      base, this.target.commit, "--", ...["Assets", "Packages", "ProjectSettings"].map(s => this.prefix + s)]);
  }

  async projectFiles() {
    return this.names(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", this.target.commit, "--",
      this.prefix + "Assets", this.prefix + "Packages"]);
  }

  async guidMatches(guids: string[], assemblyOnly = false, includePackages = false) {
    if (!guids.length) return [];
    if (guids.length > 128 || guids.some(g => !/^[a-f0-9]{32}$/.test(g))) throw new PrecheckLimit("本次 GUID 检查范围过大。");
    const scope = assemblyOnly ? ["Assets/**/*.asmdef.meta", "Packages/**/*.asmdef.meta"] :
      includePackages ? ["Assets/**/*.meta", "Packages/**/*.meta"] : ["Assets/**/*.meta"];
    const names = await this.names(["grep", "--no-textconv", "-i", "-l", "-z", "--threads=1", "-E",
      "-e", "^(\uFEFF)?guid:[[:blank:]]*(" + guids.join("|") + ")[[:space:]]*$", this.target.commit,
      "--", ...scope.map(s => ":(glob)" + this.prefix + s)]);
    return names.map(name => name.slice(this.target.commit.length + 1));
  }

  async entries(paths: string[]) {
    const files = new Map<string, string>();
    if (!paths.length) return files;
    const rows = await this.names(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", this.target.commit, "--", ...paths]);
    for (const row of rows) {
      const tab = row.indexOf("\t"), [mode, type, oid] = row.slice(0, tab).split(" ");
      if (type === "tree") files.set(row.slice(tab + 1), "tree");
      if (type === "blob" && /^100(?:644|755)$/.test(mode!) && oid && objectId.test(oid)) files.set(row.slice(tab + 1), oid);
    }
    return files;
  }

  async blobs(entries: Map<string, string>, max = 4 * 1024 * 1024) {
    const results = new Map<string, string>();
    if (!entries.size) return results;
    // Pass only validated object IDs; cat-file --batch accepts expressions and newline-delimited input.
    if ([...entries.values()].some(id => !objectId.test(id))) throw new PrecheckLimit("无法读取冻结文件对象。");
    const data = await this.git(["cat-file", "--batch"], max, [...entries.values()].join("\n") + "\n");
    let offset = 0;
    for (const [path, id] of entries) {
      const start = data.indexOf(10, offset) + 1;
      const [oid, type, bytes] = data.toString("ascii", offset, start - 1).split(" ");
      const end = start + Number(bytes);
      if (!start || oid !== id || type !== "blob" || !Number.isSafeInteger(end) || end < start || data[end] !== 10 || !isUtf8(data.subarray(start, end)))
        throw new PrecheckLimit("无法核实冻结文件内容或编码。");
      results.set(path, data.toString("utf8", start, end).replace(/^\uFEFF/, ""));
      offset = end + 1;
    }
    return results;
  }
}
