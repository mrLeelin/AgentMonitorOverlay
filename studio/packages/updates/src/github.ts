import { createHash } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { githubReleases, GITHUB_REPO, githubRelease, githubTag, type GithubAsset } from "./github-releases.js";
import { checkManifest, compareVersions, UpdateError, type Channels, type ManifestSummary } from "./manifest.js";
import { fileSha256, type Installer } from "./installer.js";
import { packageSource, unpackedRoot, unpackZip } from "./package-install.js";
import { discard } from "./remove.js";
import { names, type ToolId, type UpdateProgress } from "./updates.js";

export type Report = (progress: UpdateProgress) => void;

/** A release cannot change the identity, version or future update source of an installation. */
export function checkProgram(dir: string, tool: ToolId, version: string, repository: string) {
  const pkg = JSON.parse(readFileSync(join(dir, "resources", "app", "package.json"), "utf8"));
  if (pkg.version !== version || pkg.amoBuild?.mode !== "standalone" || pkg.amoBuild?.tool !== tool ||
    String(pkg.amoBuild?.githubRepo).toLowerCase() !== repository.toLowerCase()) throw new UpdateError("bad_data", "程序包的工具、版本或 GitHub 来源与确认内容不符。");
}

type Release = NonNullable<ReturnType<typeof githubRelease>>;

/** Reads only public GitHub data. No local credentials are sent. */
export class GithubClient {
  private releases = new Map<string, Release>();
  private generation = 0;
  private retryAt = 0;
  constructor(private readonly request: typeof fetch = fetch, readonly repository = GITHUB_REPO) {
    githubReleases(repository); // Validate before using it in an API path.
  }

  private async get(url: string, timeout: number) {
    if (Date.now() < this.retryAt) throw this.quota();
    const res = await this.request(url, { signal: AbortSignal.timeout(timeout), credentials: "omit", headers: { "User-Agent": "AMO-Updates" } });
    if (!res.ok) {
      if (res.status === 429 || res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
        const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
        const delay = Number(res.headers.get("retry-after")) * 1000;
        this.retryAt = reset > Date.now() ? reset : Date.now() + (delay > 0 ? delay : 60_000);
        throw this.quota();
      }
      throw new UpdateError("server", `GitHub 返回 ${res.status}，请检查网络和仓库地址。`);
    }
    return res;
  }

  private quota() {
    return new UpdateError("server", `GitHub 暂时限制了检查次数，请在 ${new Date(this.retryAt).toLocaleTimeString("zh-CN", { hour12: false })} 后重试。`);
  }

  async channels(): Promise<Channels> {
    const api = `https://api.github.com/repos/${this.repository}/releases`;
    const generation = ++this.generation;
    const releases = new Map<string, Release>();
    const channels: Channels = { stable: {}, test: {} };
    for (let page = 1; ; page++) {
      const response = await this.get(`${api}?per_page=100&page=${page}`, 25_000);
      const rows: unknown = await response.json();
      if (!Array.isArray(rows)) throw new UpdateError("bad_data", "GitHub 版本列表格式不对");
      for (const item of rows) {
        const r = githubRelease(item);
        if (!r || r.tool === "android") continue;
        releases.set(r.tag, r);
        const channel = r.prerelease ? channels.test : channels.stable;
        const previous = channel[r.tool];
        if (!previous || compareVersions(r.version, previous) > 0) channel[r.tool] = r.version;
      }
      if (!response.headers.get("link")?.includes('rel="next"')) break;
    }
    if (generation === this.generation) this.releases = releases;
    return channels;
  }

  private release(tool: string, version: string) {
    const release = this.releases.get(githubTag(tool, version));
    if (!release) throw new UpdateError("not_found", "此版本已不在 GitHub 上，请刷新版本列表。");
    return release;
  }

  async summary(tool: string, version: string): Promise<ManifestSummary> {
    const r = this.release(tool, version);
    return { tool, name: tool, version, notes: r.notes, builtAt: r.builtAt, exe: "" };
  }

  private async asset(r: Release, asset: GithubAsset, file: string, progress?: (done: number) => void) {
    // Resolve from our fixed repository and verified tag/asset names, never a URL in user-authored release notes.
    const res = await this.get(`${githubReleases(this.repository)}/download/${r.tag}/${asset.name}`, 20 * 60_000);
    if (!res.body) throw new UpdateError("bad_data", "GitHub 下载内容为空。");
    let done = 0;
    const hash = createHash("sha256");
    const measure = new Transform({ transform(chunk: Buffer, _enc, next) {
      done += chunk.length;
      if (done > asset.size) return next(new UpdateError("checksum", "下载大小超出 GitHub 文件记录。"));
      hash.update(chunk);
      progress?.(done);
      next(null, chunk);
    } });
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), measure, createWriteStream(file, { flags: "wx" }));
    if (done !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest) throw new UpdateError("checksum", `${asset.name} 与 GitHub SHA-256 不符，请重新下载。`);
  }

  /** The install lock protects this single cache slot across processes and launches. */
  async download(installer: Installer, tool: ToolId, version: string, report: Report, requireCached = false) {
    const r = this.release(tool, version);
    report({ phase: "manifest", done: 0, total: 0 });
    const staging = join(installer.appsDir, ".downloads", "ready");
    const json = join(staging, r.manifest.name);
    const zip = join(staging, r.zip.name);
    const matches = async (path: string, asset: GithubAsset) => {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      return stat?.isFile() && stat.size === asset.size && `sha256:${await fileSha256(path)}` === asset.digest;
    };
    try {
      if (r.manifest.size > 32 * 1024 * 1024) throw new UpdateError("bad_data", "GitHub 清单过大。");
      // Recheck both files against the current release, including on the click that consumes them.
      const cached = lstatSync(staging, { throwIfNoEntry: false })?.isDirectory() && await matches(json, r.manifest) && await matches(zip, r.zip);
      if (!cached) {
        if (requireCached) throw new UpdateError("checksum", "更新包已变化，请重新检查更新。");
        discard(staging, installer.appsDir);
        mkdirSync(staging, { recursive: true });
        await this.asset(r, r.manifest, json);
      }
      const manifest = checkManifest(JSON.parse(readFileSync(json, "utf8")), tool, version);
      if (manifest.exe !== names[tool] + ".exe" || !manifest.files.some(f => f.path === "resources/app/package.json")) throw new UpdateError("bad_data", "清单没有包含预期的程序入口。");
      if (cached) return { manifest, zip, staging };
      report({ phase: "package", done: 0, total: r.zip.size });
      let last = 0;
      await this.asset(r, r.zip, zip, (doneBytes) => {
        if (Date.now() - last < 150 && doneBytes !== r.zip.size) return;
        last = Date.now();
        report({ phase: "package", done: doneBytes, total: r.zip.size });
      });
      return { manifest, zip, staging };
    } catch (err) {
      discard(staging, installer.appsDir);
      throw err;
    }
  }

  async install(installer: Installer, tool: ToolId, version: string, report: Report, requireCached = false) {
    const { manifest, zip, staging } = await this.download(installer, tool, version, report, requireCached);
    try {
      report({ phase: "unpacking", done: 0, total: 0 });
      // Never reuse an extraction left behind by an interrupted installation.
      const dest = join(staging, "unpacked");
      if (!discard(dest, installer.appsDir)) throw new UpdateError("io", "无法清理上次解压的更新文件。");
      await unpackZip(zip, dest);
      const program = unpackedRoot(dest);
      checkProgram(program, tool, version, this.repository);
      return await installer.install(tool, version, packageSource(manifest, program), p => {
        if (p.phase === "linking" || p.phase === "downloading") report({ phase: "verifying", done: p.doneFiles, total: p.totalFiles });
        else if (p.phase === "switching") report({ phase: "switching", done: 0, total: 0 });
      }, { fresh: true });
    } finally {
      discard(staging, installer.appsDir);
    }
  }
}
